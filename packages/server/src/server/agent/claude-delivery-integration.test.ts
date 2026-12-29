import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { AgentManager, type AgentAttentionEvent } from "./agent-manager.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
} from "./agent-messages/index.js";
import {
  sendPreparedPromptToAgent,
  sendPromptToAgent,
  waitForQueuedRunStart,
} from "./agent-prompt.js";
import type { AgentStreamEvent } from "./agent-sdk-types.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { readAllAgentTimelineRows } from "./timeline/testing.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import { FakeClaude } from "./providers/claude/test-utils/fake-claude.js";
import {
  createAbortedResult,
  createInitMessage,
  createSuccessResult,
} from "./providers/claude/test-utils/query-factory.js";

const SESSION_ID = "claude-manager-delivery";
const idle = {
  type: "system",
  subtype: "session_state_changed",
  state: "idle",
  session_id: SESSION_ID,
};
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
  vi.restoreAllMocks();
});

/** Observe refusal immediately, so a canceled start cannot become an unhandled rejection. */
function startOutcome(operation: Promise<unknown>) {
  return operation.then(
    () => ({ status: "accepted" as const }),
    (error: unknown) => ({ status: "rejected" as const, error }),
  );
}

async function harness(slowBoot = true) {
  const home = await createTempDir("claude-manager-delivery-", { cleanup: "manual" });
  const logger = createTestLogger();
  const claude = new FakeClaude({ slowBoot });
  const client = new ClaudeAgentClient({
    logger,
    queryFactory: (options) =>
      Object.assign(claude.queryFactory(options), {
        // The real manager supplies the default model's fast-mode setting at launch.
        applyFlagSettings: vi.fn(async () => undefined),
      }),
    resolveBinary: async () => "/test/fake-claude",
    resolveVersion: async () => "2.1.354",
    discoverModels: async () => ({ models: [] }),
  });
  // Availability normally probes the installed launch. This fixture supplies the SDK peer.
  vi.spyOn(client, "isAvailable").mockResolvedValue(true);
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: [agentMessageQueueSchema],
    logger,
  });
  const storage = new AgentStorage(join(home, "agents"), logger);
  await storage.initialize();
  const attention: AgentAttentionEvent[] = [];
  const manager = new AgentManager({
    clients: { claude: client },
    registry: storage,
    logger,
    onAgentAttention: (event) => attention.push(event),
  });
  const created = await manager.createAgent(
    { provider: "claude", cwd: home, title: "Claude delivery boundary" },
    undefined,
    { workspaceId: "ws-claude-delivery" },
  );
  const agentId = created.id;
  const events: AgentStreamEvent[] = [];
  const order: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream" || event.agentId !== agentId) return;
      events.push(event.event);
      if (event.event.type === "timeline" && event.event.item.type === "user_message")
        order.push(`prompt:${event.event.item.clientMessageId}`);
    },
    { agentId, replayState: false },
  );
  const store = createSqliteAgentMessageQueueStore(database);
  const remove = store.remove.bind(store);
  vi.spyOn(store, "remove").mockImplementation(async (recipientId, ids) => {
    order.push(...ids.map((id) => `remove:${id}`));
    await remove(recipientId, ids);
  });
  const timers = new Set<{ callback: () => void; canceled: boolean }>();
  const errors: unknown[] = [];
  const delivery = createAgentMessageDelivery({
    store,
    paseoHome: home,
    schedule: (_delay, callback) => {
      const entry = { callback, canceled: false };
      timers.add(entry);
      return () => {
        entry.canceled = true;
        timers.delete(entry);
      };
    },
    isRunning: (id) => manager.hasInFlightRun(id),
    canSteer: (id) => manager.canSteer(id),
    hasPendingPermission: (id) => manager.hasPendingPermissions(id),
    subscribe: (notify) =>
      manager.subscribe(
        (event) => {
          if (event.type === "agent_state") notify(event.agent.id);
        },
        { replayState: false },
      ),
    onStop: (notify) => manager.onStop(notify),
    onFollowUpCleared: (id) => manager.releasePendingTurnClaim(id),
    dispatch: async (batch) => {
      const result = await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: batch.recipientId,
        prompt: batch.prompt,
        activeTurnBehavior: batch.activeTurnBehavior,
        idleOnly: batch.idleOnly,
        admit: batch.admit,
        isValid: batch.isValid,
        replaceRunning: batch.replaceRunning,
        clearPendingPermissions: batch.clearPendingPermissions,
        unarchive: batch.unarchive,
        runOptions: { clientMessageId: batch.messageIds[0] },
        logger,
      });
      if (result.disposition === "turn_started")
        await waitForQueuedRunStart(manager, batch.recipientId, result.started);
      return result.disposition;
    },
    onError: (error) => errors.push(error),
  });
  manager.setQueuedFollowUpHook({
    hasReadyFollowUp: (id) => delivery.hasReadyFollowUp(id),
    onForegroundTurnFinalized: (id) => delivery.notifyTurnEnded(id),
  });
  await delivery.start();
  claude.interrupt.mockImplementation(async () => {
    claude.emit(createAbortedResult({ session_id: SESSION_ID }), idle);
  });

  cleanup.push(async () => {
    claude.finishBoot();
    claude.cancelAsyncMessage.mockResolvedValue(true);
    await manager.cancelAgentRun(agentId).catch(() => undefined);
    await delivery.close();
    unsubscribe();
    manager.prepareForShutdown();
    await manager.closeAgent(agentId);
    await manager.flushForShutdown();
    await storage.flush();
    database.close();
    await removeTempDir(home);
  });

  async function direct(
    text: string,
    messageId: string,
    activeTurnBehavior: "interrupt" | "steer" = "interrupt",
  ) {
    const result = await sendPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentMessages: delivery,
      agentId,
      prompt: text,
      text,
      messageId,
      runOptions: { clientMessageId: messageId },
      activeTurnBehavior,
      logger,
    });
    if (result.disposition === "turn_started") await result.started;
    else if (result.disposition === "queued") await result.receipt.dispatched;
  }
  async function answer(text: string, reply: string) {
    await claude.received(text);
    claude.emit(
      claude.lifecycle(text, "started"),
      createInitMessage(SESSION_ID),
      { type: "assistant", message: { content: reply }, session_id: SESSION_ID },
      createSuccessResult({ session_id: SESSION_ID, uuid: `result-${text}` }),
      claude.lifecycle(text, "completed"),
      idle,
    );
    await claude.drained();
  }
  async function settled() {
    await vi.waitFor(() => expect(manager.hasInFlightRun(agentId)).toBe(false), {
      timeout: 10_000,
    });
    await manager.flush();
  }
  function closeQuietWindow() {
    const pending = [...timers];
    timers.clear();
    for (const timer of pending)
      if (!timer.canceled) {
        timer.callback();
      }
  }
  return {
    claude,
    manager,
    storage,
    delivery,
    agentId,
    events,
    attention,
    order,
    errors,
    direct,
    answer,
    settled,
    closeQuietWindow,
  };
}

test("Claude Stop during initialization rejects the original client ID without delivery or a finish notice", async () => {
  const h = await harness();
  const result = startOutcome(h.direct("ALPHA", "client-alpha"));
  await vi.waitFor(() => expect(h.claude.isLaunched).toBe(true), { timeout: 10_000 });
  expect(h.claude.prompts).toEqual([]);
  await h.manager.cancelAgentRun(h.agentId);
  expect(await result).toMatchObject({ status: "rejected", error: expect.any(Error) });
  await h.settled();
  expect(h.claude.prompts).toEqual([]);
  expect(await readAllAgentTimelineRows(h.manager, h.agentId)).toContainEqual(
    expect.objectContaining({
      rejected: true,
      item: expect.objectContaining({
        clientMessageId: "client-alpha",
        messageId: "client-alpha",
        text: "ALPHA",
      }),
    }),
  );
  expect(h.events.filter((event) => event.type === "turn_canceled")).toHaveLength(1);
  expect(h.attention.filter((event) => event.reason === "finished")).toEqual([]);
});

test.each([
  { replacement: "BETA", behavior: "interrupt" as const },
  { replacement: "/compact", behavior: "steer" as const },
])(
  "Claude slow-start $behavior replacement $replacement refuses ALPHA and accepts its own ID once",
  async ({ replacement, behavior }) => {
    const h = await harness();
    const first = vi.fn();
    void startOutcome(h.direct("ALPHA", "client-alpha")).then(first);
    await vi.waitFor(() => expect(h.claude.isLaunched).toBe(true), { timeout: 10_000 });
    const second = startOutcome(h.direct(replacement, "client-beta", behavior));
    await vi.waitFor(
      () => expect(first).toHaveBeenCalledWith(expect.objectContaining({ status: "rejected" })),
      { timeout: 10_000 },
    );
    expect(h.claude.prompts).toEqual([]);
    expect(h.attention.filter((event) => event.reason === "finished")).toEqual([]);
    h.claude.finishBoot();
    expect(await second).toEqual({ status: "accepted" });
    await h.answer(replacement, "REPLACEMENT ANSWER");
    await h.settled();
    expect(h.claude.prompts.map((prompt) => prompt.text)).toEqual([replacement]);
    const rows = await readAllAgentTimelineRows(h.manager, h.agentId);
    const prompts = rows.filter((row) => row.item.type === "user_message");
    expect(prompts).toEqual([
      expect.objectContaining({
        rejected: true,
        item: expect.objectContaining({ clientMessageId: "client-alpha" }),
      }),
      expect.objectContaining({
        item: expect.objectContaining({ clientMessageId: "client-beta" }),
      }),
    ]);
    expect(prompts[1].rejected).not.toBe(true);
    expect(
      h.events.filter(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "user_message" &&
          event.item.clientMessageId === "client-beta",
      ),
    ).toHaveLength(1);
    expect(h.attention.filter((event) => event.reason === "finished")).toHaveLength(1);
  },
);

test("Claude slow startup queues both original IDs in order and publishes acceptance before queue removal", async () => {
  const h = await harness();
  const first = startOutcome(h.direct("ALPHA", "client-alpha"));
  await vi.waitFor(() => expect(h.claude.isLaunched).toBe(true), { timeout: 10_000 });
  const beta = await h.delivery.enqueue({
    recipientId: h.agentId,
    messageId: "client-beta",
    text: "BETA",
    activeTurnBehavior: "queue",
  });
  const second = startOutcome(beta.dispatched);
  h.closeQuietWindow();
  expect((await h.delivery.list(h.agentId)).items.map((item) => item.id)).toEqual(["client-beta"]);
  expect(h.order).not.toContain("remove:client-beta");
  expect(h.claude.prompts).toEqual([]);
  h.claude.finishBoot();
  expect(await first).toEqual({ status: "accepted" });
  await h.answer("ALPHA", "FIRST ANSWER");
  expect(await second).toEqual({ status: "accepted" });
  await h.answer("BETA", "SECOND ANSWER");
  await h.settled();
  expect(h.claude.prompts.map((prompt) => prompt.text)).toEqual(["ALPHA", "BETA"]);
  const ids = (await readAllAgentTimelineRows(h.manager, h.agentId)).flatMap((row) =>
    row.item.type === "user_message" ? [row.item.clientMessageId] : [],
  );
  expect(ids).toEqual(["client-alpha", "client-beta"]);
  expect(h.order.filter((entry) => entry === "prompt:client-beta")).toHaveLength(1);
  expect(h.order.indexOf("prompt:client-beta")).toBeLessThan(h.order.indexOf("remove:client-beta"));
  expect((await h.delivery.list(h.agentId)).items).toEqual([]);
  expect(h.errors).toEqual([]);
});

test("Claude accepted-turn Stop emits one cancellation without a human finished notification", async () => {
  const h = await harness(false);
  await h.direct("ALPHA", "client-alpha");
  await h.claude.received("ALPHA");
  h.claude.emit(h.claude.lifecycle("ALPHA", "started"), createInitMessage(SESSION_ID), {
    type: "assistant",
    message: { content: "WORKING" },
    session_id: SESSION_ID,
  });
  await h.claude.drained();
  await h.manager.cancelAgentRun(h.agentId);
  await h.settled();
  expect(h.events.filter((event) => event.type === "turn_canceled")).toHaveLength(1);
  expect(h.attention.filter((event) => event.reason === "finished")).toEqual([]);
});
