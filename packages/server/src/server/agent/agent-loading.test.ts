import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentArchiveStopError, AgentManager } from "./agent-manager.js";
import { AgentNotFoundError, ensureAgentLoaded, loadAgentHistory } from "./agent-loading.js";
import { startAgentRun } from "./agent-prompt.js";
import { AgentStorage } from "./agent-storage.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { createStoredAgentTimeline } from "./timeline/index.js";
import { openTestTimelineDatabase } from "./timeline/testing.js";
import { FakeRewindSession, REWIND_TEST_CAPABILITIES } from "./rewind/test-rewind-session.js";

test("loads archived records for history and active records with the interactive default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-purpose-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClient("pi");

  const resumeOptions: Array<AgentResumeSessionOptions | undefined> = [];
  const launchContexts: AgentLaunchContext[] = [];
  const resolvedWorkspaceIds: string[] = [];
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => {
      launchContexts.push(launchContext ?? {});
      return await baseClient.createSession(config, launchContext);
    },
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> => {
      resumeOptions.push(options);
      launchContexts.push(launchContext ?? {});
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const manager = new AgentManager({
    clients: { pi: client },
    registry: storage,
    resolveWorkspaceProjectResourceApproval: async (workspaceId) => {
      resolvedWorkspaceIds.push(workspaceId);
      return workspaceId === "workspace-active";
    },
    logger,
  });

  const archivedId = "00000000-0000-4000-8000-000000000301";
  const activeId = "00000000-0000-4000-8000-000000000302";

  try {
    const archived = await manager.createAgent({ provider: "pi", cwd: root }, archivedId, {
      workspaceId: "workspace-archived",
    });
    await manager.archiveAgent(archived.id);

    const active = await manager.createAgent({ provider: "pi", cwd: root }, activeId, {
      workspaceId: "workspace-active",
    });
    await manager.closeAgent(active.id);

    await ensureAgentLoaded(archived.id, { agentManager: manager, agentStorage: storage, logger });
    await ensureAgentLoaded(active.id, { agentManager: manager, agentStorage: storage, logger });

    expect(resumeOptions).toEqual([{ purpose: "history" }, { purpose: "interactive" }]);
    expect(resolvedWorkspaceIds).toEqual(["workspace-active"]);
    expect(launchContexts[2]?.approveProjectResources).toBeUndefined();
    expect(launchContexts[3]?.approveProjectResources).toBe(true);
  } finally {
    await Promise.all([
      manager.closeAgent(archivedId).catch(() => undefined),
      manager.closeAgent(activeId).catch(() => undefined),
    ]);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["live", "stored"] as const)(
  "%s archive preserves SQLite root, retired, child and provider-switch history across reopen without waking the provider",
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), `agent-loading-archive-history-${mode}-`));
    const storagePath = path.join(root, "agents");
    const databasePath = path.join(root, "paseo.db");
    const logger = createTestLogger();
    const database = openTestTimelineDatabase(databasePath);
    const timeline = createStoredAgentTimeline(database);
    const session = new FakeRewindSession();
    session.holdTurns = false;
    session.history = [];
    session.subagentPrompts.add("A");
    let createCalls = 0;
    let resumeCalls = 0;
    const client: AgentClient = {
      provider: session.provider,
      capabilities: REWIND_TEST_CAPABILITIES,
      createSession: async () => {
        createCalls += 1;
        return session;
      },
      resumeSession: async () => {
        resumeCalls += 1;
        return session;
      },
      fetchCatalog: async () => ({ models: [], modes: [] }),
      isAvailable: async () => true,
    };
    const storage = new AgentStorage(storagePath, logger);
    const manager = new AgentManager({
      clients: { claude: client },
      registry: storage,
      timeline,
      logger,
    });
    let agentId: string | null = null;
    let databaseClosed = false;
    let reopenedDatabase: ReturnType<typeof openTestTimelineDatabase> | null = null;
    const prompt = async (text: string): Promise<void> => {
      if (!agentId) throw new Error("agent not created");
      for await (const _event of manager.streamAgent(agentId, text, {
        clientMessageId: text,
      })) {
        // Drain the turn.
      }
      await manager.flush();
    };
    try {
      const agent = await manager.createAgent({ provider: "claude", cwd: root }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      await prompt("A");
      await prompt("B");
      await manager.rewind(agentId, "B", "conversation");
      await prompt("C");

      const context = { includedItems: 2, truncated: false, charCount: 40, budgetChars: 1000 };
      const intent = await timeline.beginProviderSwitch(
        { agentId: agentId },
        {
          messageId: "switch-1",
          fromProvider: "claude",
          fromPersistence: { provider: "claude", sessionId: session.persistedSessionId },
          fromModel: "claude-model",
          toProvider: "codex",
          toConfig: { model: "gpt-5.4" },
          targetPersistence: null,
          context,
        },
      );
      expect(
        await timeline.commitProviderSwitch({ agentId: agentId }, intent.id, {
          markerEntry: {
            provider: "codex",
            item: {
              type: "provider_switch",
              fromProvider: "claude",
              toProvider: "codex",
              fromModel: "claude-model",
              toModel: "gpt-5.4",
              fromSessionId: session.persistedSessionId,
              toSessionId: null,
              context,
            },
          },
          targetPersistence: null,
        }),
      ).toMatchObject({ kind: "committed" });
      await timeline.completeProviderSwitch({ agentId: agentId }, intent.id);

      const before = await manager.fetchTimeline(agentId, { limit: 0 });
      const beforeChild = await manager.fetchProviderSubagentTimeline(agentId, "child-of-A", {
        limit: 0,
      });
      expect(before.rows.some((row) => row.item.type === "provider_switch")).toBe(true);
      expect(beforeChild.rows.map((row) => row.item)).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "working on A" }),
      );
      const callsBeforeArchive = { createCalls, resumeCalls };

      if (mode === "stored") await manager.closeAgent(agentId);
      await manager.archiveAgent(agentId);
      await manager.flush();
      await storage.flush();
      expect(manager.getAgent(agentId)).toBeNull();

      // Reopen the actual SQLite file, as a daemon restart does, rather than
      // constructing another manager over the same open connection.
      database.close();
      databaseClosed = true;
      const reopenedTimelineDatabase = openTestTimelineDatabase(databasePath);
      reopenedDatabase = reopenedTimelineDatabase;
      const reopenedStorage = new AgentStorage(storagePath, logger);
      const reopened = new AgentManager({
        clients: { claude: client },
        registry: reopenedStorage,
        timeline: createStoredAgentTimeline(reopenedTimelineDatabase),
        logger,
      });
      const loaded = await loadAgentHistory(agentId, {
        agentManager: reopened,
        agentStorage: reopenedStorage,
        logger,
      });
      expect(loaded).toMatchObject({ kind: "stored" });
      expect(await reopened.fetchTimeline(agentId, { limit: 0 })).toEqual(before);
      expect(
        await reopened.fetchProviderSubagentTimeline(agentId, "child-of-A", { limit: 0 }),
      ).toEqual(beforeChild);
      expect({ createCalls, resumeCalls }).toEqual(callsBeforeArchive);

      const retiredUserTexts = reopenedTimelineDatabase.read((sql) =>
        sql
          .all<{ row: string }>(
            "SELECT r.row FROM timeline_rows r " +
              "JOIN timeline_scopes s ON s.id = r.scope_id " +
              "WHERE s.agent_id = ? AND r.item_type = 'user_message' " +
              "AND r.retired_by IS NOT NULL",
            agentId,
          )
          .map(({ row }) => (JSON.parse(row) as { item: { text: string } }).item.text),
      );
      expect(retiredUserTexts).toContain("B");
      await reopened.flush();
      await reopenedStorage.flush();
      // The onTestFinished hook closes each database idempotently; close this
      // reopened connection before final cleanup touches anything else.
      reopenedTimelineDatabase.close();
      reopenedDatabase = null;
    } finally {
      reopenedDatabase?.close();
      reopenedDatabase = null;
      if (!databaseClosed) {
        if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
        await manager.flush().catch(() => undefined);
        database.close();
      }
      await storage.flush().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("internal retirement removes its root timeline scope", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-internal-retire-"));
  const logger = createTestLogger();
  const database = openTestTimelineDatabase();
  const timeline = createStoredAgentTimeline(database);
  const session = new FakeRewindSession();
  session.holdTurns = false;
  session.history = [];
  const client: AgentClient = {
    provider: session.provider,
    capabilities: REWIND_TEST_CAPABILITIES,
    createSession: async () => session,
    resumeSession: async () => session,
    fetchCatalog: async () => ({ models: [], modes: [] }),
    isAvailable: async () => true,
  };
  const manager = new AgentManager({ clients: { claude: client }, timeline, logger });
  let agentId: string | null = null;
  try {
    const internal = await manager.createAgent(
      { provider: "claude", cwd: root, internal: true },
      undefined,
      { workspaceId: undefined },
    );
    agentId = internal.id;
    // Internal agents keep their history in the timeline's memory backend,
    // not in the daemon database, so the durable scope count stays zero.
    expect(await timeline.describe({ agentId })).not.toBeNull();
    expect(
      database.read((sql) =>
        sql.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM timeline_scopes WHERE agent_id = ?",
          agentId,
        ),
      )?.count,
    ).toBe(0);

    await manager.archiveAgent(agentId);

    expect(manager.getAgent(agentId)).toBeNull();
    expect(await timeline.describe({ agentId })).toBeNull();
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("does not create a fresh session for an archived record without persistence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-archived-no-handle-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) throw new Error("expected Codex test client");

  let createCalls = 0;
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => {
      createCalls += 1;
      return await baseClient.createSession(config, launchContext);
    },
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => await baseClient.resumeSession(handle, overrides, launchContext),
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agentId = "00000000-0000-4000-8000-000000000303";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-archived",
    });
    await manager.closeAgent(agent.id);
    const record = await storage.get(agent.id);
    if (!record) throw new Error("expected stored agent");
    await storage.upsert({
      ...record,
      archivedAt: "2026-11-17T00:00:00.000Z",
      persistence: null,
    });

    const callsBeforeLoad = createCalls;
    await expect(
      ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger }),
    ).rejects.toThrow(`Archived agent has no persisted session for history: ${agent.id}`);
    expect(createCalls).toBe(callsBeforeLoad);
    expect(manager.getAgent(agent.id)).toBeNull();
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("does not create a fresh session for an unresolved null-persistence archive intent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-archive-intent-"));
  const logger = createTestLogger();
  const storagePath = path.join(root, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) throw new Error("expected Codex test client");

  let initialCreates = 0;
  const initialClient: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => {
      initialCreates += 1;
      return await baseClient.createSession(config, launchContext);
    },
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> =>
      await baseClient.resumeSession(handle, overrides, launchContext, options),
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const initialManager = new AgentManager({
    clients: { codex: initialClient },
    registry: storage,
    logger,
  });
  const agentId = "00000000-0000-4000-8000-000000000304";
  let restarted: AgentManager | null = null;
  let restartedStorage: AgentStorage | null = null;

  try {
    const agent = await initialManager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-archive-intent",
    });
    await initialManager.closeAgent(agent.id);
    const record = await storage.get(agent.id);
    if (!record) throw new Error("expected stored agent");
    await storage.upsert(
      {
        ...record,
        persistence: null,
        paseoArchiveStopIntent: {
          version: 1,
          operation: "archive",
          requestedAt: "2026-11-17T00:00:00.000Z",
        },
      },
      { createArchiveStopIntent: true },
    );
    await storage.flush();

    let replacementCreates = 0;
    const replacementClient: AgentClient = {
      provider: baseClient.provider,
      capabilities: baseClient.capabilities,
      createSession: async (
        config: AgentSessionConfig,
        launchContext?: AgentLaunchContext,
      ): Promise<AgentSession> => {
        replacementCreates += 1;
        return await baseClient.createSession(config, launchContext);
      },
      resumeSession: async (
        handle: AgentPersistenceHandle,
        overrides?: Partial<AgentSessionConfig>,
        launchContext?: AgentLaunchContext,
        options?: AgentResumeSessionOptions,
      ): Promise<AgentSession> =>
        await baseClient.resumeSession(handle, overrides, launchContext, options),
      fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
      isAvailable: async () => await baseClient.isAvailable(),
    };
    restartedStorage = new AgentStorage(storagePath, logger);
    restarted = new AgentManager({
      clients: { codex: replacementClient },
      registry: restartedStorage,
      logger,
    });

    await expect(
      ensureAgentLoaded(agent.id, {
        agentManager: restarted,
        agentStorage: restartedStorage,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentArchiveStopError);
    expect(replacementCreates).toBe(0);
    expect(initialCreates).toBe(1);
  } finally {
    if (restarted) await restarted.flush().catch(() => undefined);
    if (restartedStorage) await restartedStorage.flush().catch(() => undefined);
    await initialManager.closeAgent(agentId).catch(() => undefined);
    await initialManager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("resuming a stored agent keeps its unread flag and its last-activity time", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-resume-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000401";
  const lastActive = "2026-01-02T03:04:05.000Z";
  const markedUnread = "2026-01-09T03:04:05.000Z";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await storage.get(agentId);
    if (!stored) {
      throw new Error("expected a stored agent");
    }
    // The agent finished days ago, and was marked unread later without being opened, which
    // moves `updatedAt` on its own. Clients already hold that newer time, and
    // `acceptAgentDirectoryUpdate` drops anything older, so the resumed agent must not come
    // back carrying only `lastActivityAt`.
    await storage.upsert({
      ...stored,
      updatedAt: markedUnread,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });

    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    await storage.flush();

    // Loading the runtime is neither the agent working nor the user reading the chat.
    // Forging either rewrites the workspace's "last used" and drops it out of Ready to review.
    const resumed = await storage.get(agentId);
    expect(resumed?.requiresAttention).toBe(true);
    expect(resumed?.attentionReason).toBe("finished");
    expect(resumed?.updatedAt).toBe(markedUnread);
    expect(resumed?.lastActivityAt).toBe(markedUnread);
    expect(manager.getAgent(agentId)?.attention.requiresAttention).toBe(true);
    expect(manager.getAgent(agentId)?.updatedAt.toISOString()).toBe(markedUnread);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reopening an agent with no resumable session keeps a metadata write that overlaps it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-handleless-metadata-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const base = createTestAgentClients().codex!;
  // A provider whose sessions leave nothing to resume (Codex before its first prompt).
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: async (config, context) => {
      const session = await base.createSession(config, context);
      session.describePersistence = () => null;
      const runtimeInfo = session.getRuntimeInfo.bind(session);
      session.getRuntimeInfo = async () => {
        const { sessionId: _sessionId, ...rest } = await runtimeInfo();
        return rest;
      };
      return session;
    },
    resumeSession: (handle, overrides, context, options) =>
      base.resumeSession(handle, overrides, context, options),
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  let holdCreate: Promise<void> | null = null;
  let createEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    createEntered = resolve;
  });
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) => {
        if (name === "agent.create.before" && holdCreate) {
          createEntered();
          await holdCreate;
        }
        return request;
      },
    },
  });
  const agentId = "00000000-0000-4000-8000-000000000701";

  try {
    await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
      metadata: { first: 1 },
    });
    await manager.closeAgent(agentId);
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.persistence ?? null).toBeNull();

    // The reopen is held in its create hook while a plugin writes metadata to the same agent.
    let release!: () => void;
    holdCreate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reopened = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await entered;
    const saved = manager.setMetadata(agentId, { second: 2 });
    release();

    expect(await saved).toEqual({ first: 1, second: 2 });
    await reopened;
    expect(manager.getAgent(agentId)?.metadata).toEqual({ first: 1, second: 2 });
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.metadata).toEqual({ first: 1, second: 2 });
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reads stored history without starting or requiring the provider, and imports history that is not stored", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-history-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) {
    throw new Error("expected Codex test client");
  }
  let resumes = 0;
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config: AgentSessionConfig, launchContext?: AgentLaunchContext) =>
      await baseClient.createSession(config, launchContext),
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ) => {
      resumes += 1;
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const agentId = "00000000-0000-4000-8000-000000000601";
  const managers: AgentManager[] = [];
  function startDaemon(): AgentManager {
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    managers.push(manager);
    return manager;
  }

  try {
    const manager = startDaemon();
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.runAgent(agent.id, "hello");
    const transcript = await manager.getTimeline(agent.id);
    expect(transcript.map((item) => item.type)).toContain("assistant_message");
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await loadAgentHistory(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(stored).toMatchObject({ kind: "stored", record: { id: agentId } });
    expect(await manager.getTimeline(agentId)).toEqual(transcript);
    expect(manager.getAgent(agentId)).toBeNull();
    // Stored history needs no provider, so it still reads once the provider is removed.
    await expect(
      loadAgentHistory(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        validProviders: [],
      }),
    ).resolves.toMatchObject({ kind: "stored", record: { id: agentId } });
    expect(resumes).toBe(0);

    // A restarted daemon has no history in memory; the provider's own history is imported,
    // which needs the provider.
    const restarted = startDaemon();
    await expect(
      loadAgentHistory(agentId, {
        agentManager: restarted,
        agentStorage: storage,
        logger,
        validProviders: [],
      }),
    ).rejects.toThrow("references unavailable provider 'codex'");
    const loaded = await loadAgentHistory(agentId, {
      agentManager: restarted,
      agentStorage: storage,
      logger,
    });
    expect(loaded).toMatchObject({ kind: "live", agent: { id: agentId } });
    expect(resumes).toBe(1);
    expect((await restarted.getTimeline(agentId)).map((item) => item.type)).toEqual(
      transcript.map((item) => item.type),
    );

    await expect(
      loadAgentHistory("00000000-0000-4000-8000-000000000602", {
        agentManager: restarted,
        agentStorage: storage,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentNotFoundError);
  } finally {
    for (const manager of managers) {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush().catch(() => undefined);
    }
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "loads history after its working directory is removed (archived: %s)",
  async (archived) => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-loading-missing-cwd-"));
    const worktree = path.join(root, "managed-worktree");
    await mkdir(worktree, { recursive: true });
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });

    const agentId = "00000000-0000-4000-8000-000000000501";

    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: worktree }, agentId, {
        workspaceId: "workspace-worktree",
      });
      await startAgentRun(manager, agent.id, "what did you change", logger, {});
      // Dispatching a run does not finish it: the provider appends the reply to its
      // history afterwards, and the turn is finalized only once that append lands.
      // Archive after the turn is finalized so the transcript this test reads back is
      // already on disk when the worktree goes away.
      const finished = await manager.waitForAgentEvent(agent.id);
      expect(finished.status).toBe("idle");
      if (archived) await manager.archiveAgent(agent.id);
      await manager.closeAgent(agent.id);
      await manager.flush();
      await storage.flush();

      // Archiving the workspace removes the worktree it owned. The agent's history is
      // persisted and reading it must not depend on that directory still being there.
      await rm(worktree, { recursive: true, force: true });

      const loaded = await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });

      expect(loaded.id).toBe(agentId);
      // The manager kept the transcript when the agent closed, so the reply the agent gave
      // before the worktree went away is still readable.
      const replies = (await manager.getTimeline(agentId)).filter(
        (item) => item.type === "assistant_message",
      );
      expect(replies.length).toBeGreaterThan(0);
      expect(
        replies.every((item) => item.type === "assistant_message" && item.text.length > 0),
      ).toBe(true);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush().catch(() => undefined);
      await storage.flush().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("timeline requests read unarchived stored history with a deleted cwd", async () => {
  const ctx = await createDaemonTestContext();
  const cwd = await mkdtemp(path.join(tmpdir(), "timeline-deleted-cwd-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    await ctx.client.sendMessage(agent.id, "remember this conversation");
    await ctx.client.waitForFinish(agent.id, 15000);
    const before = await ctx.client.fetchAgentTimeline(agent.id);
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await ctx.daemon.daemon.agentManager.flush();
    await rm(cwd, { recursive: true, force: true });
    const after = await ctx.client.fetchAgentTimeline(agent.id);
    expect(after.entries).toEqual(before.entries);
    expect(after.entries.length).toBeGreaterThan(0);
    await expect(ctx.client.sendMessage(agent.id, "continue")).rejects.toThrow(
      "Working directory does not exist",
    );
    await expect(ctx.client.createAgent({ provider: "codex", cwd })).rejects.toThrow(
      "Working directory does not exist",
    );
    await mkdir(cwd);
    await ctx.client.sendMessage(agent.id, "continue after restoring directory");
    expect((await ctx.client.waitForFinish(agent.id, 15000)).status).toBe("idle");
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

test.each([
  {
    name: "with a provider session",
    persistence: { provider: "codex", sessionId: "legacy-session" },
  },
  { name: "without a provider session", persistence: null },
] satisfies Array<{ name: string; persistence: AgentPersistenceHandle | null }>)(
  "reading a closed agent $name before timeline migration does not broadcast a busy status",
  async ({ persistence }) => {
    const root = await mkdtemp(path.join(tmpdir(), "timeline-legacy-status-"));
    const agentId = "00000000-0000-4000-8000-000000000602";
    const now = new Date().toISOString();
    try {
      const storage = new AgentStorage(path.join(root, ".paseo", "agents"), createTestLogger());
      await storage.upsert({
        id: agentId,
        provider: "codex",
        cwd: root,
        createdAt: now,
        updatedAt: now,
        labels: {},
        lastStatus: "closed",
        archivedAt: null,
        persistence,
      });
      await storage.flush();
      const ctx = await createDaemonTestContext({
        paseoHomeRoot: root,
        agentClients: createTestAgentClients({
          historyEvents: [
            {
              type: "timeline",
              provider: "codex",
              item: { type: "user_message", text: "saved question" },
            },
          ],
        }),
      });
      try {
        const statuses = new Set<string>();
        const stop = ctx.client.on("agent_update", (message) => {
          if (message.payload.kind === "upsert" && message.payload.agent.id === agentId) {
            statuses.add(message.payload.agent.status);
          }
        });
        try {
          const page = await ctx.client.fetchAgentTimeline(agentId, {
            direction: "tail",
            limit: 50,
          });
          await ctx.client.fetchAgents();
          expect(page.entries.map(({ item }) => item)).toEqual(
            persistence
              ? [expect.objectContaining({ type: "user_message", text: "saved question" })]
              : [],
          );
          expect([...statuses]).toEqual(["idle"]);
        } finally {
          stop();
        }
      } finally {
        await ctx.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test("timeline reads of stored history leave the provider closed until a prompt resumes it interactively", async () => {
  const clients = createTestAgentClients();
  const base = clients.codex!;
  const purposes: Array<AgentResumeSessionOptions | undefined> = [];
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: (config, context) => base.createSession(config, context),
    resumeSession: (handle, overrides, context, options) => {
      purposes.push(options);
      return base.resumeSession(handle, overrides, context, options);
    },
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  const ctx = await createDaemonTestContext({ agentClients: { codex: client } });
  const cwd = await mkdtemp(path.join(tmpdir(), "timeline-interactive-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await ctx.client.fetchAgentTimeline(agent.id);
    // The manager serves the stored timeline itself, so the read resumes no provider session.
    expect(purposes).toEqual([]);
    await ctx.client.sendMessage(agent.id, "continue after opening history");
    expect((await ctx.client.waitForFinish(agent.id, 15000)).status).toBe("idle");
    const timeline = await ctx.client.fetchAgentTimeline(agent.id);
    expect(timeline.entries.length).toBeGreaterThan(0);
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await rm(cwd, { recursive: true, force: true });
    await ctx.client.fetchAgentTimeline(agent.id);
    await mkdir(cwd);
    const manager = ctx.daemon.daemon.agentManager;
    await Promise.all([
      manager.tryRunOutOfBand(agent.id, "first prompt"),
      manager.tryRunOutOfBand(agent.id, "second prompt"),
    ]);
    // The prompt resumed once, and the concurrent prompts after the removed-cwd read share one
    // resume. Every resume is interactive, so no history session needs replacing.
    expect(purposes).toEqual([{ purpose: "interactive" }, { purpose: "interactive" }]);
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

test.each(["mode", "thinking", "rewind"])(
  "restored OMP history accepts %s before starting an interactive turn",
  async (setting) => {
    const { OmpAgentClient } = await import("./providers/omp/agent.js");
    const { FakeOmp } = await import("./providers/omp/test-utils/fake-omp.js");
    const { sendPreparedPromptToAgent } = await import("./agent-prompt.js");
    const root = await mkdtemp(path.join(tmpdir(), "history-mode-"));
    const cwd = path.join(root, "removed-worktree");
    const sessionFile = path.join(root, "session.jsonl");
    await writeFile(
      sessionFile,
      [
        { type: "session", id: "root", parentId: null },
        {
          type: "message",
          id: "user-1",
          parentId: "root",
          message: { role: "user", content: "saved question" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const runtime = new FakeOmp();
    const manager = new AgentManager({
      clients: {
        omp: new OmpAgentClient({
          logger,
          runtime,
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      registry: storage,
      logger,
    });
    const agentId = "00000000-0000-4000-8000-000000000601";
    const now = new Date().toISOString();
    try {
      await storage.upsert({
        id: agentId,
        provider: "omp",
        cwd,
        createdAt: now,
        updatedAt: now,
        labels: {},
        lastStatus: "closed",
        archivedAt: null,
        persistence: {
          provider: "omp",
          sessionId: "history-mode",
          nativeHandle: sessionFile,
          metadata: { cwd },
        },
      });
      await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });
      expect(
        runtime.recordedLaunches.filter((launch) => launch.session === sessionFile),
      ).toHaveLength(0);
      await mkdir(cwd);
      if (setting === "rewind") {
        await manager.rewind(agentId, "user-1", "conversation");
        expect(runtime.latestSession().branchRequests).toEqual(["user-1"]);
      }
      if (setting === "thinking") {
        await manager.setAgentThinkingOption(agentId, "high");
        expect(manager.getAgent(agentId)?.config.thinkingOptionId).toBe("high");
        expect(runtime.latestSession().setThinkingLevelRequests).toContain("high");
      }
      await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId,
        logger,
        prompt: "continue",
        sessionMode: "full",
      });
      expect(
        runtime.recordedLaunches.filter((launch) => launch.session === sessionFile),
      ).toHaveLength(1);
      expect(manager.getAgent(agentId)?.currentModeId).toBe("full");
      // The run reads its timeline before the provider starts the turn.
      await vi.waitFor(() =>
        expect(runtime.latestSession().prompts).toEqual([
          expect.objectContaining({ message: "continue" }),
        ]),
      );
      runtime.latestSession().beginTurn();
      runtime.latestSession().finishTurn();
      await manager.waitForAgentEvent(agentId);
      await manager.archiveAgent(agentId);
      await manager.closeAgent(agentId);
      await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
      const launchesBeforeModeChange = runtime.recordedLaunches.length;
      await expect(manager.setAgentMode(agentId, "full")).rejects.toThrow("Agent is archived");
      expect(runtime.recordedLaunches).toHaveLength(launchesBeforeModeChange);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush();
      await storage.flush();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
