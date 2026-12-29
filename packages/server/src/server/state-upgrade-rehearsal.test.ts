import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { AgentStorage, agentStorageSchema } from "./agent/agent-storage.js";
import { createStoredAgentTimeline, timelineSchema } from "./agent/timeline/index.js";
import { providerInstancesSchema } from "./agent/provider-instances/internal/secrets.js";
import { accessSchema } from "./access/internal/schema.js";
import { mcpServerSchema } from "./mcp-server/internal/schema.js";
import { CreationService, creationStoreSchema } from "./creation/index.js";
import {
  fingerprintRequest,
  MessageReceipts,
  messageReceiptsSchema,
} from "./message-receipts/index.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "./sqlite-workspace-registry.js";
import { interceptDatabase } from "./test-utils/database.js";
import type { DaemonDatabase, SchemaModule, WriteSql } from "./database/index.js";
import { ClaudeAgentClient } from "./agent/providers/claude/agent.js";
import { FakeClaude } from "./agent/providers/claude/test-utils/fake-claude.js";
import {
  createAbortedResult,
  createInitMessage,
  createSuccessResult,
} from "./agent/providers/claude/test-utils/query-factory.js";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { openDaemonDatabase } from "./database/index.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
} from "./agent/agent-messages/index.js";
import {
  agentSubscriptionsSchema,
  createSqliteAgentSubscriptionStore,
  migrateLegacyFinishSubscriptions,
} from "./agent/agent-subscriptions/internal/sqlite-store.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
} from "./workspace-registry.js";
import { workspaceRegistryFiles } from "./workspace-registry-storage.js";

const logger = createTestLogger();
const AT = "2026-12-20T00:00:00.000Z";
const GROUP_ONE = "lpg_11111111-1111-4111-8111-111111111111";
const GROUP_TWO = "lpg_22222222-2222-4222-8222-222222222222";
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

const originalGrouping = {
  projectId: "project-six",
  logicalGroupId: GROUP_ONE,
  expectedRevision: 0,
  operationId: "link-six",
  mutationId: "link-six:project-six",
  operationFingerprint: "exact-six-link",
  timestamp: AT,
};
const ordinaryWatch = {
  id: "legacy-six-parent",
  callerAgentId: "parent",
  childAgentId: "child",
  requireParentOwnership: true,
};
const messageWatch = {
  id: "legacy-six-message",
  callerAgentId: "parent",
  childAgentId: "child",
  messageId: "client-original",
  followingSince: AT,
};

// Synthetic exports only. Browser/unit readers own their interpretation, hydration and recovery.
// F's draft envelope version is 9 and its checkpoint schema accepts 1/2/3. No app module is run here.
const opaqueFiles: Record<string, string | Uint8Array> = {
  "client-export/drafts-v9.json": JSON.stringify({
    version: 9,
    state: {
      drafts: {
        "server:child": {
          input: { text: "unsubmitted original draft", attachments: [] },
          lifecycle: "active",
          version: 2,
          updatedAt: 1_798_761_600_000,
          draftOccurrenceKey: "occurrence-original",
          submissionCheckpointId: "checkpoint-original",
        },
      },
      createModalDraft: null,
    },
  }),
  "client-export/checkpoint-v3.json": JSON.stringify({
    schemaVersion: 3,
    id: "checkpoint-original",
    clientMessageId: "client-original",
    draftOccurrenceKey: "occurrence-original",
    revision: 2,
    state: "needs_review",
    submission: {
      kind: "agent_message",
      serverId: "server",
      agentId: "child",
      workspaceId: "workspace-six",
      draftId: null,
      cwd: "/synthetic/six",
      text: "original text",
      attachments: [],
    },
    originalDraft: {
      ownerKey: "server:child",
      text: "unsubmitted original draft",
      attachments: [],
      selection: { start: 3, end: 3 },
    },
    lease: null,
    dispatchLease: { ownerId: "old-tab", fence: "old-fence", expiresAt: 1 },
    createdAt: 1,
    updatedAt: 2,
  }),
  "client-export/checkpoint-v1.json": JSON.stringify({
    schemaVersion: 1,
    id: "legacy-v1",
    text: "keep me",
  }),
  "client-export/checkpoint-v2.json": JSON.stringify({
    schemaVersion: 2,
    id: "legacy-v2",
    state: "dispatching",
    messageId: "client-original",
  }),
  "client-export/checkpoint-invalid.json": new Uint8Array([0xff, 0, 0x7b]),
  "uploads/fixture/keep.bin": new Uint8Array([0, 128, 13, 10, 255]),
  "client-export/future-draft.json": '{ "version":999, "state":{"unknown":"keep exact bytes"} }\n',
  "plugins/fixture-reader/state.bin": new Uint8Array([0, 255, 1, 13, 10, 128, 42]),
};

function queuedMessage(id = "client-original"): EnqueueStoreInput {
  return {
    id,
    recipientId: "child",
    enqueuedAt: AT,
    text: "original text\0with a lone surrogate:\ud800",
    attachments: [
      {
        type: "text",
        title: "context.txt",
        mimeType: "text/plain",
        text: "kept\0\ud800",
      },
    ],
    source: { kind: "agent-message", agentId: "parent", title: "Synthetic parent" },
    sessionMode: "default",
    fingerprint: "original-fingerprint\0\ud800",
    unarchive: true,
    clearPendingPermissions: false,
    urgency: null,
    held: false,
  };
}

const candidateModules = [
  timelineSchema,
  agentMessageQueueSchema,
  agentSubscriptionsSchema,
  mcpServerSchema,
  accessSchema,
  workspaceRegistrySchema,
  creationStoreSchema,
  messageReceiptsSchema,
  agentStorageSchema,
  providerInstancesSchema,
];
type Release = "B" | "F" | "U";
const releases: Release[] = ["B", "F", "U"];
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const hashKey = (value: unknown) => sha(JSON.stringify(value));
const receipt = (id: string) => hashKey(["send", "child", id]);
const identity = hashKey(["agent", "create-original"]);
const claim = hashKey(["agent", "child"]);
const creationSnapshot = {
  kind: "agent",
  idempotencyKey: "create-original",
  revision: 1,
  phase: "agent_ready",
  error: null,
  workspaceId: null,
  agentId: "child",
};
const author = {
  accountId: "acct-sender",
  label: "Sender",
  origin: { sessionId: "old-session", transport: "direct" as const },
  permissionCeiling: ["workspace.read"],
};
const oldNotice = { ...messageWatch, id: "already-resolved", messageId: "past" };
const guardedHandle = {
  provider: "codex",
  sessionId: "guarded-native",
  nativeHandle: { raw: ["opaque", 7, { future: true }] },
  metadata: {
    paseoArchiveStopPending: {
      version: 1,
      operation: "archive",
      provider: "codex",
      sessionId: "guarded-native",
      requestedAt: AT,
    },
  },
  futureField: { opaque: 42 },
};
const protectedAgent = {
  id: "guarded",
  provider: "codex",
  cwd: "/synthetic/six",
  workspaceId: "workspace-six",
  labels: {},
  metadata: { fixturePlugin: { key: "kept" } },
  createdAt: AT,
  updatedAt: AT,
  lastStatus: "idle" as const,
  resumeOnStartup: true,
  persistence: guardedHandle,
  previousSessions: [{ provider: "claude", sessionId: "old", nativeHandle: { segment: 2 } }],
  paseoArchiveStopIntent: { version: 1, operation: "archive", requestedAt: AT },
  futureRoot: ["preserve"],
};
const rawChild = {
  id: "child",
  provider: "codex",
  cwd: "/synthetic/six",
  workspaceId: "workspace-six",
  labels: {},
  metadata: {},
  createdAt: AT,
  updatedAt: AT,
  lastStatus: "idle" as const,
  resumeOnStartup: false,
};
const archivedAgent = {
  ...protectedAgent,
  id: "cold",
  archivedAt: AT,
  lastStatus: "closed" as const,
  resumeOnStartup: false,
};
const watchFile = "finish-subscriptions.json";
const retiredWatchFile = watchFile + ".migrated";
const watchBytes =
  JSON.stringify(
    [
      ordinaryWatch,
      messageWatch,
      {
        ...messageWatch,
        id: "legacy-six-dropped",
        messageId: "client-dropped",
        undeliveredReason: "archived",
      },
    ],
    null,
    2,
  ) + "\n";
const migratedBytes = JSON.stringify([
  messageWatch,
  { ...messageWatch, id: "another-one-shot", messageId: "extra" },
]);
const dbPath = (home: string) => join(home, "paseo.db");

// The SQL file is extracted from the three release objects. Use the daemon transaction
// runner for the version ledger only. No migration body comes from candidate code.
function frozenModules(release: Release): SchemaModule[] {
  const source = readFileSync(
    new URL("./state-upgrade-fixtures/predecessors.sql", import.meta.url),
    "utf8",
  );
  const modules = new Map<string, SchemaModule["migrations"][number][]>();
  for (const body of source.split(/^-- migration /m).slice(1)) {
    const [header, ...lines] = body.split("\n");
    const [layouts, name, kind] = header!.split(" ");
    if (!layouts!.includes(release)) continue;
    const migrations = modules.get(name!) ?? [];
    migrations.push({
      breaking: kind === "break",
      up(sql) {
        sql.exec(lines.join("\n"));
      },
    });
    modules.set(name!, migrations);
  }
  expect(modules.size).toBe(release === "U" ? 10 : 4);
  return Array.from(modules, ([name, migrations]) => ({ name, migrations }));
}

function seedQueue(sql: WriteSql, release: Release) {
  const q = queuedMessage();
  const extra = { F: ", uncertain", U: ", author_json", B: "" }[release];
  const ids = ["client-original", "ambiguous", "confirmed", "receipt-done", "positive"];
  sql.run("INSERT INTO agent_message_queue_recipients VALUES (?,?)", "child", ids.length + 1);
  for (const [i, id] of ids.entries()) {
    const interrupted = i > 0 && i < 4;
    const human = release === "U" && (i === 0 || id === "positive");
    // The opaque originals are never sent. Real receipt owners always use the request digest.
    const originalFingerprint =
      i < 2 ? q.fingerprint! : fingerprintRequest(id === "receipt-done" ? {} : { id });
    const extension = { B: [], F: [i === 0 ? 1 : 0], U: [human ? JSON.stringify(author) : null] }[
      release
    ];
    sql.run(
      `INSERT INTO agent_message_queue_items
 (recipient_id,id_json,seq,enqueued_at,text_json,attachments_json,source_json,session_mode_json,
 provider_switch_json,unarchive,clear_pending_permissions,urgency,held,state,dispatch_attempted_at,fingerprint_json${extra})
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${extra ? ",?" : ""})`,
      "child",
      JSON.stringify(id),
      i + 1,
      AT,
      JSON.stringify(q.text),
      JSON.stringify(q.attachments),
      human ? null : JSON.stringify(q.source),
      JSON.stringify(q.sessionMode),
      null,
      1,
      0,
      null,
      i === 0 ? 1 : 0,
      interrupted ? "dispatching" : "queued",
      interrupted ? AT : null,
      JSON.stringify(originalFingerprint),
      ...extension,
    );
  }
}

function seedHistory(sql: WriteSql) {
  sql.run(
    "INSERT INTO timeline_scopes (id,agent_id,epoch,next_seq,min_seq,active_count,active_max_seq_end,retirement_count,active_segment_start_seq) VALUES (1,'child','old',83,1,82,82,0,50)",
  );
  for (let seq = 1; seq <= 82; seq++) {
    const id = ["confirmed", "ambiguous"][seq - 1] ?? "history-" + seq;
    const item =
      seq === 1
        ? {
            type: "tool_call",
            name: "agent_message",
            status: "completed",
            error: null,
            detail: { type: "plain_text", text: id },
            callId: "paseo-agent-message:" + id,
          }
        : { type: "user_message", messageId: id, clientMessageId: id, text: "original text" };
    const row = {
      seq,
      timestamp: AT,
      item,
      provider: seq < 50 ? "claude" : "codex",
      ...(seq === 2 ? { rejected: true } : {}),
    };
    sql.run(
      "INSERT INTO timeline_rows(scope_id,seq_start,seq_end,span_start,identity_live,turn_trigger,item_type,client_message_id,identity,row) VALUES(1,?,?,1,0,1,?,?,?,?)",
      seq,
      seq,
      item.type,
      seq === 1 ? null : id,
      seq === 1 ? item.callId! : null,
      JSON.stringify(row),
    );
  }
}
function seedJournal(sql: WriteSql) {
  const bytes = Buffer.from(JSON.stringify([oldNotice]));
  const hash = sha(bytes);
  sql.run(
    "INSERT INTO agent_subscriptions_legacy_sources VALUES(?,?,?,NULL,?)",
    hash,
    watchFile,
    bytes,
    AT,
  );
  const ordered = Object.fromEntries(
    Object.entries(oldNotice).sort(([a], [b]) => a.localeCompare(b)),
  );
  sql.run(
    "INSERT INTO agent_subscriptions_legacy_records VALUES(?,?,0,?,?,?,'resolved','previously canceled',NULL,?)",
    "pre-existing",
    hash,
    hashKey(ordered),
    oldNotice.id,
    JSON.stringify(oldNotice),
    JSON.stringify({ outcome: "canceled", evidence: "old evidence" }),
  );
}

function seedStock(sql: WriteSql) {
  sql.run("INSERT INTO access_policy VALUES(1,'protected',1,?)", AT);
  for (const [id, perms] of [
    ["owner", ["workspace.read", "workspace.write"]],
    ["acct-sender", ["workspace.read"]],
  ] as const) {
    sql.run(
      "INSERT INTO accounts(id,label,permissions_json,created_at) VALUES(?,?,?,?)",
      id,
      id,
      JSON.stringify(perms),
      AT,
    );
  }
  sql.run("INSERT INTO provider_instances VALUES('synthetic','codex',1,1)");
  sql.run("INSERT INTO provider_instance_secrets VALUES('synthetic','opaque','fixture-only')");
  for (const record of [rawChild, protectedAgent, archivedAgent]) {
    sql.run(
      "INSERT INTO agents(id,provider,cwd,workspace_id,created_at,updated_at,last_status,archived_at,record_json) VALUES(?,?,?,?,?,?,?,?,?)",
      record.id,
      record.provider,
      record.cwd,
      record.workspaceId,
      AT,
      AT,
      record.lastStatus,
      "archivedAt" in record ? AT : null,
      JSON.stringify(record),
    );
    if (record.id === "child") continue;
    sql.run(
      "INSERT INTO agent_provider_sessions VALUES(?,?,?,?,1)",
      record.id,
      "codex",
      "guarded-native",
      1,
    );
    sql.run("INSERT INTO agent_provider_sessions VALUES(?,?,?,?,1)", record.id, "claude", "old", 0);
  }
  sql.run(
    "INSERT INTO creation_receipts VALUES(?,?,?,'agent','agent_ready',?,?,?)",
    identity,
    "agent",
    hashKey({}),
    JSON.stringify(creationSnapshot),
    1,
    1,
  );
  sql.run("INSERT INTO creation_claims VALUES(?,?)", claim, identity);
  for (const [id, state] of [
    ["receipt-done", "completed"],
    ["lost", "pending"],
  ] as const) {
    sql.run(
      "INSERT INTO message_receipts VALUES(?,?,?,?,?)",
      receipt(id),
      "child",
      fingerprintRequest({}),
      state,
      1,
    );
  }
}
async function put(home: string, path: string, content: string | Uint8Array) {
  await mkdir(dirname(join(home, path)), { recursive: true });
  await writeFile(join(home, path), content);
}
async function seedLegacyFiles(home: string) {
  const newer = {
    ...protectedAgent,
    updatedAt: "2026-12-28T00:00:00Z",
    persistence: { provider: "codex", sessionId: "wrong-newer" },
    paseoArchiveStopIntent: undefined,
  };
  await put(home, "agents/child.json", JSON.stringify(rawChild));
  await put(home, "agents/guarded.json", JSON.stringify(newer));
  await put(home, "agents/archive/guarded.json", JSON.stringify(protectedAgent));
  await put(home, "agents/cold.json", JSON.stringify(archivedAgent));
  await put(
    home,
    "creations/" + identity + ".json",
    JSON.stringify({ fingerprint: hashKey({}), inFlight: "agent", snapshot: creationSnapshot }),
  );
  await put(home, "creations/" + claim + ".claim", identity);
  for (const [id, state] of [
    ["receipt-done", "completed"],
    ["lost", "pending"],
  ] as const)
    await put(
      home,
      "agent-requests/" + receipt(id) + ".json",
      JSON.stringify({ fingerprint: fingerprintRequest({}), agentId: "child", state }),
    );
}
async function seedPredecessor(home: string, release: Release) {
  if (release !== "U") await seedLegacyFiles(home);
  const db = openDaemonDatabase({ path: dbPath(home), modules: frozenModules(release), logger });
  try {
    db.write((sql) => {
      seedQueue(sql, release);
      seedHistory(sql);
      if (release === "F") seedJournal(sql);
      if (release === "U") seedStock(sql);
    });
  } finally {
    db.close();
  }
}

function expectPredecessor(home: string, release: Release) {
  const db = new DatabaseSync(dbPath(home), { readOnly: true });
  try {
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(agent_message_queue_items)")
        .all()
        .map((row) => row.name),
    );
    expect(columns.has("uncertain")).toBe(release === "F");
    expect(columns.has("author_json")).toBe(release === "U");
    expect(
      db
        .prepare(
          "SELECT version,min_reader_version FROM schema_versions WHERE module='agent_message_queues'",
        )
        .get(),
    ).toMatchObject({
      version: release === "B" ? 1 : 2,
      min_reader_version: release === "F" ? 2 : 1,
    });
    const rows = db.prepare("SELECT * FROM agent_message_queue_items ORDER BY seq").all();
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({
      id_json: JSON.stringify("client-original"),
      held: 1,
      text_json: JSON.stringify(queuedMessage().text),
    });
    expect(rows[1]?.state).toBe("dispatching");
    expect(
      db.prepare("SELECT version FROM schema_versions WHERE module='agent_subscriptions'").get()
        ?.version,
    ).toBe(release === "F" ? 2 : 1);
  } finally {
    db.close();
  }
}

function openDatabase(home: string) {
  const db = openDaemonDatabase({ path: dbPath(home), modules: candidateModules, logger });
  cleanup.push(() => db.close());
  return db;
}
function registries(home: string) {
  const files = workspaceRegistryFiles(home);
  return {
    projects: new FileBackedProjectRegistry(join(home, "projects/projects.json"), logger, {
      projectGroupingFilePath: join(home, "projects/project-groups.json"),
    }),
    files,
  };
}

function services(home: string, database: DaemonDatabase) {
  const agents = new AgentStorage(join(home, "agents"), logger, { database });
  const messages = new MessageReceipts({
    database,
    logger,
    legacyDirectory: join(home, "agent-requests"),
  });
  const creations = new CreationService({
    database,
    logger,
    legacyDirectory: join(home, "creations"),
    findLegacyAgentCreation: async () => null,
  });
  const workspaces = new SqliteWorkspaceRegistry({ database, paseoHome: home, logger });
  const subscriptions = createSqliteAgentSubscriptionStore(database);
  const queue = createSqliteAgentMessageQueueStore(database);
  const close = () => {
    messages.close();
    creations.close();
    database.close();
  };
  cleanup.push(close);
  return { agents, messages, creations, workspaces, subscriptions, queue, close };
}
async function openCandidate(home: string) {
  const result = registries(home);
  await result.projects.initialize();
  const database = openDatabase(home);
  const stores = services(home, database);
  try {
    await stores.workspaces.initialize();
    await stores.agents.initialize();
    await stores.creations.initialize();
    await stores.messages.initialize();
  } catch (error) {
    stores.close();
    throw error;
  }
  const migrate = () =>
    migrateLegacyFinishSubscriptions({
      paseoHome: home,
      serverId: "server",
      store: stores.subscriptions,
      logger,
    });
  return { ...result, ...stores, database, migrate };
}
type Candidate = Awaited<ReturnType<typeof openCandidate>>;

async function expectOwners(c: Candidate, release: Release) {
  const { agents, messages, database, creations } = c;
  const read = database.read((sql) =>
    sql.all<{ module: string; version: number; min_reader_version: number }>(
      "SELECT * FROM schema_versions ORDER BY module",
    ),
  );
  expect(read.map((row) => row.module)).toEqual(candidateModules.map((m) => m.name).sort());
  expect(read.find((row) => row.module === "agent_message_queues")).toMatchObject({
    version: 3,
    min_reader_version: 3,
  });
  expect(read.find((row) => row.module === "agent_subscriptions")?.version).toBe(2);
  expect(await agents.get("child")).toMatchObject(rawChild);
  expect(await agents.get("guarded")).toMatchObject(protectedAgent);
  const stored = database.read((sql) =>
    sql.get<{ record_json: string }>("SELECT record_json FROM agents WHERE id='guarded'"),
  );
  expect(JSON.parse(stored!.record_json)).toMatchObject(protectedAgent);
  expect(await agents.get("cold")).toMatchObject(archivedAgent);
  expect(
    database.read((sql) => sql.get("SELECT count(*) AS n FROM agents WHERE id='guarded'")),
  ).toMatchObject({ n: 1 });
  expect(
    await messages.hasCompleted({
      agentId: "child",
      messageId: "receipt-done",
      fingerprint: fingerprintRequest({}),
    }),
  ).toBe(true);
  expect(
    await messages.hasCompleted({
      agentId: "child",
      messageId: "receipt-done",
      fingerprint: "wrong",
    }),
  ).toBe(false);
  expect(await messages.hasCompleted({ agentId: "other", messageId: "receipt-done" })).toBe(false);
  const send = vi.fn(async () => {
    throw new Error("unexpected dispatch");
  });
  await expect(
    messages.send({ agentId: "child", messageId: "lost", request: {}, send }),
  ).rejects.toThrow("agent_request_outcome_unknown");
  await messages.send({ agentId: "child", messageId: "receipt-done", request: {}, send });
  expect(send).not.toHaveBeenCalled();
  const createAgent = vi.fn(async () => {
    throw new Error("unexpected duplicate creation");
  });
  const result = await creations.create({
    kind: "agent",
    key: "create-original",
    request: {},
    agentId: "child",
    hasAgent: true,
    hasPrompt: false,
    readAgent: async () => null,
    exists: async () => false,
    createAgent,
  });
  expect(result).toMatchObject({ phase: "failed", outcomeUnknown: true, failedStage: "agent" });
  expect(createAgent).not.toHaveBeenCalled();
  expect(database.read((sql) => sql.all("SELECT * FROM creation_claims"))).toEqual([
    { claim_hash: claim, identity },
  ]);
  if (release === "U") {
    expect(database.read((sql) => sql.get("SELECT * FROM provider_instances"))).toMatchObject({
      instance_id: "synthetic",
      owner_provider: "codex",
      owns_directory: 1,
      deletion_pending: 1,
    });
    expect(
      database.read((sql) => sql.get("SELECT * FROM provider_instance_secrets")),
    ).toMatchObject({ secret_value: "fixture-only" });
    expect(
      database.read((sql) => sql.get("SELECT * FROM accounts WHERE id='acct-sender'")),
    ).toMatchObject({ permissions_json: '["workspace.read"]' });
    expect(database.read((sql) => sql.get("SELECT * FROM access_policy"))).toMatchObject({
      mode: "protected",
      relay_requires_auth: 1,
    });
  }
}

async function expectHistory(c: Candidate) {
  const timeline = createStoredAgentTimeline(c.database);
  const scope = { agentId: "child" };
  const tail = await timeline.fetch(scope, { direction: "tail", limit: 3 });
  expect(tail.rows.map((row) => row.seq)).toEqual([80, 81, 82]);
  const evidence = await timeline.findDeliveryEvidence(scope, {
    messageIds: ["ambiguous"],
    callIds: ["paseo-agent-message:confirmed"],
  });
  expect(evidence.matches).toEqual([
    expect.objectContaining({ callId: "paseo-agent-message:confirmed" }),
  ]);
  expect(evidence.lastPrompt).toMatchObject({ clientMessageId: "history-82" });
}

async function replay(
  home: string,
  c: Candidate,
  release: Release,
  first: boolean,
  expectLostPurge = false,
) {
  const timeline = createStoredAgentTimeline(c.database);
  const errors: unknown[] = [];
  const dispatched: string[] = [];
  const timers = new Set<() => void>();
  const delivery = createAgentMessageDelivery({
    store: c.queue,
    paseoHome: home,
    isRunning: () => false,
    resolveSenderAccount: () => ({
      id: "acct-sender",
      label: "Sender",
      service: false,
      avatarRevision: null,
      permissions: ["workspace.read", "workspace.write"],
      metadata: {},
    }),
    readDeliveryEvidence: (agentId, keys) => timeline.findDeliveryEvidence({ agentId }, keys),
    isDelivered: ({ recipientId, id, fingerprint }) =>
      c.messages.hasCompleted({ agentId: recipientId, messageId: id, fingerprint }),
    onDelivered: async ({ recipientId, id, fingerprint }) => {
      if (fingerprint)
        await c.messages.complete({ agentId: recipientId, messageId: id, fingerprint });
    },
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("refused synthetic dispatch");
      dispatched.push(...request.messageIds);
      if (release === "U") {
        expect(request.caller.account).toMatchObject({
          id: author.accountId,
          permissions: author.permissionCeiling,
        });
        expect(request.caller.origin).toEqual(author.origin);
      }
      return "turn_started";
    },
    onError: (error) => errors.push(error),
    schedule: (_delay, callback) => {
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
  });
  try {
    await delivery.start();
    await delivery.runInOrder("child", async () => {});
    await delivery.sendDirect(
      { recipientId: "child", prompt: "fresh fixture input", messageId: "fresh-fixture" },
      async () => ({ disposition: "steered" }),
    );
    for (let tick = 0; tick < 3; tick++) {
      const due = Array.from(timers);
      timers.clear();
      for (const callback of due) callback();
      await setImmediate();
      await delivery.runInOrder("child", async () => {});
    }
  } finally {
    await delivery.close();
  }
  if (expectLostPurge) {
    // Each lane can retry finalization. None may re-dispatch the accepted prompt.
    expect(errors.length).toBeGreaterThan(0);
    for (const error of errors) expect(error).toMatchObject({ message: "lost purge" });
  } else expect(errors).toEqual([]);
  expect(dispatched).toEqual(first ? ["positive"] : []);
  const records = (await c.queue.listAll()).filter(
    (row) => !expectLostPurge || row.id !== "positive",
  );
  expect(records.map((row) => row.id)).toEqual(["client-original", "ambiguous"]);
  expect(records.every((row) => row.uncertain && row.held && row.state === "queued")).toBe(true);
  expect(records[0]).toMatchObject({
    ...queuedMessage(),
    held: true,
    ...(release === "U" ? { source: null, author } : {}),
    seq: 1,
  });
  expect(records[1]).toMatchObject({ ...queuedMessage("ambiguous"), held: true, seq: 2 });
  for (const messageId of ["confirmed", "receipt-done", "positive"]) {
    expect(
      await c.messages.hasCompleted({
        agentId: "child",
        messageId,
        fingerprint: fingerprintRequest(messageId === "receipt-done" ? {} : { id: messageId }),
      }),
    ).toBe(true);
  }
  return records;
}

async function expectJournal(home: string, c: Candidate, release: Release) {
  const journal = c.subscriptions.legacyRecovery!;
  const records = await journal.list();
  expect(records.filter((row) => row.legacyId === messageWatch.id)).toHaveLength(2);
  const sources = await journal.sources();
  for (const [name, bytes] of [
    [watchFile, watchBytes],
    [retiredWatchFile, migratedBytes],
  ] as const) {
    expect(await readFile(join(home, name), "utf8")).toBe(bytes);
    const saved = sources.find((source) => source.sourceHash === sha(bytes));
    expect(saved?.sourceName).toBe(name);
    expect(Buffer.from(saved!.bytes)).toEqual(Buffer.from(bytes));
  }
  if (release === "F")
    expect(records.find((row) => row.legacyId === oldNotice.id)).toMatchObject({
      state: "resolved",
      resolution: { outcome: "canceled", evidence: "old evidence" },
    });
  expect(records.find((row) => row.legacyId === "another-one-shot")).toMatchObject({
    state: "needs_review",
  });
  expect(
    records
      .filter((row) => row.legacyId === messageWatch.id)
      .every((row) => row.state === "needs_review"),
  ).toBe(true);
  expect(records.find((row) => row.legacyId === "legacy-six-dropped")).toMatchObject({
    state: "notice_pending",
    reason: "archived",
    record: { messageId: "client-dropped", undeliveredReason: "archived" },
  });
  expect(await c.subscriptions.list()).toEqual([expect.objectContaining({ id: ordinaryWatch.id })]);
}

async function uncertain(queue: AgentMessageQueueStore, id = "client-original") {
  expect((await queue.enqueue(queuedMessage(id))).status).toBe("inserted");
  await queue.markDispatching("child", [id], AT);
  await queue.markUncertain("child", [id]);
}

async function seedHome(home: string, release: Release) {
  await mkdir(join(home, "projects"), { recursive: true });
  const project = {
    projectId: "project-six",
    rootPath: "/synthetic/six",
    kind: "non_git",
    displayName: "Six",
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
  };
  const workspace = {
    workspaceId: "workspace-six",
    projectId: project.projectId,
    cwd: project.rootPath,
    kind: "directory",
    displayName: "Six workspace",
    title: "Original title",
    parentWorkspaceId: null,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    metadata: { fixturePlugin: { version: 1, original: true } },
  };
  await writeFile(join(home, "projects/projects.json"), JSON.stringify([project], null, 2) + "\n");
  await writeFile(
    join(home, "projects/workspaces.json"),
    JSON.stringify(
      [workspace, { ...workspace, workspaceId: "workspace-archived", archivedAt: AT }],
      null,
      2,
    ) + "\n",
  );
  const projects = registries(home).projects;
  await projects.initialize();
  expect(await projects.setProjectGrouping(originalGrouping)).toMatchObject({
    status: "applied",
    revision: 1,
  });
  await put(home, watchFile, watchBytes);
  await put(home, retiredWatchFile, migratedBytes);
  for (const [path, bytes] of Object.entries(opaqueFiles)) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), bytes);
  }
  await seedPredecessor(home, release);
}

async function fixture(release: Release = "F") {
  const root = await createTempDir("copied-state-rehearsal-", { cleanup: "manual" });
  cleanup.push(() => removeTempDir(root));
  const active = join(root, "active");
  await seedHome(active, release);
  return { root, active, pre: join(root, "pre-upgrade"), post: join(root, "post-upgrade") };
}

async function inventory(root: string, at = root): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(at, { withFileTypes: true })) {
    const path = join(at, entry.name);
    if (entry.isDirectory()) Object.assign(files, await inventory(root, path));
    else
      files[relative(root, path)] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
  }
  return files;
}

/** Every SQLite handle is closed/checkpointed before any whole-home copy or restoration. */
async function copySnapshot(source: string, destination: string) {
  const before = await inventory(source);
  expect(
    Object.keys(before).filter((name) => name.endsWith("-wal") || name.endsWith("-shm")),
  ).toEqual([]);
  await cp(source, destination, { recursive: true, errorOnExist: true, force: false });
  expect(await inventory(destination)).toEqual(before);
  return before;
}

async function restoreSnapshot(pre: string, active: string) {
  await removeTempDir(active);
  return copySnapshot(pre, active);
}

async function expectOpaqueBytes(home: string) {
  for (const [path, bytes] of Object.entries(opaqueFiles)) {
    const expected = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    expect(await readFile(join(home, path))).toEqual(expected);
  }
}

test.each(releases)(
  "copied %s state upgrades, restores the entire backup and re-upgrades without post-only changes",
  async (release) => {
    const h = await fixture(release);
    const pre = await copySnapshot(h.active, h.pre);
    expectPredecessor(h.active, release);
    const legacyWorkspaceBytes = await readFile(join(h.active, "projects/workspaces.json"));
    const upgraded = await openCandidate(h.active);
    await expectOwners(upgraded, release);
    await expectHistory(upgraded);
    expect(await upgraded.migrate()).toBe(1);
    await expectJournal(h.active, upgraded, release);
    const workspaces = await upgraded.workspaces.listAll();
    expect(workspaces.map((item) => item.workspaceId).sort()).toEqual([
      "workspace-archived",
      "workspace-six",
    ]);
    expect(workspaces.find((w) => w.workspaceId === "workspace-six")).toMatchObject({
      title: "Original title",
      metadata: { fixturePlugin: { version: 1, original: true } },
    });
    expect(workspaces.every((row) => row.parentWorkspaceId === undefined)).toBe(true);
    const originalQueue = await replay(h.active, upgraded, release, true);
    const oneShot = (await upgraded.subscriptions.legacyRecovery!.list()).find(
      (row) => row.legacyId === messageWatch.id,
    )!;
    expect(oneShot).toMatchObject({ state: "needs_review", record: messageWatch });
    await upgraded.subscriptions.legacyRecovery!.resolve({
      recoveryId: oneShot.recoveryId,
      outcome: "canceled",
      evidence: "fixture operator verified original task cancellation",
    });
    await upgraded.workspaces.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "workspace-candidate-only",
        projectId: null,
        cwd: "/synthetic/candidate",
        kind: "directory",
        displayName: "Candidate only",
        createdAt: AT,
        updatedAt: AT,
      }),
    );
    await upgraded.projects.upsert(
      createPersistedProjectRecord({
        projectId: "project-candidate-only",
        rootPath: "/synthetic/candidate",
        kind: "non_git",
        displayName: "Candidate only",
        createdAt: AT,
        updatedAt: AT,
      }),
    );
    await upgraded.projects.setProjectGrouping({
      ...originalGrouping,
      logicalGroupId: null,
      expectedLogicalGroupId: GROUP_ONE,
      expectedRevision: 1,
      operationId: "unlink-upgrade",
      mutationId: "unlink-upgrade:project-six",
      operationFingerprint: "upgrade-unlink",
    });
    await upgraded.projects.setProjectGrouping({
      ...originalGrouping,
      logicalGroupId: GROUP_TWO,
      expectedRevision: 2,
      operationId: "link-upgrade",
      mutationId: "link-upgrade:project-six",
      operationFingerprint: "upgrade-link",
    });
    expect(await upgraded.projects.getProjectGrouping("project-six")).toEqual({
      logicalGroupId: GROUP_TWO,
      logicalGroupRevision: 3,
    });
    await uncertain(upgraded.queue, "candidate-only-uncertain");
    await writeFile(join(h.active, "plugins/fixture-reader/state.bin"), new Uint8Array([9, 8, 7]));
    expect(await readFile(join(h.active, "projects/workspaces.json.migrated"))).toEqual(
      legacyWorkspaceBytes,
    );
    upgraded.close();
    const post = await copySnapshot(h.active, h.post);
    expect(post["projects/workspaces.v2.json.sqlite-migrated"]).toBeDefined();
    expect(post["paseo.db"]).not.toBe(pre["paseo.db"]);
    expect(await restoreSnapshot(h.pre, h.active)).toEqual(pre);
    expect(await inventory(h.post)).toEqual(post);
    await expect(readFile(join(h.active, "projects/workspaces.v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expectOpaqueBytes(h.active);

    const restoredLegacy = JSON.parse(
      await readFile(join(h.active, "projects/workspaces.json"), "utf8"),
    ) as Array<{ projectId: unknown }>;
    expect(restoredLegacy.every((record) => typeof record.projectId === "string")).toBe(true);
    expectPredecessor(h.active, release);

    const reupgraded = await openCandidate(h.active);
    expect(await reupgraded.projects.getProjectGrouping("project-six")).toEqual({
      logicalGroupId: GROUP_ONE,
      logicalGroupRevision: 1,
    });
    expect(await reupgraded.migrate()).toBe(1);
    expect(await reupgraded.migrate()).toBe(0);
    expect((await reupgraded.workspaces.listAll()).map((row) => row.workspaceId).sort()).toEqual([
      "workspace-archived",
      "workspace-six",
    ]);
    expect((await reupgraded.projects.list()).map((row) => row.projectId)).toEqual(["project-six"]);
    const groupingBeforeReplay = await readFile(join(h.active, "projects/project-groups.json"));
    expect(await reupgraded.projects.setProjectGrouping(originalGrouping)).toMatchObject({
      status: "applied",
      revision: 1,
    });
    expect(await readFile(join(h.active, "projects/project-groups.json"))).toEqual(
      groupingBeforeReplay,
    );
    expect(await reupgraded.subscriptions.list()).toEqual([
      expect.objectContaining({ id: ordinaryWatch.id }),
    ]);
    const recovered = await reupgraded.subscriptions.legacyRecovery!.list();
    await expectJournal(h.active, reupgraded, release);
    expect(recovered.find((row) => row.legacyId === messageWatch.id)).toMatchObject({
      state: "needs_review",
      resolution: null,
      record: messageWatch,
    });
    expect(recovered.find((row) => row.legacyId === "legacy-six-dropped")).toMatchObject({
      state: "notice_pending",
      reason: "archived",
      record: { messageId: "client-dropped", undeliveredReason: "archived" },
    });
    await expectOwners(reupgraded, release);
    expect(await replay(h.active, reupgraded, release, true)).toEqual(originalQueue);
    reupgraded.close();
    for (let restart = 0; restart < 2; restart++) {
      const opened = await openCandidate(h.active);
      expect(await opened.migrate()).toBe(0);
      await expectOwners(opened, release);
      await expectHistory(opened);
      await expectJournal(h.active, opened, release);
      expect(await replay(h.active, opened, release, false)).toEqual(originalQueue);
      opened.close();
    }
    await expectOpaqueBytes(h.active);
    // Inspect a disposable clone. Opening the retained archive itself can change SQLite bytes.
    const inspection = join(h.root, "inspection");
    await copySnapshot(h.post, inspection);
    const retainedPost = await openCandidate(inspection);
    expect(await retainedPost.projects.getProjectGrouping("project-six")).toEqual({
      logicalGroupId: GROUP_TWO,
      logicalGroupRevision: 3,
    });
    expect(await readFile(join(inspection, "plugins/fixture-reader/state.bin"))).toEqual(
      Buffer.from([9, 8, 7]),
    );
    expect(await retainedPost.workspaces.get("workspace-candidate-only")).toMatchObject({
      projectId: null,
    });
    expect((await retainedPost.queue.listAll()).map((row) => row.id)).toEqual([
      "client-original",
      "ambiguous",
      "candidate-only-uncertain",
    ]);
    expect(
      (await retainedPost.subscriptions.legacyRecovery!.list()).find(
        (row) => row.legacyId === messageWatch.id,
      ),
    ).toMatchObject({ state: "resolved", resolution: { outcome: "canceled" } });
    retainedPost.close();
    expect(await inventory(h.pre)).toEqual(pre);
    expect(await inventory(h.post)).toEqual(post);
  },
);

test("a copied empty v2 stays authoritative through whole-backup restoration and re-upgrade", async () => {
  const h = await fixture();
  const { filePath, legacyFilePath } = workspaceRegistryFiles(h.active);
  await writeFile(filePath, "[]\n");
  const pre = await copySnapshot(h.active, h.pre);
  const first = await openCandidate(h.active);
  await first.migrate();
  expect(await first.workspaces.listAll()).toEqual([]);
  first.close();
  await writeFile(legacyFilePath + ".migrated", "[]\n");
  await copySnapshot(h.active, h.post);
  await restoreSnapshot(h.pre, h.active);
  expect(await inventory(h.active)).toEqual(pre);
  const second = await openCandidate(h.active);
  expect(await second.workspaces.listAll()).toEqual([]);
  expect(await readFile(filePath + ".migrated", "utf8")).toBe("[]\n");
  expect(JSON.parse(await readFile(legacyFilePath + ".migrated", "utf8"))).toHaveLength(2);
  second.close();
  await expectOpaqueBytes(h.active);
});

test("an interruption after registry migration preserves the old watch bytes and retries its recovery intake once", async () => {
  const h = await fixture();
  const pre = await copySnapshot(h.active, h.pre);
  const first = await openCandidate(h.active);
  const marker = await readFile(first.files.filePath + ".sqlite-migrated");
  const preservedWatchBytes = await readFile(join(h.active, "finish-subscriptions.json"));
  const recovery = first.subscriptions.legacyRecovery!;
  await expect(
    migrateLegacyFinishSubscriptions({
      paseoHome: h.active,
      serverId: "server",
      logger,
      store: {
        ...first.subscriptions,
        legacyRecovery: {
          ...recovery,
          importSource: async () => {
            throw new Error("simulated interruption before legacy intake");
          },
        },
      },
    }),
  ).rejects.toThrow("simulated interruption");
  expect(await recovery.list()).toEqual([
    expect.objectContaining({ legacyId: oldNotice.id, state: "resolved" }),
  ]);
  first.close();
  const interrupted = await copySnapshot(h.active, h.post);
  expect(interrupted["projects/workspaces.v2.json.sqlite-migrated"]).toBeDefined();
  expect(await inventory(h.pre)).toEqual(pre);
  const retried = await openCandidate(h.active);
  expect(await retried.migrate()).toBe(1);
  expect(await retried.migrate()).toBe(0);
  await expectJournal(h.active, retried, "F");
  expect(await readFile(retried.files.filePath + ".sqlite-migrated")).toEqual(marker);
  expect(await readFile(join(h.active, "finish-subscriptions.json"))).toEqual(preservedWatchBytes);
  await replay(h.active, retried, "F", true);
  retried.close();
  expect(await inventory(h.post)).toEqual(interrupted);
  await expectOpaqueBytes(h.active);
});

test("a copied future grouping sidecar remains intact when candidate readers refuse it", async () => {
  const h = await fixture();
  const path = join(h.active, "projects/project-groups.json");
  const future =
    '{ "version":2, "projects":{"project-six":{"future":"retain"}}, "operations":[] }\n';
  await writeFile(path, future);
  const pre = await copySnapshot(h.active, h.pre);
  const first = await openCandidate(h.active);
  await expect(first.projects.getProjectGrouping("project-six")).rejects.toThrow(/damaged/);
  await expect(first.projects.setProjectGrouping(originalGrouping)).rejects.toThrow(/damaged/);
  expect(await readFile(path, "utf8")).toBe(future);
  first.close();
  const post = await copySnapshot(h.active, h.post);
  await restoreSnapshot(h.pre, h.active);
  expect(await inventory(h.active)).toEqual(pre);
  const second = await openCandidate(h.active);
  await expect(second.projects.listProjectGrouping()).rejects.toThrow(/damaged/);
  expect(await readFile(path, "utf8")).toBe(future);
  second.close();
  expect(await inventory(h.post)).toEqual(post);
  await expectOpaqueBytes(h.active);
});

test("fresh state creates exactly the ten bootstrap modules and refuses both v2 queue readers", async () => {
  const root = await createTempDir("state-fresh-", { cleanup: "manual" });
  cleanup.push(() => removeTempDir(root));
  const c = await openCandidate(root);
  expect(
    c.database.read((sql) =>
      sql
        .all<{ module: string }>("SELECT module FROM schema_versions ORDER BY module")
        .map((row) => row.module),
    ),
  ).toEqual(candidateModules.map((m) => m.name).sort());
  expect(await c.queue.listAll()).toEqual([]);
  await uncertain(c.queue);
  c.close();
  const original = await inventory(root);
  for (const release of releases) {
    expect(() =>
      openDaemonDatabase({ path: dbPath(root), modules: frozenModules(release), logger }),
    ).toThrow(/version|reader|newer/i);
    expect(await inventory(root)).toEqual(original);
  }
  const reopened = await openCandidate(root);
  expect(await reopened.queue.listAll()).toEqual([
    expect.objectContaining({ id: "client-original", held: true, uncertain: true }),
  ]);
  reopened.close();
});

test("losing the database after retirement blocks every file intake while the saved owner set remains recoverable", async () => {
  const h = await fixture();
  const first = await openCandidate(h.active);
  await first.migrate();
  const before = await first.queue.listAll();
  first.close();
  const saved = await copySnapshot(h.active, h.pre);
  await rename(dbPath(h.active), join(h.root, "simulated-loss.db"));
  const damaged = services(h.active, openDatabase(h.active));
  await expect(damaged.workspaces.initialize()).rejects.toThrow(/migrat|backup|database/i);
  await expect(damaged.agents.initialize()).rejects.toThrow(/backup|database/i);
  await expect(damaged.messages.initialize()).rejects.toThrow(/backup|database/i);
  await expect(damaged.creations.initialize()).rejects.toThrow(/backup|database/i);
  damaged.close();
  expect(await restoreSnapshot(h.pre, h.active)).toEqual(saved);
  const repaired = await openCandidate(h.active);
  expect(await repaired.queue.listAll()).toEqual(before);
  await expectOwners(repaired, "F");
  repaired.close();
});

test.each([
  "agents/broken.json",
  "creations/" + identity + ".json",
  "agent-requests/" + receipt("lost") + ".json",
  "projects/workspaces.v2.json",
])("malformed intake at %s cannot silently purge queue owners", async (name) => {
  const h = await fixture();
  const pre = await copySnapshot(h.active, h.pre);
  const bad = name.startsWith("projects/") ? '[{"broken":true}]' : "{";
  await put(h.active, name, bad);
  for (let restart = 0; restart < 2; restart++) {
    await expect(openCandidate(h.active)).rejects.toThrow(/import|workspace|record|invalid/i);
    expect(await readFile(join(h.active, name), "utf8")).toBe(bad);
    const db = openDatabase(h.active);
    expect((await createSqliteAgentMessageQueueStore(db).listAll()).map((row) => row.id)).toEqual([
      "client-original",
      "ambiguous",
      "confirmed",
      "receipt-done",
      "positive",
    ]);
    db.close();
  }
  expect(await restoreSnapshot(h.pre, h.active)).toEqual(pre);
  const repaired = await openCandidate(h.active);
  await expectOwners(repaired, "F");
  repaired.close();
});

test("a changed Claude ID survives a SQLite reopen only after matching init", async () => {
  const h = await fixture();
  const config = { provider: "claude", cwd: h.active };
  const initial = {
    provider: "claude",
    sessionId: "confirmed-A",
    nativeHandle: "confirmed-A",
    metadata: { cwd: h.active, model: "opus", modeId: "default" },
  };
  const first = await openCandidate(h.active);
  await first.agents.upsert({
    id: "claude-owner",
    ...config,
    createdAt: AT,
    updatedAt: AT,
    lastStatus: "idle",
    labels: {},
    metadata: {},
    persistence: initial,
  });
  first.close();
  for (const [announced, initialized] of [
    ["missing-B", false],
    ["missing-C", false],
    ["confirmed-D", true],
  ] as const) {
    const c = await openCandidate(h.active);
    const record = await c.agents.get("claude-owner");
    if (!record?.persistence) throw new Error("missing saved Claude owner");
    const peer = new FakeClaude();
    const launches: Array<string | undefined> = [];
    const client = new ClaudeAgentClient({
      logger,
      queryFactory: (input) => {
        launches.push(input.options.resume);
        return peer.queryFactory(input);
      },
      resolveBinary: async () => "/synthetic/claude",
      resolveVersion: async () => "2.1.23",
    });
    const session = await client.resumeSession(record.persistence, config);
    try {
      const events: string[] = [];
      session.subscribe((event) => {
        if (event.type === "thread_started") events.push(event.sessionId);
      });
      await session.startTurn("heartbeat");
      await peer.received("heartbeat");
      expect(launches).toEqual(["confirmed-A"]);
      const before = structuredClone(session.describePersistence());
      peer.emit(peer.lifecycle("heartbeat", "started"), {
        type: "assistant",
        session_id: announced,
        message: { content: "Loading settings" },
      });
      await peer.drained();
      expect(session.describePersistence()).toEqual(before);
      if (initialized)
        peer.emit(createInitMessage(announced), createSuccessResult({ session_id: announced }));
      else
        peer.emit(
          createAbortedResult({ session_id: announced, errors: ["Managed settings unavailable"] }),
        );
      peer.emit(peer.lifecycle("heartbeat", "completed"));
      await peer.drained();
      expect(events).toEqual(initialized ? [announced] : []);
      const saved = session.describePersistence();
      expect(saved?.sessionId).toBe(initialized ? announced : "confirmed-A");
      if (!initialized) expect(saved).toEqual(before);
      await c.agents.upsert({ ...record, persistence: saved });
    } finally {
      await session.close();
      c.close();
    }
  }
  const last = await openCandidate(h.active);
  expect((await last.agents.get("claude-owner"))?.persistence?.sessionId).toBe("confirmed-D");
  last.close();
});

test("a notice already completed before the journal acknowledgement is not admitted again after two restarts", async () => {
  const h = await fixture();
  const sends: string[] = [];
  for (const crash of [true, false, false]) {
    const c = await openCandidate(h.active);
    const journal = c.subscriptions.legacyRecovery!;
    const intake = migrateLegacyFinishSubscriptions({
      paseoHome: h.active,
      serverId: "server",
      logger,
      store: {
        ...c.subscriptions,
        legacyRecovery: crash
          ? {
              ...journal,
              acknowledgeNotice: async () => {
                throw new Error("lost journal acknowledgement");
              },
            }
          : journal,
      },
      onLegacyUndelivered: async (notice) => {
        const input = { agentId: notice.callerAgentId, messageId: notice.notificationId };
        const request = { child: notice.childAgentId, id: notice.messageId };
        await c.messages.accept({
          ...input,
          request,
          admit: async () => {
            sends.push(input.messageId);
          },
        });
        await c.messages.complete({ ...input, fingerprint: fingerprintRequest(request) });
        return "enqueued";
      },
    });
    if (crash) await expect(intake).rejects.toThrow("lost journal acknowledgement");
    else await intake;
    expect(sends).toEqual(["undelivered:child:client-dropped"]);
    expect((await journal.list()).find((row) => row.legacyId === "legacy-six-dropped")?.state).toBe(
      crash ? "notice_pending" : "resolved",
    );
    expect(await c.queue.listAll()).toHaveLength(5);
    c.close();
  }
});

test("malformed legacy finish bytes remain opaque beside a valid journal", async () => {
  const h = await fixture();
  const broken = Buffer.from([0xff, 0xfe, 0x7b, 0x00, 0x80]);
  await put(h.active, retiredWatchFile, broken);
  for (const expectedImports of [1, 0, 0]) {
    const c = await openCandidate(h.active);
    expect(await c.migrate()).toBe(expectedImports);
    const source = (await c.subscriptions.legacyRecovery!.sources()).find(
      (row) => row.sourceHash === sha(broken),
    );
    expect(source?.error).toEqual(expect.any(String));
    expect(Buffer.from(source!.bytes)).toEqual(broken);
    expect(await readFile(join(h.active, retiredWatchFile))).toEqual(broken);
    expect(
      (await c.subscriptions.legacyRecovery!.list()).find((row) => row.legacyId === messageWatch.id)
        ?.state,
    ).toBe("needs_review");
    c.close();
  }
});

function count(database: DaemonDatabase, table: string) {
  return database.read((sql) => sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM " + table)?.n);
}

test.each(["after commit", "after backup"] as const)(
  "workspace upgrade resumes %s without replacing a prior backup",
  async (cut) => {
    const h = await fixture();
    const files = workspaceRegistryFiles(h.active);
    const bytes = await readFile(files.legacyFilePath);
    await writeFile(files.legacyFilePath + ".migrated", "prior backup");
    const db = openDatabase(h.active);
    const interrupted = interceptDatabase(db, {
      afterWrite: () => {
        if (count(db, "workspace_registry_meta") === 1) throw new Error("interrupted");
      },
    });
    const workspace = new SqliteWorkspaceRegistry({
      database: interrupted,
      paseoHome: h.active,
      logger,
    });
    await expect(workspace.initialize()).rejects.toThrow();
    expect(count(db, "workspaces")).toBe(2);
    db.close();
    if (cut === "after backup")
      await rename(files.legacyFilePath, files.legacyFilePath + ".migrated-2");
    for (let restart = 0; restart < 2; restart++) {
      const c = await openCandidate(h.active);
      expect(await c.workspaces.listAll()).toHaveLength(2);
      expect(await readFile(files.legacyFilePath + ".migrated", "utf8")).toBe("prior backup");
      expect(await readFile(files.legacyFilePath + ".migrated-2")).toEqual(bytes);
      expect(JSON.parse(await readFile(files.filePath + ".sqlite-migrated", "utf8"))).toMatchObject(
        { backupFile: "workspaces.json.migrated-2" },
      );
      expect(await c.queue.listAll()).toHaveLength(5);
      c.close();
    }
  },
);

test.each(["agents", "message_receipts"] as const)(
  "a committed 2,000 row %s batch is safe to repeat before the last record and marker",
  async (table) => {
    const h = await fixture();
    const isAgent = table === "agents";
    // Importers independently batch 2,000 identities. Keep the final identity in a second batch.
    const extra = isAgent ? 1998 : 1999;
    for (let base = 0; base < extra; base += 32) {
      await Promise.all(
        Array.from({ length: Math.min(32, extra - base) }, async (_, offset) => {
          const id = "filler-" + (base + offset);
          if (isAgent) {
            await put(
              h.active,
              "agents/" + id + ".json",
              JSON.stringify({
                id,
                provider: "codex",
                cwd: rawChild.cwd,
                createdAt: AT,
                updatedAt: AT,
                lastStatus: "idle",
              }),
            );
          } else {
            await put(
              h.active,
              "agent-requests/" + receipt(id) + ".json",
              JSON.stringify({
                fingerprint: fingerprintRequest({}),
                agentId: "child",
                state: "pending",
              }),
            );
          }
        }),
      );
    }
    const db = openDatabase(h.active);
    const broken = services(
      h.active,
      interceptDatabase(db, {
        afterWrite: () => {
          if (count(db, table) === 2000) throw new Error("committed batch");
        },
      }),
    );
    await expect((isAgent ? broken.agents : broken.messages).initialize()).rejects.toThrow(
      "committed batch",
    );
    expect(count(db, table)).toBe(2000);
    expect(count(db, isAgent ? "agent_storage_meta" : "message_receipts_meta")).toBe(0);
    expect(await broken.queue.listAll()).toHaveLength(5);
    broken.close();
    for (let restart = 0; restart < 2; restart++) {
      const c = await openCandidate(h.active);
      expect(count(c.database, table)).toBe(2001);
      await expectOwners(c, "F");
      expect(await c.queue.listAll()).toHaveLength(5);
      c.close();
    }
  },
);

test.each(["agent_storage_meta", "creation_receipts", "message_receipts_meta"] as const)(
  "a crash immediately after committing %s keeps ownership through repeat import",
  async (table) => {
    const h = await fixture();
    const db = openDatabase(h.active);
    const broken = services(
      h.active,
      interceptDatabase(db, {
        afterWrite: () => {
          if (count(db, table)) throw new Error("lost after commit");
        },
      }),
    );
    const target = {
      agent_storage_meta: broken.agents,
      creation_receipts: broken.creations,
      message_receipts_meta: broken.messages,
    }[table];
    await expect(target.initialize()).rejects.toThrow("lost after commit");
    expect(count(db, table)).toBe(1);
    if (table === "creation_receipts") expect(count(db, "creation_claims")).toBe(0);
    expect(await broken.queue.listAll()).toHaveLength(5);
    broken.close();
    // Before retirement a writer may have added another identity to the source.
    if (table === "message_receipts_meta")
      await put(
        h.active,
        "agent-requests/" + receipt("late") + ".json",
        JSON.stringify({
          agentId: "child",
          state: "completed",
          fingerprint: fingerprintRequest({}),
        }),
      );
    for (let restart = 0; restart < 2; restart++) {
      const c = await openCandidate(h.active);
      await expectOwners(c, "F");
      if (table === "message_receipts_meta")
        expect(await c.messages.hasCompleted({ agentId: "child", messageId: "late" })).toBe(true);
      expect(await c.queue.listAll()).toHaveLength(5);
      c.close();
    }
  },
);

test("schema commit followed by a crash and receipt completion before queue purge do not duplicate the accepted send", async () => {
  const h = await fixture();
  const db = openDatabase(h.active);
  const before = await createSqliteAgentMessageQueueStore(db).listAll();
  expect(before.map((row) => row.state)).toEqual([
    "queued",
    "dispatching",
    "dispatching",
    "dispatching",
    "queued",
  ]);
  expect(count(db, "agents")).toBe(0);
  db.close();
  const c = await openCandidate(h.active);
  expect(await c.queue.listAll()).toEqual(before);
  const save = c.queue.remove.bind(c.queue);
  const failures: string[] = [];
  const store = {
    ...c.queue,
    remove: async (id: string, ids: readonly string[]) => {
      if (ids.includes("positive")) {
        failures.push(...ids);
        throw new Error("lost purge");
      }
      return save(id, ids);
    },
  };
  await replay(h.active, { ...c, queue: store }, "F", true, true);
  expect(failures.length).toBeGreaterThan(1);
  expect(new Set(failures)).toEqual(new Set(["positive"]));
  expect(await c.messages.hasCompleted({ agentId: "child", messageId: "positive" })).toBe(true);
  expect((await c.queue.listAll()).find((row) => row.id === "positive")?.state).toBe("dispatching");
  c.close();
  for (let restart = 0; restart < 2; restart++) {
    const next = await openCandidate(h.active);
    await replay(h.active, next, "F", false);
    next.close();
  }
});
