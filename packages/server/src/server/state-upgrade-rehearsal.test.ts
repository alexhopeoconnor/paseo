import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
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
  FileBackedWorkspaceRegistry,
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
// F's draft envelope version is9 and its checkpoint schema accepts1/2/3. No app module is run here.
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

function openDatabase(home: string, candidate = false) {
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: candidate
      ? [agentMessageQueueSchema, agentSubscriptionsSchema]
      : [agentMessageQueueSchema],
    logger,
  });
  cleanup.push(() => database.close());
  return database;
}

function registries(home: string) {
  const files = workspaceRegistryFiles(home);
  return {
    projects: new FileBackedProjectRegistry(join(home, "projects/projects.json"), logger),
    workspaces: new FileBackedWorkspaceRegistry(files.filePath, logger, {
      legacyFilePath: files.legacyFilePath,
    }),
    files,
  };
}

async function openCandidate(home: string) {
  const result = registries(home);
  await result.projects.initialize();
  await result.workspaces.initialize();
  const database = openDatabase(home, true);
  const queue = createSqliteAgentMessageQueueStore(database);
  const subscriptions = createSqliteAgentSubscriptionStore(database);
  const migrate = () =>
    migrateLegacyFinishSubscriptions({
      paseoHome: home,
      serverId: "server",
      store: subscriptions,
      logger,
    });
  return { ...result, database, queue, subscriptions, migrate };
}

async function uncertain(queue: AgentMessageQueueStore, id = "client-original") {
  expect((await queue.enqueue(queuedMessage(id))).status).toBe("inserted");
  await queue.markDispatching("child", [id], AT);
  await queue.markUncertain("child", [id]);
}

async function seedSix(home: string) {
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
  await writeFile(
    join(home, "finish-subscriptions.json"),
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
    ) + "\n",
  );
  for (const [path, bytes] of Object.entries(opaqueFiles)) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), bytes);
  }
  const database = openDatabase(home);
  try {
    await uncertain(createSqliteAgentMessageQueueStore(database));
  } finally {
    database.close();
  }
}

async function fixture() {
  const root = await createTempDir("copied-state-rehearsal-", { cleanup: "manual" });
  cleanup.push(() => removeTempDir(root));
  const active = join(root, "active");
  await seedSix(active);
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

async function expectNoUncertainReplay(home: string, queue: AgentMessageQueueStore) {
  const before = await queue.listAll();
  const dispatch = vi.fn(async () => "turn_started" as const);
  const errors: unknown[] = [];
  const timers = new Set<() => void>();
  const delivery = createAgentMessageDelivery({
    store: queue,
    paseoHome: home,
    isRunning: () => false,
    readHistory: async () => [],
    dispatch,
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
    await delivery.sendDirect(
      { recipientId: "child", prompt: "fresh fixture input", messageId: "fresh-fixture" },
      async () => ({ disposition: "steered" }),
    );
    // Drive the scheduler and let serialized queue work finish before observing the fence.
    for (let tick = 0; tick < 3; tick++) {
      const due = [...timers];
      timers.clear();
      for (const callback of due) callback();
      await setImmediate();
    }
  } finally {
    await delivery.close();
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(errors).toEqual([]);
  expect(await queue.listAll()).toEqual(before);
  expect(before.every((record) => record.uncertain && record.held)).toBe(true);
}

test("copied .6 state upgrades, whole-backup restores, and re-upgrades while keeping post-upgrade data separate", async () => {
  const h = await fixture();
  const pre = await copySnapshot(h.active, h.pre);
  const legacyWorkspaceBytes = await readFile(join(h.active, "projects/workspaces.json"));
  const upgraded = await openCandidate(h.active);
  expect(await upgraded.migrate()).toBe(1);
  expect((await upgraded.workspaces.listAll()).map((item) => item.workspaceId)).toEqual([
    "workspace-six",
    "workspace-archived",
  ]);
  const originalQueue = await upgraded.queue.listAll();
  expect(originalQueue).toEqual([
    expect.objectContaining({ ...queuedMessage(), uncertain: true, held: true, state: "queued" }),
  ]);
  await expectNoUncertainReplay(h.active, upgraded.queue);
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
  expect(await readFile(join(h.active, "projects/workspaces.json"))).toEqual(legacyWorkspaceBytes);
  upgraded.database.close();
  const post = await copySnapshot(h.active, h.post);
  expect(post["projects/workspaces.v2.json"]).toBeDefined();
  expect(post["paseo.db"]).not.toBe(pre["paseo.db"]);
  expect(await restoreSnapshot(h.pre, h.active)).toEqual(pre);
  expect(await inventory(h.post)).toEqual(post);
  await expect(readFile(join(h.active, "projects/workspaces.v2.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expectOpaqueBytes(h.active);

  // This is the consistent predecessor dataset: v1 string project IDs and the unchanged F queue schema.
  const restoredLegacy = JSON.parse(
    (await readFile(join(h.active, "projects/workspaces.json"))).toString(),
  ) as Array<{ projectId: unknown }>;
  expect(restoredLegacy.every((record) => typeof record.projectId === "string")).toBe(true);
  const predecessor = openDatabase(h.active);
  expect(await createSqliteAgentMessageQueueStore(predecessor).listAll()).toEqual(originalQueue);
  expect(
    predecessor.read((sql) =>
      sql.get("SELECT name FROM sqlite_master WHERE name = 'agent_subscriptions'"),
    ),
  ).toBeUndefined();
  predecessor.close();

  const reupgraded = await openCandidate(h.active);
  expect(await reupgraded.migrate()).toBe(1);
  expect(await reupgraded.migrate()).toBe(0);
  expect((await reupgraded.workspaces.listAll()).map((row) => row.workspaceId)).toEqual([
    "workspace-six",
    "workspace-archived",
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
  expect(recovered).toHaveLength(3);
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
  expect(await reupgraded.queue.listAll()).toEqual(originalQueue);
  await expectNoUncertainReplay(h.active, reupgraded.queue);
  reupgraded.database.close();
  await expectOpaqueBytes(h.active);

  const retainedPost = await openCandidate(h.post);
  expect(await retainedPost.workspaces.get("workspace-candidate-only")).toMatchObject({
    projectId: null,
  });
  expect((await retainedPost.queue.listAll()).map((row) => row.id)).toEqual([
    "client-original",
    "candidate-only-uncertain",
  ]);
  expect(
    (await retainedPost.subscriptions.legacyRecovery!.list()).find(
      (row) => row.legacyId === messageWatch.id,
    ),
  ).toMatchObject({ state: "resolved", resolution: { outcome: "canceled" } });
  retainedPost.database.close();
  expect(await inventory(h.pre)).toEqual(pre);
  expect(await inventory(h.post)).toEqual(post);
});

test("a copied empty v2 stays authoritative through whole-backup restoration and re-upgrade", async () => {
  const h = await fixture();
  const { filePath, legacyFilePath } = workspaceRegistryFiles(h.active);
  await writeFile(filePath, "[]\n");
  const pre = await copySnapshot(h.active, h.pre);
  const first = await openCandidate(h.active);
  await first.migrate();
  expect(await first.workspaces.listAll()).toEqual([]);
  first.database.close();
  await writeFile(legacyFilePath, "[]\n");
  await copySnapshot(h.active, h.post);
  await restoreSnapshot(h.pre, h.active);
  expect(await inventory(h.active)).toEqual(pre);
  const second = await openCandidate(h.active);
  expect(await second.workspaces.listAll()).toEqual([]);
  expect(await readFile(filePath, "utf8")).toBe("[]\n");
  expect(JSON.parse(await readFile(legacyFilePath, "utf8"))).toHaveLength(2);
  second.database.close();
  await expectOpaqueBytes(h.active);
});

test("an interruption after registry migration preserves the old watch bytes and retries its recovery intake once", async () => {
  const h = await fixture();
  const pre = await copySnapshot(h.active, h.pre);
  const first = await openCandidate(h.active);
  const v2 = await readFile(first.files.filePath);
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
  expect(await recovery.list()).toEqual([]);
  first.database.close();
  const interrupted = await copySnapshot(h.active, h.post);
  expect(interrupted["projects/workspaces.v2.json"]).toBeDefined();
  expect(await inventory(h.pre)).toEqual(pre);
  const retried = await openCandidate(h.active);
  expect(await retried.migrate()).toBe(1);
  expect(await retried.migrate()).toBe(0);
  expect(await retried.subscriptions.legacyRecovery!.list()).toHaveLength(3);
  expect(await readFile(retried.files.filePath)).toEqual(v2);
  expect(await readFile(join(h.active, "finish-subscriptions.json"))).toEqual(preservedWatchBytes);
  await expectNoUncertainReplay(h.active, retried.queue);
  retried.database.close();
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
  first.database.close();
  const post = await copySnapshot(h.active, h.post);
  await restoreSnapshot(h.pre, h.active);
  expect(await inventory(h.active)).toEqual(pre);
  const second = await openCandidate(h.active);
  await expect(second.projects.listProjectGrouping()).rejects.toThrow(/damaged/);
  expect(await readFile(path, "utf8")).toBe(future);
  second.database.close();
  expect(await inventory(h.post)).toEqual(post);
  await expectOpaqueBytes(h.active);
});
