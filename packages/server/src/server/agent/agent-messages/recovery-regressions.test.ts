import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { openDaemonDatabase } from "../../database/index.js";
import { fingerprintRequest, MessageReceipts } from "../../message-receipts/index.js";
import { AgentTurnStartRejectedError, waitForQueuedRunStart } from "../agent-prompt.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
} from "./index.js";
import type { AgentMessageQueueStore } from "./store.js";

const peer = { kind: "agent-message" as const, agentId: "worker" };
// Windows chmod does not revoke directory write access; these three inject a POSIX EACCES.
const receiptFaultTest = test.skipIf(process.platform === "win32");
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
  await mkdir(receiptsDirectory, { recursive: true });
  const receipts = new MessageReceipts(receiptsDirectory);
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  });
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
    readHistory: async () => {
      if (options.historyError) throw options.historyError;
      return options.history ?? [];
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
        // An actual receipt-only filesystem fault: SQLite remains writable. Permissions
        // are restored before any inspection/retry so those reads are not the fence.
        if (blocked.has(id)) await chmod(receiptsDirectory, 0o500);
        try {
          await receipts.complete({ agentId: recipientId, messageId: id, fingerprint });
        } finally {
          await chmod(receiptsDirectory, 0o700);
        }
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

receiptFaultTest(
  "receipt-only failures retain each failed batch owner and retry only finalization",
  async () => {
    const f = await fixture({ blocked: new Set(["first", "last"]) });
    await f.enqueue("first");
    await f.enqueue("middle");
    await f.enqueue("last");
    await f.tick();
    expect(f.sent).toEqual([["first", "middle", "last"]]);
    expect(f.errors).toEqual([
      expect.objectContaining({ code: "EACCES" }),
      expect.objectContaining({ code: "EACCES" }),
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
  },
);

receiptFaultTest(
  "restart with canonical proof retries a failed receipt without a provider send",
  async () => {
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
      history: [{ type: "user_message", text: "task original", clientMessageId: "original" }],
    });
    expect(restarted.sent).toEqual([]);
    expect(await restarted.store.listAll()).toMatchObject([
      { id: "original", state: "dispatching" },
    ]);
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
  },
);

receiptFaultTest(
  "restart without history preserves a failed receipt owner through fresh prompts and another restart",
  async () => {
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
  },
);

test("post-admission run-start timeout stays uncertain after late acknowledgement, Stop, fresh input and restart", async () => {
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
    { id: "original", state: "queued", uncertain: true, held: true },
  ]);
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
  expect(await restarted.store.listAll()).toMatchObject([{ id: "original", uncertain: true }]);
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
