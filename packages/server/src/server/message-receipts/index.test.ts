import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import type { RecordedQuery } from "../test-utils/database.js";
import {
  closeAfterTest,
  createTestMessageReceipts,
  openTestReceiptDatabase,
  planFor,
  recordQueries,
} from "../test-utils/receipt-stores.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { fingerprintRequest, MessageReceipts } from "./index.js";

afterEach(() => {
  vi.useRealTimers();
});
async function fixture() {
  const directory = await createTempDir("agent-requests-");
  return { directory, requests: createTestMessageReceipts(directory) };
}

/** Receipts in a database file, which `shutDown` closes so the next call reads it from disk. */
function startDaemon(directory: string) {
  const database = openTestReceiptDatabase(path.join(directory, "paseo.db"));
  const requests = closeAfterTest(
    new MessageReceipts({
      database,
      legacyDirectory: path.join(directory, "agent-requests"),
      logger: createTestLogger(),
    }),
  );
  function shutDown(): void {
    requests.close();
    database.close();
  }
  return { requests, shutDown };
}

test("message retries survive a restart without submitting twice", async () => {
  const directory = await createTempDir("agent-requests-");
  const daemon = startDaemon(directory);
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: { text: "hello" },
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
    },
  };
  await Promise.all([daemon.requests.send(input), daemon.requests.send(input)]);
  daemon.shutDown();
  const restarted = startDaemon(directory);
  await restarted.requests.send(input);
  expect(deliveries).toBe(1);
  await restarted.requests.send({ ...input, agentId: "another" });
  expect(deliveries).toBe(2);
});

test("ambiguous provider delivery is never blindly replayed after restart", async () => {
  const directory = await createTempDir("agent-requests-");
  const daemon = startDaemon(directory);
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
      throw new Error("connection lost");
    },
  };
  await expect(daemon.requests.send(input)).rejects.toThrow("connection lost");
  daemon.shutDown();
  await expect(startDaemon(directory).requests.send(input)).rejects.toThrow(
    "agent_request_outcome_unknown",
  );
  expect(deliveries).toBe(1);
});

test("a send that fails before beforeDispatch can be retried with the same message", async () => {
  const { requests, directory } = await fixture();
  let available = false;
  let sends = 0;
  const input = {
    agentId: "agent",
    messageId: "message",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      if (!available) throw new Error("mode change failed");
      await beforeDispatch();
      sends++;
    },
  };
  await expect(requests.send(input)).rejects.toThrow("mode change failed");
  available = true;
  await createTestMessageReceipts(directory).send(input);
  available = false;
  await requests.send(input);
  expect(sends).toBe(1);
});

test("a send that defers to the queue does not write a completed receipt until complete is called", async () => {
  const { requests, directory } = await fixture();
  let attempts = 0;
  const request = { prompt: "edit" };
  const input = {
    agentId: "agent",
    messageId: "deferred",
    request,
    send: async () => {
      attempts++;
      return "queued" as const;
    },
  };
  await requests.send(input);
  // Retrying before delivery completes is not suppressed by a premature completed receipt.
  await createTestMessageReceipts(directory).send(input);
  expect(attempts).toBe(2);

  // Once the queue completes delivery, retries observe the completed receipt.
  await requests.complete({
    agentId: "agent",
    messageId: "deferred",
    fingerprint: fingerprintRequest(request),
  });
  await createTestMessageReceipts(directory).send(input);
  expect(attempts).toBe(2);
});

test("inspection is scoped to the exact durable completion across restart", async () => {
  const { requests, directory } = await fixture();
  const id = { agentId: "agent", messageId: "message" };
  expect(await requests.hasCompleted(id)).toBe(false);
  await requests.send({
    ...id,
    request: { text: "one" },
    async send(beforeDispatch) {
      await beforeDispatch();
      expect(await requests.hasCompleted(id)).toBe(false);
    },
  });
  const reopened = createTestMessageReceipts(directory);
  expect(await reopened.hasCompleted(id)).toBe(true);
  expect(await reopened.hasCompleted({ ...id, agentId: "other" })).toBe(false);
  expect(await reopened.hasCompleted({ ...id, messageId: "other" })).toBe(false);
});

const DAY_MS = 24 * 60 * 60 * 1000;

function deliveringInput(messageId: string, deliveries: string[]) {
  return {
    agentId: "agent",
    messageId,
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries.push(messageId);
    },
  };
}

function lostInput(messageId: string) {
  return {
    agentId: "agent",
    messageId,
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      throw new Error("connection lost");
    },
  };
}

test("completed and pending receipt identities survive aging", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const { requests } = await fixture();
  const deliveries: string[] = [];
  await requests.send(deliveringInput("done", deliveries));
  await expect(requests.send(lostInput("lost"))).rejects.toThrow("connection lost");

  await vi.advanceTimersByTimeAsync(13 * DAY_MS);
  await requests.send(deliveringInput("done", deliveries));
  expect(deliveries).toEqual(["done"]);

  await vi.advanceTimersByTimeAsync(2 * DAY_MS);
  await requests.send(deliveringInput("done", deliveries));
  expect(deliveries).toEqual(["done"]);
  await expect(requests.send(lostInput("lost"))).rejects.toThrow("agent_request_outcome_unknown");
  requests.close();
  expect(vi.getTimerCount()).toBe(0);
});

test("imports all JSON receipt identities regardless of age", async () => {
  const { requests, directory } = await fixture();
  const legacy = path.join(directory, "agent-requests");
  await mkdir(legacy);
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  async function writeReceipt(messageId: string, state: string, ageDays: number) {
    const file = path.join(legacy, `${hash(["send", "agent", messageId])}.json`);
    const receipt = { fingerprint: fingerprintRequest({}), agentId: "agent", state };
    await writeFile(file, JSON.stringify(receipt));
    const modified = new Date(Date.now() - ageDays * DAY_MS);
    await utimes(file, modified, modified);
  }
  await writeReceipt("done", "completed", 1);
  await writeReceipt("expired", "completed", 15);
  await writeReceipt("lost", "pending", 90);

  const deliveries: string[] = [];
  await requests.send(deliveringInput("done", deliveries));
  await requests.send(deliveringInput("expired", deliveries));
  await expect(requests.send(lostInput("lost"))).rejects.toThrow("agent_request_outcome_unknown");

  expect(deliveries).toEqual([]);
  expect(await readdir(directory)).toEqual(["agent-requests.migrated"]);
});

test("receipt lookups use their index without automatic deletion", async () => {
  const { directory } = await fixture();
  const database = openTestReceiptDatabase();
  const queries: RecordedQuery[] = [];
  const requests = new MessageReceipts({
    database: recordQueries(database, queries),
    legacyDirectory: path.join(directory, "agent-requests"),
    logger: createTestLogger(),
  });
  await requests.send(deliveringInput("done", []));
  requests.close();
  expect(planFor(database, queries, "SELECT", "message_receipts")).toMatch(
    /SEARCH message_receipts USING/,
  );
  expect(queries.some((query) => /DELETE FROM message_receipts/.test(query.sql))).toBe(false);
});

test("corrupt pending receipt evidence blocks traffic and remains byte-for-byte recoverable", async () => {
  const directory = await createTempDir("receipt-corrupt-");
  const legacy = path.join(directory, "agent-requests");
  await mkdir(legacy);
  const file = path.join(legacy, "opaque.json");
  await writeFile(file, "{partial receipt");
  const daemon = startDaemon(directory);
  const deliveries: string[] = [];
  try {
    await expect(daemon.requests.send(deliveringInput("new", deliveries))).rejects.toThrow(
      "Cannot import durable receipt",
    );
    expect(deliveries).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("{partial receipt");
  } finally {
    daemon.shutDown();
  }
});

test("completion cannot overwrite a different occurrence fingerprint", async () => {
  const { requests } = await fixture();
  const input = { ...deliveringInput("same-id", []), request: { text: "original" } };
  await requests.send(input);
  await expect(
    requests.complete({
      agentId: "agent",
      messageId: "same-id",
      fingerprint: fingerprintRequest({ text: "different" }),
    }),
  ).rejects.toThrow();
  expect(
    await requests.hasCompleted({
      agentId: "agent",
      messageId: "same-id",
      fingerprint: fingerprintRequest(input.request),
    }),
  ).toBe(true);
  expect(
    await requests.hasCompleted({
      agentId: "agent",
      messageId: "same-id",
      fingerprint: fingerprintRequest({ text: "different" }),
    }),
  ).toBe(false);
});

test.each(["invalid\0fingerprint", "invalid\ud800fingerprint"])(
  "refuses non-roundtrippable completion identity without recording it: %j",
  async (fingerprint) => {
    const { requests, directory } = await fixture();
    const id = { agentId: "agent", messageId: "malformed" };
    await expect(requests.complete({ ...id, fingerprint })).rejects.toThrow("Receipt identity");
    expect(await requests.hasCompleted(id)).toBe(false);
    const valid = fingerprintRequest({ text: "retained payload" });
    await requests.complete({ ...id, fingerprint: valid });
    await expect(
      createTestMessageReceipts(directory).complete({ ...id, fingerprint: valid }),
    ).resolves.toBeUndefined();
  },
);

test("malformed legacy fingerprint blocks intake and retains exact source bytes", async () => {
  const directory = await createTempDir("receipt-identity-import-");
  const legacy = path.join(directory, "agent-requests");
  await mkdir(legacy);
  const file = path.join(legacy, "retained.json");
  const raw = JSON.stringify({ agentId: "agent", state: "pending", fingerprint: "bad\0\ud800" });
  await writeFile(file, raw);
  const daemon = startDaemon(directory);
  await expect(daemon.requests.initialize()).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe(raw);
});
