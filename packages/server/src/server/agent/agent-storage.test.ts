import { describe, expect, test, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import { Session as InspectorSession } from "node:inspector/promises";
import type { HeapProfiler } from "node:inspector";

import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "../test-utils/database.js";
import {
  agentStorageSchema,
  parseStoredAgentRecord,
  type StoredAgentRecord,
  type AgentOrderPosition,
} from "./agent-storage.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { buildConfigOverrides, buildSessionConfig } from "../persistence-hooks.js";
import { buildDefaultCapabilities, createManagedAgent } from "./test-utils/managed-agent.js";
import { ARCHIVE_STOP_INTENT_RECORD_KEY } from "./agent-storage.js";
import {
  ARCHIVE_STOP_PENDING_METADATA_KEY,
  OPENCODE_V2_SERVICE_IDENTITY_METADATA_KEY,
} from "./persistence-metadata.js";
import type { AgentPersistenceHandle } from "./agent-sdk-types.js";

/** The plan steps that walk a whole table. SQLite always reports virtual `json_each` as a scan. */
function tableScans(steps: string[]): string[] {
  return steps.filter((step) => step.startsWith("SCAN ") && !/ USING | VIRTUAL TABLE /.test(step));
}

describe("AgentStorage", () => {
  let tmpDir: string;
  let storagePath: string;
  let storage: AgentStorage;
  const logger = createTestLogger();
  const opened: DaemonDatabase[] = [];

  /** Without `database`, two instances behave like one home before and after a restart. */
  function openStorage(database?: DaemonDatabase): AgentStorage {
    return new AgentStorage(storagePath, logger, database && { database });
  }

  function openDatabase(): DaemonDatabase {
    const database = openDaemonDatabase({
      path: ":memory:",
      modules: [agentStorageSchema],
      logger,
    });
    opened.push(database);
    return database;
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agent-registry-"));
    storagePath = path.join(tmpDir, "agents");
    storage = openStorage();
  });

  afterEach(() => {
    for (const database of opened.splice(0)) database.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function writeRecordFile(
    name: string,
    fields: { id: string; [key: string]: unknown },
  ): Promise<void> {
    const file = path.join(storagePath, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ ...storedRecord(fields.id), ...fields }));
  }

  function storedRecord(id: string): StoredAgentRecord {
    return {
      id,
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
      lastStatus: "idle",
    };
  }

  test("workspace and active queries follow updates, removal, and reload", async () => {
    const base = {
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    await storage.upsert({
      ...base,
      id: "a",
      workspaceId: "one",
      lastUserMessageAt: base.createdAt,
    });
    await storage.upsert({ ...base, id: "b", workspaceId: "two", archivedAt: base.createdAt });
    expect((await storage.listActive()).map((r) => r.id)).toEqual(["a"]);
    await storage.upsert({
      ...base,
      id: "a",
      workspaceId: "two",
      lastUserMessageAt: base.updatedAt,
    });
    expect(await storage.listByWorkspaces(["one"])).toEqual([]);
    expect((await storage.listByWorkspaces(["two"])).map((r) => r.id)).toEqual(["a"]);
    expect(
      (await storage.listByWorkspaces(["two"], { includeArchived: true })).map((r) => r.id).sort(),
    ).toEqual(["a", "b"]);
    expect(await storage.lastUserMessageAtByWorkspace(["one", "two"])).toEqual(
      new Map([["two", base.createdAt]]),
    );
    await storage.flush();
    const reloaded = openStorage();
    expect((await reloaded.listActive()).map((r) => r.id)).toEqual(["a"]);
    expect(
      await reloaded.lastUserMessageAtByWorkspace(["two"], { excludeAgentIds: ["a"] }),
    ).toEqual(new Map());
    await reloaded.remove("a");
    expect(await reloaded.listActive()).toEqual([]);
    expect(await reloaded.lastUserMessageAtByWorkspace(["two"])).toEqual(new Map());
  });

  test("record changes report the stored and the removed record once the cache holds them", async () => {
    const base = {
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    const titleOf = (record: StoredAgentRecord | null) => record?.title ?? null;
    const seen: { previous: string | null; next: string | null; stored: Promise<string | null> }[] =
      [];
    storage.onRecordChange(({ previous, next }) => {
      const id = (next ?? previous)!.id;
      seen.push({
        previous: previous?.title ?? null,
        next: next?.title ?? null,
        // What a reader that the listener wakes finds in the store.
        stored: storage.get(id).then(titleOf),
      });
    });

    await storage.upsert({ ...base, id: "a", workspaceId: "one", title: "First" });
    await storage.upsert({ ...base, id: "a", workspaceId: "one", title: "Second" });
    await storage.remove("a");

    expect(seen.map(({ previous, next }) => ({ previous, next }))).toEqual([
      { previous: null, next: "First" },
      { previous: "First", next: "Second" },
      { previous: "Second", next: null },
    ]);
    expect(await Promise.all(seen.map(({ stored }) => stored))).toEqual(["First", "Second", null]);
  });

  test("a listener that throws does not fail the write", async () => {
    storage.onRecordChange(() => {
      throw new Error("listener broke");
    });
    const record = {
      id: "a",
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };

    await storage.upsert(record);

    await expect(storage.get("a")).resolves.toMatchObject({ id: "a" });
  });

  test("single-agent lookups keep allocations bounded with a large stored history", async () => {
    await fs.mkdir(storagePath, { recursive: true });
    const record = {
      id: "history-0",
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    for (let offset = 0; offset < 2048; offset += 64) {
      await Promise.all(
        Array.from({ length: 64 }, (_, index) => {
          const id = `history-${offset + index}`;
          return fs.writeFile(
            path.join(storagePath, `${id}.json`),
            JSON.stringify({ ...record, id }),
          );
        }),
      );
    }
    await storage.initialize();
    expect(await storage.listAll()).toHaveLength(2048);
    const expected = await storage.get(record.id);
    expect(expected).toMatchObject(record);

    const inspector = new InspectorSession();
    inspector.connect();
    let allocatedBytes = 0;
    let matches = 0;
    try {
      await inspector.post("HeapProfiler.startSampling", {
        samplingInterval: 16384,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      for (let index = 0; index < 1000; index++) {
        if ((await storage.get(record.id)) === expected) matches++;
      }
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      const sum = (node: HeapProfiler.SamplingHeapProfileNode): number =>
        node.selfSize + node.children.reduce((bytes, child) => bytes + sum(child), 0);
      allocatedBytes = sum(profile.head);
    } finally {
      inspector.disconnect();
    }

    expect(matches).toBe(1000);
    // Copying this history on every lookup allocates >16 MiB. Allow generous
    // sampling/runtime overhead without relying on the host's execution speed.
    expect(allocatedBytes).toBeLessThan(4 * 1024 * 1024);
  });

  test("ordinary snapshots preserve provider-switch previousSessions", async () => {
    const oldHandle = { provider: "claude" as const, sessionId: "old-session" };
    const newHandle = { provider: "codex" as const, sessionId: "new-session" };
    const agent = createManagedAgent({ id: "agent-previous", cwd: "/tmp/project" });
    await storage.applySnapshot(agent, { previousSessions: [oldHandle] });
    // A routine snapshot from a live session carries no previousSessions; it must
    // not erase the provider-switch history.
    await storage.applySnapshot(agent);

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    await reloaded.initialize();
    expect((await reloaded.get("agent-previous"))?.previousSessions).toEqual([oldHandle]);

    await storage.applySnapshot(agent, { previousSessions: [newHandle] });
    const replaced = new AgentStorage(storagePath, createTestLogger());
    await replaced.initialize();
    expect((await replaced.get("agent-previous"))?.previousSessions).toEqual([newHandle]);
  });

  test("applySnapshot persists configs and snapshot metadata", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-1",
        cwd: "/tmp/project",
        currentModeId: "coding",
        lifecycle: "idle",
        config: {
          title: "Initial title",
          modeId: "coding",
          model: "gpt-5.1",
          systemPrompt: "Be terse and explicit.",
          providerOptions: { allowedTools: ["Read"] },
          mcpServers: {
            paseo: {
              type: "stdio",
              command: "node",
              args: ["/tmp/mcp-stdio-socket-bridge-cli.mjs", "--socket", "/tmp/test.sock"],
            },
          },
        },
      }),
    );

    const records = await storage.listAll();
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record.provider).toBe("claude");
    expect(record.config?.modeId).toBe("coding");
    expect(record.config?.model).toBe("gpt-5.1");
    expect(record.config?.systemPrompt).toBe("Be terse and explicit.");
    expect(record.config?.mcpServers).toEqual({
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-stdio-socket-bridge-cli.mjs", "--socket", "/tmp/test.sock"],
      },
    });
    expect(record.lastModeId).toBe("coding");
    expect(record.lastStatus).toBe("idle");

    const reloaded = openStorage();
    const [persisted] = await reloaded.listAll();
    expect(persisted.cwd).toBe("/tmp/project");
    expect(persisted.config?.providerOptions).toEqual({ allowedTools: ["Read"] });
  });

  test("applySnapshot stores and reloads composer values as providerOptions", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-provider-options",
        config: { providerOptions: { fast_mode: true } },
      }),
    );

    const reloaded = openStorage();
    const persisted = await reloaded.get("agent-provider-options");
    expect(persisted?.config?.providerOptions).toEqual({ fast_mode: true });
    expect(buildSessionConfig(persisted!).providerOptions).toEqual({ fast_mode: true });
    expect(buildConfigOverrides(persisted!)).toMatchObject({
      cwd: "/tmp/project",
      providerOptions: { fast_mode: true },
    });
  });

  test("session metrics survive a daemon restart and follow the latest snapshot", async () => {
    const sessionMetrics = [
      { label: "Cost", value: "$1.23" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    await storage.applySnapshot(createManagedAgent({ id: "agent-metrics", sessionMetrics }));

    const reloaded = openStorage();
    expect((await reloaded.get("agent-metrics"))?.sessionMetrics).toEqual(sessionMetrics);

    await reloaded.applySnapshot(createManagedAgent({ id: "agent-metrics" }));
    const cleared = openStorage();
    expect(await cleared.get("agent-metrics")).not.toHaveProperty("sessionMetrics");
  });

  test("a record stored with featureValues loads them in providerOptions", async () => {
    await writeRecordFile("agent-legacy.json", {
      id: "agent-legacy",
      config: {
        providerOptions: { allowedTools: ["Read"], fast_mode: false },
        featureValues: { fast_mode: true, service_tier: "fast" },
      },
      features: [
        { type: "toggle", id: "fast_mode", label: "Fast mode", value: true },
        {
          type: "select",
          id: "service_tier",
          label: "Speed",
          value: "fast",
          options: [
            { id: "default", label: "Normal", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ],
    });

    const reloaded = openStorage();
    const persisted = await reloaded.get("agent-legacy");

    // An explicit providerOptions key wins over the same featureValues key.
    expect(persisted?.config?.providerOptions).toEqual({
      allowedTools: ["Read"],
      fast_mode: false,
      service_tier: "fast",
    });
    expect(persisted?.config).not.toHaveProperty("featureValues");
    expect(persisted).not.toHaveProperty("features");
    expect(persisted?.controls).toEqual([
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "fast", label: "Fast" },
        ],
      },
    ]);
  });

  test("preserves future raw fields while folding legacy values and writing a snapshot", async () => {
    const agentId = "agent-future-fields";
    const persistence = {
      provider: "codex" as const,
      sessionId: "future-session",
      nativeHandle: "future-native",
      metadata: {},
    };
    const raw = {
      ...storedRecord(agentId),
      persistence: { ...persistence, futurePersistence: { retained: true } },
      config: { futureConfig: { retained: true }, featureValues: { legacy_fast: true } },
      runtimeInfo: {
        provider: "codex",
        sessionId: "future-session",
        futureRuntime: { retained: true },
      },
      futureRoot: { retained: true },
      features: [{ type: "toggle", id: "legacy_fast", label: "Legacy fast", value: true }],
    };
    delete raw.controls;
    await writeRecordFile(`${agentId}.json`, raw);

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const parsed = await reloaded.get(agentId);
    expect(parsed?.config?.providerOptions).toMatchObject({ legacy_fast: true });
    expect(parsed).not.toHaveProperty("features");

    await reloaded.applySnapshot(
      createManagedAgent({
        id: agentId,
        provider: "codex",
        persistence,
        lifecycle: "idle",
        updatedAt: new Date("2025-01-04T00:00:00.000Z"),
      }),
    );
    const rewritten = await new AgentStorage(storagePath, logger).get(agentId);
    expect(rewritten).not.toBeNull();
    expect(rewritten).toMatchObject({ futureRoot: { retained: true } });
    expect(rewritten?.config).toMatchObject({ futureConfig: { retained: true } });
    expect(rewritten?.persistence).toMatchObject({ futurePersistence: { retained: true } });
    expect(rewritten?.runtimeInfo).toMatchObject({ futureRuntime: { retained: true } });
    expect(rewritten?.config).not.toHaveProperty("featureValues");
    expect(rewritten).not.toHaveProperty("features");
  });

  test("applySnapshot stores and reloads a whole tool policy", async () => {
    const toolPolicy = {
      preapproved: [
        { kind: "mcp" as const, server: "hub", tool: "reply" },
        { kind: "tool" as const, name: "Bash" },
      ],
      unmatched: "deny" as const,
      denyMessage: "Nobody is here.",
    };

    await storage.applySnapshot(createManagedAgent({ id: "agent-policy", config: { toolPolicy } }));

    const reloaded = await openStorage().get("agent-policy");
    expect(reloaded?.config?.toolPolicy).toEqual(toolPolicy);
  });

  test.each([
    ["no policy", undefined, []],
    [
      "grants only",
      { preapproved: [{ kind: "mcp" as const, server: "hub", tool: "reply" }] },
      [{ kind: "mcp", server: "hub", tool: "reply" }],
    ],
  ])(
    "keeps refusing a daemon-owned agent stored with %s",
    async (_label, toolPolicy, preapproved) => {
      await storage.applySnapshot(
        createManagedAgent({
          id: "agent-owned",
          owner: { kind: "daemon", daemonId: "daemon", executionId: "execution" },
          config: { toolPolicy },
        }),
      );

      const reloaded = await openStorage().get("agent-owned");
      expect(reloaded?.config?.toolPolicy).toEqual({ preapproved, unmatched: "deny" });
    },
  );

  test("applySnapshot preserves original createdAt timestamp", async () => {
    const agentId = "agent-created-at";
    const firstTimestamp = new Date("2025-01-01T00:00:00.000Z");
    await storage.applySnapshot(createManagedAgent({ id: agentId, createdAt: firstTimestamp }));

    const initialRecord = await storage.get(agentId);
    expect(initialRecord?.createdAt).toBe(firstTimestamp.toISOString());

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        createdAt: new Date("2025-02-01T00:00:00.000Z"),
        updatedAt: new Date("2025-02-01T00:00:00.000Z"),
        lifecycle: "running",
      }),
    );

    const updatedRecord = await storage.get(agentId);
    expect(updatedRecord?.createdAt).toBe(firstTimestamp.toISOString());
    expect(updatedRecord?.lastStatus).toBe("running");
  });

  test("applySnapshot preserves archivedAt (soft-delete) status", async () => {
    const agentId = "agent-archived";
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "idle",
      }),
    );

    const archivedAt = "2025-01-03T00:00:00.000Z";
    const recordBeforeArchive = await storage.get(agentId);
    expect(recordBeforeArchive).not.toBeNull();
    await storage.upsert({ ...recordBeforeArchive!, archivedAt });

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-04T00:00:00.000Z"),
      }),
    );

    const recordAfterSnapshot = await storage.get(agentId);
    expect(recordAfterSnapshot?.archivedAt).toBe(archivedAt);
  });

  test("keeps archive intent guards through stale writes until an explicit terminal clear", async () => {
    const agentId = "agent-archive-intent";
    const intent = {
      version: 1,
      operation: "archive",
      requestedAt: "2025-01-03T00:00:00.000Z",
    };
    await storage.applySnapshot(createManagedAgent({ id: agentId, lifecycle: "idle" }));
    const initial = await storage.get(agentId);
    expect(initial).not.toBeNull();

    await storage.upsert(
      { ...initial!, paseoArchiveStopIntent: intent },
      { createArchiveStopIntent: true },
    );

    // Both an ordinary stale upsert and a new live snapshot lack the private
    // guard. Neither may make future load/admission look safe.
    await storage.upsert({ ...initial!, title: "stale title" });
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-04T00:00:00.000Z"),
      }),
    );
    expect((await storage.get(agentId))?.paseoArchiveStopIntent).toEqual(intent);

    const guarded = await storage.get(agentId);
    expect(guarded).not.toBeNull();
    await storage.upsert(
      { ...guarded!, title: "terminally released" },
      { clearArchiveStopIntent: true },
    );
    expect((await storage.get(agentId))?.paseoArchiveStopIntent).toBeUndefined();
  });

  for (const { label, pending, nativeHandleA, nativeHandleB } of [
    {
      label: "a valid native-stop receipt",
      pending: {
        version: 1,
        operation: "archive",
        provider: "codex",
        sessionId: "original-session",
        nativeHandle: "original-native",
        requestedAt: "2025-01-03T00:00:00.000Z",
      },
      nativeHandleA: "original-native",
      nativeHandleB: "stale-native",
    },
    {
      label: "a malformed-present receipt and malformed truthy native handle",
      pending: {
        version: 99,
        operation: { future: "archive" },
        rawReceipt: { retain: "exactly" },
      },
      nativeHandleA: { raw: "truthy-native-A" },
      nativeHandleB: { raw: "truthy-native-B" },
    },
  ]) {
    test(`keeps ${label} bound to persistence A across stale B writes`, async () => {
      const agentId = `agent-archive-pending-${nativeHandleA === "original-native" ? "valid" : "malformed"}`;
      const persistenceA = {
        provider: "codex",
        sessionId: "original-session",
        nativeHandle: nativeHandleA,
        metadata: {
          opaqueMetadata: { retain: "A" },
          paseoArchiveStopPending: pending,
        },
        futurePersistence: { retain: "A" },
      };
      const persistenceB = {
        provider: "codex",
        sessionId: "stale-session",
        nativeHandle: nativeHandleB,
        metadata: { staleMetadata: { value: "B" } },
        futurePersistence: { replace: "B" },
      };

      await writeRecordFile(`${agentId}.json`, {
        id: agentId,
        persistence: persistenceA,
      });
      storage = openStorage();

      const guardedA = await storage.get(agentId);
      expect(guardedA?.persistence).toEqual(persistenceA);

      // An ordinary stored B write and a newer live B snapshot must both
      // retain every byte of guarded persistence A, rather than attaching A's
      // receipt to B's provider/session/native identity.
      await storage.upsert({
        ...guardedA!,
        title: "stale stored B",
        persistence: persistenceB as unknown as AgentPersistenceHandle,
      });
      expect((await storage.get(agentId))?.persistence).toEqual(persistenceA);

      await storage.applySnapshot(
        createManagedAgent({
          id: agentId,
          provider: "codex",
          persistence: persistenceB as unknown as AgentPersistenceHandle,
          lifecycle: "running",
          updatedAt: new Date("2025-01-04T00:00:00.000Z"),
        }),
      );
      const guardedAfterSnapshot = await storage.get(agentId);
      expect(guardedAfterSnapshot?.persistence).toEqual(persistenceA);

      // Only the explicitly authorized terminal release may replace A with B
      // and remove the private guard.
      await storage.upsert(
        {
          ...guardedAfterSnapshot!,
          title: "terminally released",
          persistence: persistenceB as unknown as AgentPersistenceHandle,
        },
        { clearArchiveStopPending: true },
      );
      const released = await storage.get(agentId);
      expect(released?.persistence).toMatchObject({
        provider: "codex",
        sessionId: "stale-session",
        nativeHandle: nativeHandleB,
        metadata: { staleMetadata: { value: "B" } },
      });
      expect(released?.persistence?.metadata).not.toHaveProperty("paseoArchiveStopPending");
    });
  }

  test("preserves malformed archive intent guards across snapshots", async () => {
    const agentId = "agent-malformed-archive-intent";
    const malformedIntent = { version: 99, operation: "unknown" };
    await storage.applySnapshot(createManagedAgent({ id: agentId, lifecycle: "idle" }));
    const initial = await storage.get(agentId);
    expect(initial).not.toBeNull();
    await storage.upsert(
      { ...initial!, paseoArchiveStopIntent: malformedIntent },
      { createArchiveStopIntent: true },
    );

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-04T00:00:00.000Z"),
      }),
    );

    const reloaded = new AgentStorage(storagePath, logger);
    expect((await reloaded.get(agentId))?.paseoArchiveStopIntent).toEqual(malformedIntent);
  });

  test("does not let a stale guarded write roll back a terminal archive clear", async () => {
    const agentId = "agent-terminal-intent-clear";
    const archivedAt = "2025-01-04T00:00:00.000Z";
    const intent = {
      version: 1,
      operation: "archive",
      requestedAt: "2025-01-03T00:00:00.000Z",
    };
    await storage.applySnapshot(createManagedAgent({ id: agentId, lifecycle: "idle" }));
    const initial = await storage.get(agentId);
    expect(initial).not.toBeNull();
    await storage.upsert(
      {
        ...initial!,
        updatedAt: "2025-01-03T00:00:00.000Z",
        paseoArchiveStopIntent: intent,
      },
      { createArchiveStopIntent: true },
    );
    const staleGuardedRecord = await storage.get(agentId);
    expect(staleGuardedRecord).not.toBeNull();

    const terminal = storage.upsert(
      { ...staleGuardedRecord!, archivedAt, updatedAt: archivedAt },
      { clearArchiveStopIntent: true },
    );
    const staleWrite = storage.upsert({
      ...staleGuardedRecord!,
      title: "stale guarded snapshot",
      updatedAt: "2025-01-05T00:00:00.000Z",
    });
    await Promise.all([terminal, staleWrite]);
    const current = await storage.get(agentId);
    expect(current?.archivedAt).toBe(archivedAt);
    expect(current?.paseoArchiveStopIntent).toBeUndefined();
  });

  test("rejects a stale newer-stamped intent after release but accepts a later archive intent", async () => {
    const agentId = "agent-terminal-release-intent";
    const firstIntent = {
      version: 1,
      operation: "archive",
      requestedAt: "2025-01-02T00:00:00.000Z",
    };
    await storage.applySnapshot(createManagedAgent({ id: agentId, lifecycle: "idle" }));
    const initial = await storage.get(agentId);
    expect(initial).not.toBeNull();
    await storage.upsert(
      {
        ...initial!,
        updatedAt: "2025-01-02T00:00:00.000Z",
        paseoArchiveStopIntent: firstIntent,
      },
      { createArchiveStopIntent: true },
    );
    const staleGuardedRecord = await storage.get(agentId);
    expect(staleGuardedRecord).not.toBeNull();

    await storage.upsert(
      {
        ...staleGuardedRecord!,
        updatedAt: "2025-01-03T00:00:00.000Z",
      },
      { clearArchiveStopIntent: true },
    );
    await storage.upsert({
      ...staleGuardedRecord!,
      title: "stale after release",
      updatedAt: "2025-01-04T00:00:00.000Z",
    });
    expect((await storage.get(agentId))?.paseoArchiveStopIntent).toBeUndefined();

    const released = await storage.get(agentId);
    expect(released).not.toBeNull();
    const secondIntent = {
      version: 1,
      operation: "archive",
      requestedAt: "2025-01-04T00:00:00.000Z",
    };
    await storage.upsert(
      {
        ...released!,
        updatedAt: "2025-01-05T00:00:00.000Z",
        paseoArchiveStopIntent: secondIntent,
      },
      { createArchiveStopIntent: true },
    );
    expect((await storage.get(agentId))?.paseoArchiveStopIntent).toEqual(secondIntent);
  });

  test("preserves archived state until an explicit unarchive", async () => {
    const agentId = "agent-explicit-unarchive";
    const archivedAt = "2025-01-03T00:00:00.000Z";
    await storage.applySnapshot(createManagedAgent({ id: agentId, lifecycle: "idle" }));
    const initial = await storage.get(agentId);
    expect(initial).not.toBeNull();
    await storage.upsert({ ...initial!, archivedAt, updatedAt: archivedAt });

    await storage.upsert({
      ...initial!,
      archivedAt: null,
      updatedAt: "2025-01-04T00:00:00.000Z",
    });
    expect((await storage.get(agentId))?.archivedAt).toBe(archivedAt);

    const archived = await storage.get(agentId);
    expect(archived).not.toBeNull();
    await storage.upsert(
      {
        ...archived!,
        archivedAt: null,
        updatedAt: "2025-01-05T00:00:00.000Z",
      },
      { allowUnarchive: true },
    );
    expect((await storage.get(agentId))?.archivedAt).toBeNull();
  });

  test("stores titles independently of snapshots", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-2",
        provider: "codex",
        cwd: "/tmp/second",
      }),
    );
    await storage.setTitle("agent-2", "Fix Login Bug");

    const current = await storage.get("agent-2");
    expect(current?.title).toBe("Fix Login Bug");

    const reloaded = openStorage();
    const persisted = await reloaded.get("agent-2");
    expect(persisted?.title).toBe("Fix Login Bug");
  });

  test("setTitle throws when the agent record does not exist", async () => {
    await expect(storage.setTitle("missing-agent", "Impossible")).rejects.toThrow(
      "Agent missing-agent not found",
    );
  });

  test("applySnapshot accepts explicit title overrides", async () => {
    const agentId = "agent-override";
    await storage.applySnapshot(createManagedAgent({ id: agentId }), { title: "Provided Title" });

    const record = await storage.get(agentId);
    expect(record?.title).toBe("Provided Title");
  });

  test("applySnapshot preserves custom titles while updating metadata", async () => {
    const agentId = "agent-3";
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "idle",
        currentModeId: "plan",
      }),
    );
    await storage.setTitle(agentId, "Important Bug Fix");

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        currentModeId: "build",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    const record = await storage.get(agentId);
    expect(record?.title).toBe("Important Bug Fix");
    expect(record?.lastModeId).toBe("build");
    expect(record?.lastStatus).toBe("running");
  });

  test("applySnapshot projects metadata after in-flight archival writes", async () => {
    const agentId = "agent-pending-write";
    await storage.applySnapshot(createManagedAgent({ id: agentId }));
    const initialRecord = await storage.get(agentId);
    expect(initialRecord).not.toBeNull();

    const archival = storage.upsert({
      ...initialRecord!,
      title: "Generated title",
      archivedAt: "2025-01-03T00:00:00.000Z",
    });
    const snapshot = storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    await Promise.all([archival, snapshot]);
    const record = await storage.get(agentId);
    expect(record?.title).toBe("Generated title");
    expect(record?.archivedAt).toBe("2025-01-03T00:00:00.000Z");
  });

  test("a failed write does not drop the snapshot queued behind it", async () => {
    const database = openDatabase();
    let failNextWrite = false;
    const controlled = openStorage(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (!failNextWrite) return;
          failNextWrite = false;
          throw new Error("Simulated write failure");
        },
      }),
    );
    const agentId = "agent-poisoned-queue";
    const cwd = "/tmp/b2project";
    await controlled.applySnapshot(createManagedAgent({ id: agentId, cwd }), { title: "Seed" });

    // The first title write fails. The second snapshot queues behind it and must still land.
    failNextWrite = true;
    const first = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
      { title: "First" },
    );
    const second = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-03T00:00:00.000Z"),
      }),
      { title: "Second" },
    );

    await expect(first).rejects.toThrow("Simulated write failure");
    await expect(second).resolves.toBeUndefined();
    await controlled.flush();

    await expect(controlled.get(agentId)).resolves.toMatchObject({ title: "Second" });
    const reloaded = await openStorage(database).get(agentId);
    expect(reloaded?.title).toBe("Second");
    expect(reloaded?.lastStatus).toBe("running");
  });

  test("remove completes when the pending write fails and keeps the success-path fence", async () => {
    const database = openDatabase();
    const agentId = "agent-poisoned-remove";
    const cwd = "/tmp/b2removeproject";
    let removeDuringNextWrite = false;
    let removal: Promise<void> | undefined;
    const controlled: AgentStorage = openStorage(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (!removeDuringNextWrite) return;
          removeDuringNextWrite = false;
          removal = controlled.remove(agentId);
          throw new Error("Simulated write failure");
        },
      }),
    );
    await controlled.applySnapshot(createManagedAgent({ id: agentId, cwd }), { title: "Seed" });

    // The doomed write has started before remove() fences, so the fence cannot skip it.
    removeDuringNextWrite = true;
    const failing = controlled.applySnapshot(
      createManagedAgent({ id: agentId, cwd, lifecycle: "running" }),
      { title: "Doomed" },
    );

    await expect(failing).rejects.toThrow("Simulated write failure");
    await expect(removal).resolves.toBeUndefined();
    await expect(controlled.get(agentId)).resolves.toBeNull();

    // remove() never clears the deleting fence, on success either: a later
    // write for the removed id is a no-op, while a new agent id works.
    const record: StoredAgentRecord = {
      id: agentId,
      provider: "codex",
      cwd,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      labels: {},
    };
    await expect(controlled.upsert(record)).resolves.toBeUndefined();
    await expect(controlled.get(agentId)).resolves.toBeNull();

    await controlled.upsert({ ...record, id: "agent-after-remove" });
    await expect(controlled.get("agent-after-remove")).resolves.toMatchObject({
      id: "agent-after-remove",
    });
    const stored = await openStorage(database).listAll();
    expect(stored.map((item) => item.id)).toEqual(["agent-after-remove"]);
  });

  test("list returns all agents including internal ones", async () => {
    // Create a normal agent
    await storage.applySnapshot(
      createManagedAgent({
        id: "normal-agent",
        cwd: "/tmp/project",
      }),
    );

    // Create an internal agent
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    // Registry should return all agents - filtering is done at the manager level
    const records = await storage.listAll();
    expect(records).toHaveLength(2);
  });

  test("get returns internal agents by ID", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    const record = await storage.get("internal-agent");
    expect(record).not.toBeNull();
    expect(record?.internal).toBe(true);
  });

  test("queries agents by provider session and native handle", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "matching-session",
        provider: "codex",
        persistence: {
          provider: "codex",
          sessionId: "session-1",
          nativeHandle: "thread-1",
        },
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "other-session",
        provider: "codex",
        persistence: { provider: "codex", sessionId: "session-2" },
      }),
    );

    await expect(storage.listByProviderSession("codex", "session-1")).resolves.toMatchObject([
      { id: "matching-session" },
    ]);
    await expect(storage.listByProviderSession("codex", "thread-1")).resolves.toMatchObject([
      { id: "matching-session" },
    ]);
  });

  test("queries agents by workspace", async () => {
    await storage.applySnapshot(
      createManagedAgent({ id: "workspace-agent", workspaceId: "workspace-1" }),
    );
    await storage.applySnapshot(
      createManagedAgent({ id: "other-workspace-agent", workspaceId: "workspace-2" }),
    );

    await expect(storage.listByWorkspace("workspace-1")).resolves.toMatchObject([
      { id: "workspace-agent" },
    ]);
  });

  test("hasChildren follows reparenting, clears, removal, and reload including archived children", async () => {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const record = (id: string, parentAgentId?: string) => ({
      id,
      provider: "codex" as const,
      cwd: "/tmp/project",
      createdAt: timestamp,
      updatedAt: timestamp,
      labels: parentAgentId ? { [PARENT_AGENT_ID_LABEL]: parentAgentId } : {},
    });

    await storage.upsert(record("parent-a"));
    await storage.upsert(record("parent-b"));
    await storage.upsert(record("child", "parent-a"));

    await expect(storage.hasChildren("parent-a")).resolves.toBe(true);
    await expect(storage.hasChildren("parent-b")).resolves.toBe(false);

    // Rewriting an unchanged parent label leaves the same single index entry.
    await storage.upsert(record("child", "parent-a"));

    await storage.upsert(record("child", "parent-b"));
    await expect(storage.hasChildren("parent-a")).resolves.toBe(false);
    await expect(storage.hasChildren("parent-b")).resolves.toBe(true);

    await storage.upsert(record("child"));
    await expect(storage.hasChildren("parent-b")).resolves.toBe(false);

    await storage.upsert(record("child", "parent-a"));
    await storage.remove("child");
    await expect(storage.hasChildren("parent-a")).resolves.toBe(false);

    await storage.upsert(record("reloaded-child", "parent-b"));
    const restarted = new AgentStorage(storagePath, createTestLogger());
    await expect(restarted.hasChildren("parent-b")).resolves.toBe(true);
    await expect(restarted.hasChildren("parent-a")).resolves.toBe(false);
  });

  test("internal flag is persisted and reloaded", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    // Reload the registry from disk
    const reloaded = openStorage();
    const record = await reloaded.get("internal-agent");
    expect(record?.internal).toBe(true);

    // Registry returns all agents - filtering happens at manager level
    const records = await reloaded.listAll();
    expect(records).toHaveLength(1);
    expect(records[0]?.internal).toBe(true);
  });

  test.each([
    { name: "guarded copy sorts first", guardedDir: "a-guarded", staleDir: "z-stale" },
    { name: "guarded copy sorts last", guardedDir: "z-guarded", staleDir: "a-stale" },
  ])(
    "reloads the $name as the fail-closed duplicate canonical record",
    async ({ guardedDir, staleDir }) => {
      const agentId = "agent-duplicate-pending";
      const base = storedRecord(agentId);

      const pending = {
        version: 1,
        operation: "archive",
        provider: "codex",
        // Deliberately differs from the guarded copy's current handle. Loading
        // must retain this proof verbatim rather than rewriting it to look like
        // a valid retry authority for either duplicate.
        sessionId: "previous-native-session",
        nativeHandle: "previous-native-handle",
        requestedAt: "2025-01-03T00:00:00.000Z",
      };
      const guarded = {
        ...base,
        cwd: "/tmp/guarded-copy",
        updatedAt: "2025-01-03T00:00:00.000Z",
        persistence: {
          provider: "codex",
          sessionId: "guarded-current-session",
          nativeHandle: "guarded-current-handle",
          metadata: { paseoArchiveStopPending: pending },
        },
      };
      const stale = {
        ...base,
        cwd: "/tmp/stale-copy",
        // A newer ordinary duplicate must not erase a durable uncertainty.
        updatedAt: "2025-01-04T00:00:00.000Z",
        persistence: {
          provider: "codex",
          sessionId: "stale-session",
          nativeHandle: "stale-handle",
          metadata: {},
        },
      };
      const guardedPath = path.join(storagePath, guardedDir, `${agentId}.json`);
      const stalePath = path.join(storagePath, staleDir, `${agentId}.json`);
      await Promise.all([
        fs.mkdir(path.dirname(guardedPath), { recursive: true }),
        fs.mkdir(path.dirname(stalePath), { recursive: true }),
      ]);
      await Promise.all([
        fs.writeFile(guardedPath, JSON.stringify(guarded), "utf8"),
        fs.writeFile(stalePath, JSON.stringify(stale), "utf8"),
      ]);

      const reloaded = new AgentStorage(storagePath, createTestLogger());
      const canonical = await reloaded.get(agentId);

      expect(canonical).toMatchObject({
        cwd: "/tmp/guarded-copy",
        persistence: {
          sessionId: "guarded-current-session",
          nativeHandle: "guarded-current-handle",
        },
      });
      // The mismatched raw marker remains mismatched, so manager retry identity
      // checks fail closed instead of treating the stale handle as settled.
      expect(canonical?.persistence?.metadata?.paseoArchiveStopPending).toEqual(pending);
      await reloaded.upsert({ ...canonical!, title: "ordinary follow-up write" });
      expect((await reloaded.get(agentId))?.persistence?.metadata?.paseoArchiveStopPending).toEqual(
        pending,
      );
    },
  );

  test("serialized startup-resume consumption preserves valid and malformed archive guards", async () => {
    const cases = [
      {
        id: "resume-intent-valid",
        kind: "intent" as const,
        marker: {
          version: 1,
          operation: "archive",
          requestedAt: "2026-11-18T00:00:00.000Z",
        },
      },
      {
        id: "resume-intent-malformed",
        kind: "intent" as const,
        marker: { version: 99, operation: "unknown", preserved: true },
      },
      {
        id: "resume-native-valid",
        kind: "native" as const,
        marker: {
          version: 1,
          operation: "archive",
          provider: "codex",
          sessionId: "native-session-valid",
          nativeHandle: "native-handle-valid",
          requestedAt: "2026-11-18T00:00:00.000Z",
        },
      },
      {
        id: "resume-native-malformed",
        kind: "native" as const,
        marker: { version: 99, operation: "unknown", preserved: "raw-native-marker" },
      },
    ];

    for (const guard of cases) {
      await storage.applySnapshot(
        createManagedAgent({ id: guard.id, lifecycle: "running", cwd: "/tmp/resume-guard" }),
      );
      const base = await storage.get(guard.id);
      if (!base) throw new Error("expected stored resume candidate");

      if (guard.kind === "intent") {
        await storage.upsert(
          { ...base, resumeOnStartup: true, paseoArchiveStopIntent: guard.marker },
          { createArchiveStopIntent: true },
        );
      } else {
        await storage.upsert(
          {
            ...base,
            resumeOnStartup: true,
            persistence: {
              provider: "codex",
              sessionId: `session-${guard.id}`,
              nativeHandle: `handle-${guard.id}`,
              metadata: { paseoArchiveStopPending: guard.marker },
            },
          },
          { createArchiveStopPending: true },
        );
      }

      await expect(storage.consumeResumeOnStartupIfUnguarded(guard.id)).resolves.toBeNull();
      const after = await storage.get(guard.id);
      expect(after?.resumeOnStartup).toBe(true);
      if (guard.kind === "intent") {
        expect(after?.paseoArchiveStopIntent).toEqual(guard.marker);
      } else {
        expect(after?.persistence?.metadata?.paseoArchiveStopPending).toEqual(guard.marker);
      }
    }
  });

  test("round-trips lastCapabilities, lastAvailableModes, and lastCommands and parses legacy records", async () => {
    const legacyDir = path.join(storagePath, "tmp-legacy");
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyDir, "legacy-agent.json"),
      JSON.stringify({
        id: "legacy-agent",
        provider: "claude",
        cwd: "/tmp/legacy",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        labels: {},
        metadata: {},
      }),
      "utf8",
    );

    const caps = {
      ...buildDefaultCapabilities(),
      supportsRewindConversation: true,
      supportsRewindFiles: true,
      supportsRewindBoth: true,
    };
    const modes = [{ id: "architect", label: "Architect" }];
    const commands = [
      { name: "plan", description: "Plan carefully", argumentHint: "", kind: "command" as const },
    ];

    await storage.applySnapshot(
      createManagedAgent({
        id: "session-truth-agent",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: modes,
        availableModesLoaded: true,
        commands,
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "zero-modes-unsupported-agent",
        provider: "codex",
        cwd: "/tmp/project",
        capabilities: buildDefaultCapabilities(),
        capabilitiesLoaded: true,
        availableModes: [],
        availableModesLoaded: true,
        commands: null,
      }),
    );

    const reloaded = openStorage();
    const legacy = await reloaded.get("legacy-agent");
    expect(legacy).not.toBeNull();
    expect(legacy?.lastCapabilities).toBeUndefined();
    expect(legacy?.lastAvailableModes).toBeUndefined();
    expect(legacy?.lastCommands).toBeUndefined();

    const truth = await reloaded.get("session-truth-agent");
    expect(truth?.lastCapabilities).toEqual(caps);
    expect(truth?.lastAvailableModes).toEqual(modes);
    expect(truth?.lastCommands).toEqual(commands);

    const zero = await reloaded.get("zero-modes-unsupported-agent");
    expect(zero?.lastAvailableModes).toEqual([]);
    expect(zero?.lastCommands).toBeNull();
  });

  test("mergeStoredAgentSnapshot preserves session truth only for the same provider and never clobbers with unloaded state", async () => {
    const caps = {
      ...buildDefaultCapabilities(),
      supportsRewindConversation: true,
      supportsRewindBoth: true,
    };
    const modes = [{ id: "custom", label: "Custom" }];
    const commands = [{ name: "review", description: "Review", argumentHint: "" }];

    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: modes,
        availableModesLoaded: true,
        commands,
      }),
    );

    // Same provider with unloaded flags preserves existing last* fields.
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: { ...buildDefaultCapabilities(), supportsRewindConversation: false },
        capabilitiesLoaded: false,
        availableModes: [],
        availableModesLoaded: false,
        commands: undefined,
      }),
    );
    const preserved = await storage.get("agent-merge-truth");
    expect(preserved?.lastCapabilities).toEqual(caps);
    expect(preserved?.lastAvailableModes).toEqual(modes);
    expect(preserved?.lastCommands).toEqual(commands);

    // Same provider with loaded [] / null overwrites existing last* fields.
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: [],
        availableModesLoaded: true,
        commands: null,
      }),
    );
    const overwritten = await storage.get("agent-merge-truth");
    expect(overwritten?.lastAvailableModes).toEqual([]);
    expect(overwritten?.lastCommands).toBeNull();

    // Restore populated values, then switch provider with unloaded flags: must NOT carry over.
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: modes,
        availableModesLoaded: true,
        commands,
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "codex",
        cwd: "/tmp/project",
        capabilities: buildDefaultCapabilities(),
        capabilitiesLoaded: false,
        availableModes: [],
        availableModesLoaded: false,
        commands: undefined,
      }),
    );
    const switched = await storage.get("agent-merge-truth");
    expect(switched?.lastCapabilities).toBeUndefined();
    expect(switched?.lastAvailableModes).toBeUndefined();
    expect(switched?.lastCommands).toBeUndefined();
  });

  test("degrades malformed or future-version session truth caches without hiding the chat record", async () => {
    const dir = path.join(storagePath, "tmp-future");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "future-agent.json"),
      JSON.stringify({
        id: "future-agent",
        provider: "claude",
        cwd: "/tmp/future",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        labels: {},
        metadata: {},
        lastCapabilities: { supportsStreaming: "yes" },
        lastAvailableModes: [{ id: "auto", label: "Auto", permissionTier: "future-tier" }],
        lastCommands: [
          { name: "future", description: "Future cmd", argumentHint: "", kind: "workflow" },
        ],
      }),
      "utf8",
    );

    const reloaded = openStorage();
    const record = await reloaded.get("future-agent");
    expect(record).not.toBeNull();
    expect(record?.id).toBe("future-agent");
    expect(record?.lastCapabilities).toBeUndefined();
    expect(record?.lastAvailableModes).toBeUndefined();
    expect(record?.lastCommands).toEqual([
      { name: "future", description: "Future cmd", argumentHint: "", kind: "command" },
    ]);
  });

  test("clearing a resume keeps the write queued before it and skips records without one", async () => {
    const createdAt = new Date().toISOString();
    const record = parseStoredAgentRecord({
      id: "resuming",
      provider: "codex",
      cwd: storagePath,
      createdAt,
      updatedAt: createdAt,
      resumeOnStartup: true,
    });
    await storage.upsert(record);

    const renamed = storage.upsert({ ...record, title: "Renamed" });
    await Promise.all([renamed, storage.clearResumeOnStartup(record.id)]);

    expect(await storage.get(record.id)).toMatchObject({
      title: "Renamed",
      resumeOnStartup: false,
    });
    const written: string[] = [];
    storage.onRecordChange((change) => written.push(change.next?.id ?? "removed"));
    await storage.clearResumeOnStartup(record.id);
    await storage.clearResumeOnStartup("missing");
    expect(written).toEqual([]);
  });

  test("imports the JSON records once, then moves the directory aside", async () => {
    await writeRecordFile("root.json", { id: "root" });
    await writeRecordFile("project/nested.json", { id: "nested" });
    // Import retains archived resume evidence; startup policy decides any later transition.
    await writeRecordFile("archived.json", {
      id: "archived",
      lastStatus: "closed",
      archivedAt: "2026-01-02T00:00:00.000Z",
      resumeOnStartup: true,
    });
    // Two records for each of two agents: the newer one wins wherever it sorts.
    const older = "2026-01-01T00:00:00.000Z";
    const newer = "2026-02-01T00:00:00.000Z";
    await writeRecordFile("a/first.json", { id: "first", updatedAt: newer, title: "new" });
    await writeRecordFile("b/first.json", { id: "first", updatedAt: older, title: "old" });
    await writeRecordFile("a/last.json", { id: "last", updatedAt: older, title: "old" });
    await writeRecordFile("b/last.json", { id: "last", updatedAt: newer, title: "new" });
    await writeRecordFile("project/.hidden.json", { id: "hidden" });
    await writeRecordFile("project/.nested.json.1.tmp", { id: "leftover" });
    await fs.mkdir(`${storagePath}.migrated`);

    const imported = await storage.listAll();

    expect(imported.map((r) => r.id).sort()).toEqual([
      "archived",
      "first",
      "last",
      "nested",
      "root",
    ]);
    expect((await openStorage().get("archived"))?.resumeOnStartup).toBe(true);
    expect((await storage.get("first"))?.title).toBe("new");
    expect((await storage.get("last"))?.title).toBe("new");
    expect(existsSync(storagePath)).toBe(false);
    expect(readdirSync(`${storagePath}.migrated`)).toEqual([]);
    expect(existsSync(path.join(`${storagePath}.migrated-2`, "project", "nested.json"))).toBe(true);
  });

  test("resumes an import that stopped between batches", async () => {
    await Promise.all(
      Array.from({ length: 2001 }, (_, index) =>
        writeRecordFile(`agent-${index}.json`, { id: `agent-${index}` }),
      ),
    );
    const database = openDatabase();
    const storedRows = () =>
      database.read((sql) => sql.get<{ count: number }>("SELECT count(*) AS count FROM agents"))!
        .count;
    const interrupted = openStorage(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (storedRows() > 0) throw new Error("Simulated crash");
        },
      }),
    );
    await expect(interrupted.initialize()).rejects.toThrow("Simulated crash");
    expect(storedRows()).toBeGreaterThan(0);
    expect(storedRows()).toBeLessThan(2001);
    expect(existsSync(storagePath)).toBe(true);

    const restarted = openStorage(database);

    expect(await restarted.countAll()).toBe(2001);
    expect(existsSync(`${storagePath}.migrated`)).toBe(true);
  });

  test("reselects complete legacy identities after an interrupted intake", async () => {
    await writeRecordFile("agent.json", { id: "agent", title: "imported" });
    const database = openDatabase();
    const crashed = openStorage(
      interceptDatabase(database, {
        afterWrite: () => {
          throw new Error("Simulated crash");
        },
      }),
    );
    await expect(crashed.initialize()).rejects.toThrow("Simulated crash");
    await writeRecordFile("agent.json", {
      id: "agent",
      title: "stale",
      updatedAt: "2027-01-01T00:00:00.000Z",
    });

    const restarted = openStorage(database);

    expect((await restarted.get("agent"))?.title).toBe("stale");
    expect(existsSync(storagePath)).toBe(false);
  });

  test("a new home refuses legacy records that reappear after migration", async () => {
    await storage.initialize();
    expect(existsSync(storagePath)).toBe(false);
    await writeRecordFile("late.json", { id: "late" });

    await expect(openStorage().listAll()).rejects.toThrow("Legacy agents reappeared");
  });

  test("an unchanged record is not written, and later edits to a caller's object are", async () => {
    const database = openDatabase();
    const rowsChanged = () =>
      database.read((sql) => sql.get<{ total: number }>("SELECT total_changes() AS total")!.total);
    const counted = openStorage(database);
    await counted.initialize();
    const record = { ...storedRecord("a"), title: "First" };
    await counted.upsert(record);
    const changes: string[] = [];
    counted.onRecordChange(({ next }) => changes.push(next!.title!));
    const before = rowsChanged();

    await counted.upsert({ ...record });
    await counted.setTitle("a", "First");
    expect(rowsChanged()).toBe(before);

    record.title = "Second";
    expect((await counted.get("a"))?.title).toBe("First");
    await counted.upsert(record);
    expect(changes).toEqual(["Second"]);
  });

  test("clearing an owed resume keeps a rename queued beside it", async () => {
    await storage.upsert({ ...storedRecord("a"), resumeOnStartup: true });
    await storage.upsert(storedRecord("b"));
    const changed: string[] = [];
    storage.onRecordChange(({ next }) => changed.push(next!.id));

    await Promise.all([storage.setTitle("a", "Renamed"), storage.clearResumeOnStartup("a")]);
    await storage.clearResumeOnStartup("a");
    await storage.clearResumeOnStartup("b");
    await storage.clearResumeOnStartup("missing");

    await expect(openStorage().get("a")).resolves.toMatchObject({
      title: "Renamed",
      resumeOnStartup: false,
    });
    expect(changed).toEqual(["a", "a"]);
  });

  test("returns the same record before and after a restart", async () => {
    const { lastStatus: _lastStatus, labels: _labels, ...sparse } = storedRecord("a");
    const unknownField = { config: { title: "Kept", unknown: true } };

    await storage.upsert({ ...sparse, ...unknownField } as unknown as StoredAgentRecord);

    expect(await storage.get("a")).toStrictEqual(await openStorage().get("a"));
  });

  test("keeps NUL bytes and lone surrogates through a restart", async () => {
    const text = "a\u0000b\ud800";
    const record = { ...storedRecord("a"), title: text, metadata: { note: text } };
    await storage.upsert(record);

    await expect(openStorage().get("a")).resolves.toMatchObject(record);
  });

  test("looks agents up by id prefix, title and any number of workspaces", async () => {
    await storage.upsert({ ...storedRecord("abc-1"), title: "Fix", workspaceId: "one" });
    await storage.upsert({
      ...storedRecord("abc-2"),
      workspaceId: "two",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    await storage.upsert({ ...storedRecord("abc-3"), title: "Fix", internal: true });
    const many = [...Array.from({ length: 17_000 }, (_, index) => `w-${index}`), "one", "two"];

    expect(await storage.listIdsByPrefix("abc")).toEqual(["abc-1", "abc-2"]);
    expect(await storage.listIdsByPrefix("ABC")).toEqual([]);
    expect(await storage.listIdsByPrefix("ABC", { ignoreCase: true })).toEqual(["abc-1", "abc-2"]);
    expect(await storage.listIdsByTitle("Fix")).toEqual(["abc-1"]);
    expect(await storage.listByWorkspaces(many, { includeArchived: true })).toHaveLength(2);
    expect((await storage.listWithoutWorkspaceId()).map((r) => r.id)).toEqual(["abc-3"]);
  });

  test("tells the import picker what agents hold without reading their records", async () => {
    const database = openDatabase();
    const queries: RecordedQuery[] = [];
    const observed = openStorage(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    const archivedAt = "2026-01-02T00:00:00.000Z";
    function agent(id: string, sessionId: string): StoredAgentRecord {
      return { ...storedRecord(id), persistence: { provider: "codex", sessionId } };
    }
    await observed.upsert({
      ...agent("active", "current"),
      persistence: { provider: "codex", sessionId: "current", nativeHandle: "native" },
      previousSessions: [
        { provider: "claude", sessionId: "before", nativeHandle: "both" },
        { provider: "claude", sessionId: "both" },
      ],
    });
    await observed.upsert({ ...agent("background", "plugin"), background: true, archivedAt });
    await observed.upsert({ ...agent("internal", "helper"), internal: true, archivedAt });
    await observed.upsert({ ...agent("restorable", "old"), archivedAt });
    await observed.upsert({
      ...agent("blank-native", "blank"),
      persistence: { provider: "codex", sessionId: "blank", nativeHandle: "" },
    });

    queries.length = 0;
    const holdings = await observed.readImportHoldings(["active", "background", "restorable"]);

    expect(holdings.restorableAgentIds).toEqual(new Set(["restorable"]));
    expect(
      holdings.sessions.map((held) => `${held.provider}:${held.handle}:${held.isSessionId}`).sort(),
    ).toEqual([
      "claude:before:true",
      "claude:both:true",
      "codex:blank:true",
      "codex:current:true",
      "codex:helper:true",
      "codex:native:false",
      "codex:plugin:true",
    ]);
    expect(queries.map((query) => query.sql).join()).not.toContain("record_json");
    // Archived agents the picker offers again are not in the index, so they cost nothing.
    expect(queries.flatMap((query) => queryPlan(database, query))).toContainEqual(
      expect.stringContaining("COVERING INDEX idx_agents_holding_sessions"),
    );
  });

  test("no lookup scans the whole table", async () => {
    const database = openDatabase();
    const queries: RecordedQuery[] = [];
    const observed = openStorage(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    const lookups: Record<string, () => Promise<unknown>> = {
      initialize: () => observed.initialize(),
      get: () => observed.get("a"),
      listByWorkspaces: () => observed.listByWorkspaces(["w"], { includeArchived: true }),
      listHeadsByWorkspaces: () => observed.listHeadsByWorkspaces(["w"]),
      listWithoutWorkspaceId: () => observed.listWithoutWorkspaceId(),
      listArchivedMidTurn: () => observed.listArchivedMidTurn(),
      lastUserMessageAtByWorkspace: () => observed.lastUserMessageAtByWorkspace(["w"]),
      listByProviderSession: () => observed.listByProviderSession("codex", "s"),
      readImportHoldings: () => observed.readImportHoldings(["a"]),
      findByDaemonExecution: () =>
        observed.findByDaemonExecution({ kind: "daemon", daemonId: "d", executionId: "e" }),
      listIdsByTitle: () => observed.listIdsByTitle("t"),
      listIdsByPrefix: () => observed.listIdsByPrefix("p", { ignoreCase: true }),
      listOrdered: () =>
        observed.listOrdered({
          key: "updated_at",
          direction: "desc",
          archived: "include",
          limit: 201,
        }),
    };

    const scans: Record<string, string[]> = {};
    for (const [name, lookup] of Object.entries(lookups)) {
      queries.length = 0;
      await lookup();
      expect(queries, name).not.toEqual([]);
      scans[name] = queries.flatMap((query) => tableScans(queryPlan(database, query)));
    }

    expect(scans).toEqual(Object.fromEntries(Object.keys(lookups).map((name) => [name, []])));

    // The latest prompts come from the index alone, also while some agents are excluded.
    queries.length = 0;
    await observed.lastUserMessageAtByWorkspace(["w"], { excludeAgentIds: ["a"] });
    expect(queries.flatMap((query) => queryPlan(database, query))).toContainEqual(
      expect.stringContaining("COVERING INDEX idx_agents_workspace_prompt"),
    );
  });

  test("reads a page of history off its index, before and after a cursor", async () => {
    const database = openDatabase();
    const queries: RecordedQuery[] = [];
    const observed = openStorage(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    for (const [day, id] of ["a", "b", "c"].entries()) {
      const at = `2026-03-0${day + 1}T00:00:00.000Z`;
      const record = storedRecord(id);
      await observed.upsert({ ...record, workspaceId: "w", updatedAt: at, lastActivityAt: at });
    }
    async function page(from?: AgentOrderPosition) {
      queries.length = 0;
      const batch = await observed.listOrdered({
        key: "updated_at",
        direction: "desc",
        archived: "include",
        from,
        limit: 1,
      });
      return {
        ids: batch.rows.map((row) => row.id),
        next: batch.next,
        plans: queries.map((query) => queryPlan(database, query).join("; ")),
        sql: queries.map((query) => query.sql).join(),
      };
    }

    const first = await page();
    expect(first.ids).toEqual(["c"]);
    if (!first.next) throw new Error("expected a second page");
    const second = await page(first.next);
    expect(second.ids).toEqual(["b"]);

    for (const { plans, sql } of [first, second]) {
      expect(plans).not.toEqual([]);
      for (const plan of plans) {
        expect(plan).toContain("USING INDEX idx_agents_history");
        expect(plan).not.toContain("TEMP B-TREE");
      }
      expect(sql).not.toContain("record_json");
    }
  });

  test("upgrades a database an older daemon made and leaves it readable by one", async () => {
    const file = path.join(tmpDir, "paseo.db");
    const older = { name: "agents", migrations: agentStorageSchema.migrations.slice(0, 1) };
    async function idsIn(schema: typeof agentStorageSchema, write?: string) {
      const database = openDaemonDatabase({ path: file, modules: [schema], logger });
      const opening = new AgentStorage(storagePath, logger, { database });
      if (write) await opening.upsert({ ...storedRecord(write), workspaceId: "w" });
      const batch = await opening.listOrdered({
        key: "updated_at",
        direction: "desc",
        archived: "include",
        limit: 10,
      });
      database.close();
      return batch.rows.map((row) => row.id).toSorted();
    }

    expect(await idsIn(older, "before")).toEqual(["before"]);
    expect(await idsIn(agentStorageSchema, "after")).toEqual(["after", "before"]);
    expect(await idsIn(older, "older-again")).toEqual(["after", "before", "older-again"]);
  });

  test("peekSync returns undefined before initialize or after database close, and reads active and archived records synchronously", async () => {
    const database = openDatabase();
    const peekStorage = openStorage(database);

    expect(peekStorage.peekSync("active-1")).toBeUndefined();

    await peekStorage.initialize();
    await peekStorage.upsert({ ...storedRecord("active-1"), workspaceId: "ws-1" });
    await peekStorage.upsert({
      ...storedRecord("archived-1"),
      workspaceId: "ws-1",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });

    expect(peekStorage.peekSync("active-1")?.workspaceId).toBe("ws-1");
    expect(peekStorage.peekSync("archived-1")?.archivedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(peekStorage.peekSync("missing-1")).toBeNull();

    database.close();
    expect(peekStorage.peekSync("archived-1")).toBeUndefined();
  });

  test("preserves unknown fields alongside archivedQueueIds and private guards without resurrecting cleared queue IDs", async () => {
    const agentId = "agent-reconciled-storage-fields";
    const stopIntent = {
      version: 1,
      operation: "archive",
      requestedAt: "2026-12-17T00:00:00.000Z",
    };
    const stopPending = {
      version: 1,
      operation: "archive",
      provider: "claude",
      sessionId: "sess-current",
      requestedAt: "2026-12-17T00:00:00.000Z",
    };
    const previousSessions: AgentPersistenceHandle[] = [
      {
        provider: "claude",
        sessionId: "sess-prev",
        metadata: {
          claudePromptSnapshot: { sessionId: "sess-prev", detached: true },
          [OPENCODE_V2_SERVICE_IDENTITY_METADATA_KEY]: { baseUrl: "http://127.0.0.1:4100" },
        },
      },
    ];
    const initialRecord = {
      id: agentId,
      provider: "claude",
      cwd: "/tmp/reconciled-storage",
      workspaceId: "ws-reconciled",
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
      labels: {},
      metadata: {},
      lastStatus: "closed" as const,
      archivedAt: "2026-12-17T00:01:00.000Z",
      archivedQueueIds: ["m-1", "m-2"],
      [ARCHIVE_STOP_INTENT_RECORD_KEY]: stopIntent,
      persistence: {
        provider: "claude",
        sessionId: "sess-current",
        metadata: {
          claudePromptSnapshot: { sessionId: "sess-current", detached: true },
          [ARCHIVE_STOP_PENDING_METADATA_KEY]: stopPending,
          [OPENCODE_V2_SERVICE_IDENTITY_METADATA_KEY]: { baseUrl: "http://127.0.0.1:4101" },
        },
      },
      previousSessions,
      futureDaemonField: { version: 99, keep: true },
    } as StoredAgentRecord & { futureDaemonField: { version: number; keep: boolean } };

    await storage.upsert(initialRecord, {
      createArchiveStopIntent: true,
      createArchiveStopPending: true,
    });

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const loaded = (await reloaded.get(agentId)) as
      | (StoredAgentRecord & { futureDaemonField?: { version: number; keep: boolean } })
      | null;
    expect(loaded?.archivedQueueIds).toEqual(["m-1", "m-2"]);
    expect(loaded?.[ARCHIVE_STOP_INTENT_RECORD_KEY]).toEqual(stopIntent);
    expect(loaded?.persistence?.metadata?.[ARCHIVE_STOP_PENDING_METADATA_KEY]).toEqual(stopPending);
    expect(loaded?.persistence?.metadata?.claudePromptSnapshot).toEqual({
      sessionId: "sess-current",
      detached: true,
    });
    expect(loaded?.previousSessions).toEqual(previousSessions);
    expect(loaded?.futureDaemonField).toEqual({ version: 99, keep: true });

    // A concurrent stale upsert without archivedQueueIds must not erase pending IDs or unknown fields.
    const { archivedQueueIds: _omitted, ...staleSnapshot } = loaded!;
    await reloaded.upsert({
      ...staleSnapshot,
      title: "Stale Write",
      updatedAt: "2026-12-17T00:02:00.000Z",
    });
    const afterStaleUpsert = (await reloaded.get(agentId)) as
      | (StoredAgentRecord & { futureDaemonField?: { version: number; keep: boolean } })
      | null;
    expect(afterStaleUpsert?.archivedQueueIds).toEqual(["m-1", "m-2"]);
    expect(afterStaleUpsert?.previousSessions).toEqual(previousSessions);
    expect(afterStaleUpsert?.futureDaemonField).toEqual({ version: 99, keep: true });

    // Removing IDs via setArchivedQueueIds removes them cleanly without resurrecting them as opaque fields.
    await reloaded.setArchivedQueueIds(agentId, ["m-1"], { mode: "remove" });
    expect((await reloaded.get(agentId))?.archivedQueueIds).toEqual(["m-2"]);

    await reloaded.setArchivedQueueIds(agentId, undefined);
    const afterClear = (await reloaded.get(agentId)) as
      | (StoredAgentRecord & { futureDaemonField?: { version: number; keep: boolean } })
      | null;
    expect(afterClear?.archivedQueueIds).toBeUndefined();
    expect(afterClear?.futureDaemonField).toEqual({ version: 99, keep: true });

    // A later upsert must not resurrect cleared archivedQueueIds while continuing to preserve unknown fields.
    await reloaded.upsert({
      ...afterClear!,
      title: "Post Clear Write",
      updatedAt: "2026-12-17T00:03:00.000Z",
    });
    const finalReload = new AgentStorage(storagePath, createTestLogger());
    const finalRecord = (await finalReload.get(agentId)) as
      | (StoredAgentRecord & { futureDaemonField?: { version: number; keep: boolean } })
      | null;
    expect(finalRecord?.archivedQueueIds).toBeUndefined();
    expect(finalRecord?.futureDaemonField).toEqual({ version: 99, keep: true });
    expect(finalRecord?.previousSessions).toEqual(previousSessions);
  });

  test("remove cleans parent index and notifies onRecordChange listeners with updated cache", async () => {
    const parentId = "parent-remove-index";
    const childId = "child-remove-index";
    const base = {
      provider: "codex",
      cwd: tmpDir,
      workspaceId: "ws-remove-index",
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
      metadata: {},
      lastStatus: "closed" as const,
    };
    await storage.upsert({ ...base, id: parentId, labels: {} });
    await storage.upsert({
      ...base,
      id: childId,
      labels: { [PARENT_AGENT_ID_LABEL]: parentId },
    });
    expect(await storage.hasChildren(parentId)).toBe(true);

    const observed: Array<{
      previousId: string | null;
      nextId: string | null;
      parentStillHasChildren: Promise<boolean>;
    }> = [];
    storage.onRecordChange(({ previous, next }) => {
      observed.push({
        previousId: previous?.id ?? null,
        nextId: next?.id ?? null,
        parentStillHasChildren: storage.hasChildren(parentId),
      });
    });

    await storage.remove(childId);

    expect(await storage.hasChildren(parentId)).toBe(false);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.previousId).toBe(childId);
    expect(observed[0]!.nextId).toBeNull();
    expect(await observed[0]!.parentStillHasChildren).toBe(false);
  });
});
