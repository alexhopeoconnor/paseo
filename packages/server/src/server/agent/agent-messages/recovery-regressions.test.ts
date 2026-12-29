import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { openDaemonDatabase } from "../../database/index.js";
import {
  fingerprintRequest,
  MessageReceipts,
  messageReceiptsSchema,
} from "../../message-receipts/index.js";
import { AgentTurnStartRejectedError, waitForQueuedRunStart } from "../agent-prompt.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
} from "./index.js";
import type { AgentMessageQueueStore } from "./store.js";

const peer = { kind: "agent-message" as const, agentId: "worker" };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).toReversed()) await close();
  vi.restoreAllMocks();
});

type Dispatch = Parameters<typeof createAgentMessageDelivery>[0]["dispatch"];

async function fixture(
  options: {
    home?: string;
    blocked?: Set<string>;
    history?: AgentTimelineItem[];
    historyError?: Error;
    dispatch?: Dispatch;
  } = {},
) {
  const home =
    options.home ?? (await createTempDir("paseo-delivery-recovery-", { cleanup: "manual" }));
  if (!options.home) cleanup.push(() => removeTempDir(home));
  const receiptsDirectory = join(home, "receipts");
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: [agentMessageQueueSchema, messageReceiptsSchema],
    logger: createTestLogger(),
  });
  const receipts = new MessageReceipts({
    database,
    legacyDirectory: receiptsDirectory,
    logger: createTestLogger(),
  });
  await receipts.initialize();
  const sqlite = createSqliteAgentMessageQueueStore(database);
  let pending = 0;
  let writes = 0;
  const store = new Proxy(sqlite, {
    get(target, key: keyof AgentMessageQueueStore) {
      const method = target[key] as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => {
        pending++;
        writes++;
        return method.apply(target, args).finally(() => {
          pending--;
        });
      };
    },
  });
  const timers = new Set<() => void>();
  const stops = new Set<(id: string) => void>();
  const sent: string[][] = [];
  const acknowledged: string[] = [];
  const errors: unknown[] = [];
  const blocked = options.blocked ?? new Set<string>();
  const delivery = createAgentMessageDelivery({
    store,
    paseoHome: home,
    schedule: (_delay, callback) => {
      timers.add(callback);
      return () => timers.delete(callback);
    },
    onStop: (listener) => {
      stops.add(listener);
      return () => {
        stops.delete(listener);
      };
    },
    isDelivered: ({ recipientId, id, fingerprint }) =>
      receipts.hasCompleted({ agentId: recipientId, messageId: id, fingerprint }),
    readDeliveryEvidence: async () => {
      if (options.historyError) throw options.historyError;
      return { matches: options.history ?? [], lastPrompt: null };
    },
    dispatch:
      options.dispatch ??
      (async (request) => {
        if (!request.admit()) throw new Error("not admitted");
        sent.push([...request.messageIds]);
        return "turn_started";
      }),
    onDelivered: async ({ recipientId, id, fingerprint }) => {
      if (!fingerprint) return;
      pending++;
      try {
        // Fail the receipt write only. The queue remains a real SQLite store.
        if (blocked.has(id))
          throw Object.assign(new Error("receipt fault"), { code: "SQLITE_FULL" });
        await receipts.complete({ agentId: recipientId, messageId: id, fingerprint });
      } finally {
        pending--;
      }
    },
    onError: (error) => errors.push(error),
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await delivery.close();
    receipts.close();
    database.close();
  }
  cleanup.push(close);
  async function settle() {
    for (let quiet = 0, seen = writes; quiet < 5; ) {
      await setImmediate();
      quiet = pending === 0 && writes === seen ? quiet + 1 : 0;
      seen = writes;
    }
  }
  async function enqueue(id: string) {
    const request = { text: `task ${id}` };
    await receipts.accept({
      agentId: "recipient",
      messageId: id,
      request,
      admit: async () => {
        await delivery.enqueue({
          recipientId: "recipient",
          messageId: id,
          text: request.text,
          source: peer,
          fingerprint: fingerprintRequest(request),
          onDispatch: () => acknowledged.push(id),
        });
      },
    });
  }
  async function fresh() {
    await delivery.sendDirect(
      { recipientId: "recipient", prompt: "new human prompt" },
      async () => ({ disposition: "steered" }),
    );
    await settle();
  }
  async function tick() {
    const due = [...timers];
    timers.clear();
    for (const callback of due) callback();
    await settle();
  }
  await delivery.start();
  await settle();
  return {
    home,
    delivery,
    store,
    receipts,
    blocked,
    sent,
    errors,
    acknowledged,
    enqueue,
    fresh,
    tick,
    settle,
    close,
    stop: () => {
      for (const listener of stops) listener("recipient");
    },
  };
}

test("receipt-only failures retain each failed batch owner and retry only finalization", async () => {
  const f = await fixture({ blocked: new Set(["first", "last"]) });
  await f.enqueue("first");
  await f.enqueue("middle");
  await f.enqueue("last");
  await f.tick();
  expect(f.sent).toEqual([["first", "middle", "last"]]);
  expect(f.errors).toEqual([
    expect.objectContaining({ code: "SQLITE_FULL" }),
    expect.objectContaining({ code: "SQLITE_FULL" }),
  ]);
  expect(await f.store.listByRecipient("recipient")).toMatchObject([
    { id: "first", state: "dispatching" },
    { id: "last", state: "dispatching" },
  ]);
  expect(await f.receipts.hasCompleted({ agentId: "recipient", messageId: "middle" })).toBe(true);
  expect(await f.receipts.hasCompleted({ agentId: "recipient", messageId: "first" })).toBe(false);
  await f.enqueue("first");
  await f.enqueue("last");
  await f.tick();
  expect(f.sent).toHaveLength(1);
  f.blocked.clear();
  await f.fresh();
  expect(await f.store.listAll()).toEqual([]);
  expect(await f.receipts.hasCompleted({ agentId: "recipient", messageId: "first" })).toBe(true);
  expect(await f.receipts.hasCompleted({ agentId: "recipient", messageId: "last" })).toBe(true);
  expect(f.acknowledged).toEqual(["first", "middle", "last"]);
  await f.enqueue("first");
  await f.tick();
  expect(f.sent).toHaveLength(1);
});

test("restart with canonical proof retries a failed receipt without a provider send", async () => {
  const blocked = new Set(["original"]);
  const first = await fixture({ blocked });
  await first.enqueue("original");
  await first.tick();
  expect(first.sent).toEqual([["original"]]);
  expect(await first.store.listAll()).toMatchObject([{ id: "original", state: "dispatching" }]);
  await first.close();
  const restarted = await fixture({
    home: first.home,
    blocked,
    history: [
      {
        type: "tool_call",
        callId: "paseo-agent-message:original",
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: "task original" },
      },
    ],
  });
  expect(restarted.sent).toEqual([]);
  expect(await restarted.store.listAll()).toMatchObject([{ id: "original", state: "dispatching" }]);
  await restarted.enqueue("original");
  await restarted.tick();
  expect(restarted.sent).toEqual([]);
  blocked.clear();
  await restarted.fresh();
  expect(await restarted.store.listAll()).toEqual([]);
  expect(
    await restarted.receipts.hasCompleted({ agentId: "recipient", messageId: "original" }),
  ).toBe(true);
  await restarted.enqueue("new");
  await restarted.tick();
  expect(restarted.sent).toEqual([["new"]]);
});

test("restart without history preserves a failed receipt owner through fresh prompts and another restart", async () => {
  const first = await fixture({ blocked: new Set(["original"]) });
  await first.enqueue("original");
  await first.tick();
  await first.close();
  const restarted = await fixture({
    home: first.home,
    historyError: new Error("history offline"),
  });
  expect(await restarted.store.listAll()).toMatchObject([
    { id: "original", state: "queued", uncertain: true, held: true },
  ]);
  await restarted.fresh();
  await restarted.enqueue("original");
  await restarted.tick();
  expect(restarted.sent).toEqual([]);
  expect(restarted.delivery.hasReadyFollowUp("recipient")).toBe(false);
  await restarted.close();
  const again = await fixture({ home: first.home });
  await again.fresh();
  await again.enqueue("new");
  await again.tick();
  expect(again.sent).toEqual([["new"]]);
  expect(await again.store.listAll()).toMatchObject([
    { id: "original", uncertain: true, held: true },
  ]);
});

test("a late start retains its claim across Stop and a fresh send, then retires exactly once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let resolveStart!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStart = resolve;
  });
  const sends: string[][] = [];
  const f = await fixture({
    dispatch: async (request) => {
      expect(request.admit()).toBe(true);
      sends.push([...request.messageIds]);
      await waitForQueuedRunStart({ getAgent: () => null }, "recipient", started);
      return "turn_started";
    },
  });
  await f.enqueue("original");
  await f.tick();
  expect(sends).toEqual([["original"]]);
  f.stop();
  await vi.advanceTimersByTimeAsync(120_001);
  await f.settle();
  expect(f.errors).toEqual([expect.objectContaining({ name: "AbortError" })]);
  expect(await f.store.listAll()).toMatchObject([
    { id: "original", state: "dispatching", held: true },
  ]);
  await f.fresh();
  resolveStart();
  await f.settle();
  await f.fresh();
  await f.tick();
  expect(sends).toHaveLength(1);
  expect(f.delivery.hasPending("recipient")).toBe(false);
  await f.delivery.waitForDispatch("recipient", new AbortController().signal);
  await f.close();
  vi.useRealTimers();
  const restarted = await fixture({ home: f.home });
  await restarted.fresh();
  await restarted.enqueue("new");
  await restarted.tick();
  expect(restarted.sent).toEqual([["new"]]);
  expect(await restarted.store.listAll()).toEqual([]);
});

test.each(["pre-admission timeout", "explicit start refusal"])(
  "%s remains retryable with a positive dispatch control",
  async (kind) => {
    let fail = true;
    const sends: string[][] = [];
    const f = await fixture({
      dispatch: async (request) => {
        if (fail && kind === "pre-admission timeout")
          throw Object.assign(new Error("timeout"), { name: "AbortError" });
        expect(request.admit()).toBe(true);
        if (fail) throw new AgentTurnStartRejectedError("provider refused without running");
        sends.push([...request.messageIds]);
        return "turn_started";
      },
    });
    await f.enqueue("retryable");
    await f.tick();
    expect(await f.store.listAll()).toMatchObject([
      { id: "retryable", state: "queued", held: true, uncertain: false },
    ]);
    expect(sends).toEqual([]);
    fail = false;
    await f.fresh();
    await f.tick();
    expect(sends).toEqual([["retryable"]]);
    expect(await f.store.listAll()).toEqual([]);
  },
);

test("post-admission RPC failure is fenced while a later healthy message still dispatches", async () => {
  const sends: string[][] = [];
  const f = await fixture({
    dispatch: async (request) => {
      expect(request.admit()).toBe(true);
      sends.push([...request.messageIds]);
      if (sends.length === 1) throw new Error("RPC acknowledgement lost after handoff");
      return "turn_started";
    },
  });
  await f.enqueue("original");
  await f.tick();
  expect(await f.store.listAll()).toMatchObject([{ id: "original", uncertain: true, held: true }]);
  await f.fresh();
  await f.enqueue("healthy");
  await f.tick();
  expect(sends).toEqual([["original"], ["healthy"]]);
  expect(await f.store.listAll()).toMatchObject([{ id: "original", uncertain: true }]);
});

test("a claimed startup keeps completion waits pending until its real acknowledgement", async () => {
  let acknowledgeStart!: () => void;
  const started = new Promise<void>((resolve) => {
    acknowledgeStart = resolve;
  });
  const f = await fixture({
    dispatch: async (request) => {
      expect(request.admit()).toBe(true);
      await started;
      return "turn_started";
    },
  });
  await f.enqueue("pending-start");
  await f.tick();
  let settled = false;
  const wait = f.delivery.waitForDispatch("recipient", new AbortController().signal).then(() => {
    settled = true;
    return undefined;
  });
  await f.settle();
  expect(f.delivery.hasPending("recipient")).toBe(true);
  expect(f.delivery.hasReadyFollowUp("recipient")).toBe(false);
  expect(settled).toBe(false);
  acknowledgeStart();
  await wait;
  await f.settle();
  expect(settled).toBe(true);
  expect(await f.store.listAll()).toEqual([]);
  expect(f.delivery.hasPending("recipient")).toBe(false);
});

test.each(["generic", "AbortError"])(
  "Stop after admission retains an ambiguous %s as uncertain",
  async (kind) => {
    let rejectStart!: (error: Error) => void;
    const started = new Promise<void>((_resolve, reject) => {
      rejectStart = reject;
    });
    const sent: string[][] = [];
    const f = await fixture({
      dispatch: async (request) => {
        expect(request.admit()).toBe(true);
        sent.push([...request.messageIds]);
        if (sent.length === 1) await started;
        return "turn_started";
      },
    });
    await f.enqueue("original");
    await f.tick();
    f.stop();
    rejectStart(
      Object.assign(new Error("run was canceled before its turn started"), {
        name: kind === "AbortError" ? "AbortError" : "Error",
      }),
    );
    await f.settle();
    expect(await f.store.listAll()).toMatchObject([
      { id: "original", uncertain: true, held: true },
    ]);
    await f.fresh();
    await f.enqueue("healthy");
    await f.tick();
    expect(sent).toEqual([["original"], ["healthy"]]);
    expect(await f.store.listAll()).toMatchObject([{ id: "original", uncertain: true }]);
  },
);

test.each(["refusal", "ambiguous", "cleared", "closed"])(
  "settles only the outstanding timed-out claim (%s)",
  async (scenario) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = Promise.withResolvers<void>();
    const f = await fixture({
      dispatch: async (request) => {
        expect(request.admit()).toBe(true);
        await waitForQueuedRunStart({ getAgent: () => null }, "recipient", pending.promise);
        return "turn_started";
      },
    });
    await f.enqueue("original");
    await f.tick();
    await vi.advanceTimersByTimeAsync(120_001);
    await f.settle();
    expect(await f.store.listAll()).toMatchObject([{ id: "original", state: "dispatching" }]);
    if (scenario === "closed") await f.close();
    if (scenario === "cleared") {
      await f.delivery.clearRecipient("recipient", "deleted");
      await f.enqueue("fresh");
    }
    if (scenario === "refusal") pending.reject(new AgentTurnStartRejectedError("refused"));
    else if (scenario === "ambiguous") pending.reject(new Error("RPC lost"));
    else pending.resolve();
    await f.settle();
    if (scenario === "closed") {
      vi.useRealTimers();
      const reopened = await fixture({ home: f.home });
      expect(await reopened.store.listAll()).toMatchObject([{ id: "original", uncertain: true }]);
    } else if (scenario === "cleared") {
      expect(await f.store.listAll()).toMatchObject([{ id: "fresh", held: false }]);
    } else {
      expect(await f.store.listAll()).toMatchObject([
        { id: "original", state: "queued", held: true, uncertain: scenario === "ambiguous" },
      ]);
    }
  },
);

test("a provider alias and another notice kind cannot retire an interrupted peer message", async () => {
  const first = await fixture({ blocked: new Set(["original"]) });
  await first.enqueue("original");
  await first.tick();
  await first.close();
  const restarted = await fixture({
    home: first.home,
    history: [
      {
        type: "user_message",
        text: "task original",
        clientMessageId: "other",
        messageId: "original",
      },
      {
        type: "tool_call",
        callId: "paseo-change-request:original",
        status: "completed",
        name: "change_request_update",
        error: null,
        detail: { type: "plain_text", text: "task original" },
      },
    ],
  });
  expect(await restarted.store.listAll()).toMatchObject([
    { id: "original", state: "queued", held: true, uncertain: true },
  ]);
  expect(restarted.sent).toEqual([]);
});
