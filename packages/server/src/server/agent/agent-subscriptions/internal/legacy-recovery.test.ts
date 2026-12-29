import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase, type WriteSql } from "../../../database/index.js";
import { MessageReceipts, messageReceiptsSchema } from "../../../message-receipts/index.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
} from "../../agent-messages/index.js";
import { createAgentSubscriptions } from "../index.js";
import {
  agentSubscriptionsSchema,
  createSqliteAgentSubscriptionStore,
  migrateLegacyFinishSubscriptions,
} from "./sqlite-store.js";

const logger = createTestLogger();
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function fixture(records: unknown = []) {
  const dir = await createTempDir("legacy-finish-recovery-", { cleanup: "manual" });
  cleanup.push(() => removeTempDir(dir));
  const file = join(dir, "finish-subscriptions.json");
  await writeFile(file, JSON.stringify(records));
  function open() {
    const db = openDaemonDatabase({
      path: join(dir, "paseo.db"),
      modules: [agentSubscriptionsSchema],
      logger,
    });
    cleanup.push(() => {
      try {
        db.close();
      } catch {
        /* a reopen test already closed it */
      }
    });
    return { db, store: createSqliteAgentSubscriptionStore(db) };
  }
  return { dir, file, open, ...open() };
}

const ordinary = {
  id: "legacy-parent",
  callerAgentId: "parent",
  childAgentId: "child",
  requireParentOwnership: true,
};
const oneShot = {
  id: "legacy-message",
  callerAgentId: "caller",
  childAgentId: "child",
  messageId: "original-message",
  followingSince: "2026-12-20T00:00:00.000Z",
  extra: { retained: true },
};

test("preserves message-specific IDs and exact bytes, with explicit resolution across reopen", async () => {
  const h = await fixture([
    ordinary,
    oneShot,
    { ...oneShot, id: "another-follow", messageId: "another-message" },
  ]);
  const original = await readFile(h.file);
  const input = { paseoHome: h.dir, serverId: "local", store: h.store, logger };
  expect(await migrateLegacyFinishSubscriptions(input)).toBe(1);
  expect(await h.store.list()).toEqual([
    expect.objectContaining({ id: ordinary.id, subscriberAgentId: "parent" }),
  ]);
  const ledger = await h.store.legacyRecovery!.list();
  const recovered = ledger.find((entry) => entry.legacyId === oneShot.id)!;
  expect(recovered).toMatchObject({
    state: "needs_review",
    reason: "message_turn_not_recorded",
    record: oneShot,
  });
  expect(ledger.filter((entry) => entry.state === "needs_review")).toHaveLength(2);
  expect(await readFile(h.file)).toEqual(original);
  expect(Buffer.from((await h.store.legacyRecovery!.sources())[0].bytes)).toEqual(original);
  const resolution = {
    recoveryId: recovered.recoveryId,
    outcome: "finished" as const,
    evidence: "operator verified original-message / turn-original",
  };
  await h.store.legacyRecovery!.resolve(resolution);
  h.db.close();
  const reopened = h.open();
  expect(await migrateLegacyFinishSubscriptions({ ...input, store: reopened.store })).toBe(0);
  expect(await reopened.store.legacyRecovery!.list()).toContainEqual(
    expect.objectContaining({
      legacyId: oneShot.id,
      state: "resolved",
      record: oneShot,
      resolution: { outcome: "finished", evidence: resolution.evidence },
    }),
  );
  await reopened.store.legacyRecovery!.resolve(resolution);
  await expect(
    reopened.store.legacyRecovery!.resolve({ ...resolution, outcome: "failed" }),
  ).rejects.toThrow("not awaiting resolution");
  expect(await reopened.store.get("caller", "child", null)).toBeNull();
});

test("rolls back a migration interrupted between records and imports original IDs once on retry", async () => {
  const h = await fixture([ordinary, { ...ordinary, id: "second", childAgentId: "second-child" }]);
  const interrupted: DaemonDatabase = {
    read: (fn) => h.db.read(fn),
    close: () => h.db.close(),
    write: (fn) =>
      h.db.write((sql) => {
        const proxy: WriteSql = {
          ...sql,
          run(statement, ...params) {
            if (
              statement.startsWith("INSERT INTO agent_subscriptions_legacy_records") &&
              params[2] === 1
            )
              throw new Error("interrupted import");
            return sql.run(statement, ...params);
          },
        };
        return fn(proxy);
      }),
  };
  await expect(
    migrateLegacyFinishSubscriptions({
      paseoHome: h.dir,
      serverId: "local",
      store: createSqliteAgentSubscriptionStore(interrupted),
      logger,
    }),
  ).rejects.toThrow("interrupted import");
  expect(await h.store.list()).toEqual([]);
  expect(await h.store.legacyRecovery!.sources()).toEqual([]);
  h.db.close();
  const reopened = h.open();
  expect(
    await migrateLegacyFinishSubscriptions({
      paseoHome: h.dir,
      serverId: "local",
      store: reopened.store,
      logger,
    }),
  ).toBe(2);
  expect((await reopened.store.list()).map((record) => record.id).sort()).toEqual([
    "legacy-parent",
    "second",
  ]);
});

test("a crash after durable notice admission retries its original notice ID, never the worker task", async () => {
  const h = await fixture([{ ...oneShot, undeliveredReason: "archived" }]);
  const notices = new Set<string>();
  const admission = vi.fn(async (notice: { notificationId: string }) => {
    notices.add(notice.notificationId);
    return "enqueued" as const;
  });
  const recovery = h.store.legacyRecovery!;
  const crashingStore = {
    ...h.store,
    legacyRecovery: {
      ...recovery,
      acknowledgeNotice: async () => {
        throw new Error("crash before journal acknowledgement");
      },
    },
  };
  await expect(
    migrateLegacyFinishSubscriptions({
      paseoHome: h.dir,
      serverId: "local",
      store: crashingStore,
      logger,
      onLegacyUndelivered: admission,
    }),
  ).rejects.toThrow("before journal acknowledgement");
  expect((await recovery.list())[0].state).toBe("notice_pending");
  h.db.close();
  const reopened = h.open();
  const input = {
    paseoHome: h.dir,
    serverId: "local",
    store: reopened.store,
    logger,
    onLegacyUndelivered: admission,
  };
  await migrateLegacyFinishSubscriptions(input);
  await migrateLegacyFinishSubscriptions(input);
  expect(admission).toHaveBeenCalledTimes(2);
  expect([...notices]).toEqual(["undelivered:child:original-message"]);
  expect((await reopened.store.legacyRecovery!.list())[0]).toMatchObject({
    legacyId: oneShot.id,
    state: "resolved",
    record: { undeliveredReason: "archived" },
    resolution: { outcome: "enqueued" },
  });
  expect(await reopened.store.list()).toEqual([]);
});

test.each([
  Buffer.from("{bad json"),
  Buffer.from([0xff, 0xfe, 0x00]),
  Buffer.from('{"not":"an array"}'),
])(
  "preserves malformed source bytes and records the parse failure without rewriting them",
  async (bytes) => {
    const h = await fixture();
    await writeFile(h.file, bytes);
    expect(
      await migrateLegacyFinishSubscriptions({
        paseoHome: h.dir,
        serverId: "local",
        store: h.store,
        logger,
      }),
    ).toBe(0);
    expect(await readFile(h.file)).toEqual(bytes);
    const [source] = await h.store.legacyRecovery!.sources();
    expect(Buffer.from(source.bytes)).toEqual(bytes);
    expect(source.error).toEqual(expect.any(String));
    expect(await h.store.list()).toEqual([]);
  },
);

test("keeps invalid rows and text-loss identifiers explicit while importing independently valid rows", async () => {
  const invalid = { ...ordinary, id: "nul\0identifier" };
  const h = await fixture([ordinary, { id: "missing-address" }, invalid]);
  expect(
    await migrateLegacyFinishSubscriptions({
      paseoHome: h.dir,
      serverId: "local",
      store: h.store,
      logger,
    }),
  ).toBe(1);
  const rows = await h.store.legacyRecovery!.list();
  expect(rows.filter((row) => row.state === "invalid")).toHaveLength(2);
  expect(rows.map((row) => row.record)).toEqual([ordinary, { id: "missing-address" }, invalid]);
  expect(await readFile(h.file, "utf8")).toBe(
    JSON.stringify([ordinary, { id: "missing-address" }, invalid]),
  );
});

test("never resets a modern edge's settled identity or resurrects an intentionally removed subscription", async () => {
  const h = await fixture([ordinary]);
  const modern = await h.store.upsert({
    subscriberAgentId: "parent",
    targetAgentId: "child",
    targetServerId: null,
    boundToParent: false,
    lastNotifiedTurnId: "already-reported",
  });
  const input = { paseoHome: h.dir, serverId: "local", store: h.store, logger };
  expect(await migrateLegacyFinishSubscriptions(input)).toBe(0);
  expect(await h.store.get("parent", "child", null)).toMatchObject({
    id: modern.id,
    boundToParent: false,
    lastNotifiedTurnId: "already-reported",
  });
  expect((await h.store.legacyRecovery!.list())[0]).toMatchObject({
    legacyId: ordinary.id,
    subscriptionId: modern.id,
    reason: "existing_edge",
  });
  await h.store.remove(modern.id);
  await migrateLegacyFinishSubscriptions(input);
  expect(await h.store.list()).toEqual([]);
});

test("reformatting or reordering a repaired source preserves prior decisions and cannot resurrect removed edges", async () => {
  const h = await fixture([ordinary, oneShot]);
  const input = { paseoHome: h.dir, serverId: "local", store: h.store, logger };
  await migrateLegacyFinishSubscriptions(input);
  const follow = (await h.store.legacyRecovery!.list()).find((row) => row.legacyId === oneShot.id)!;
  await h.store.legacyRecovery!.resolve({
    recoveryId: follow.recoveryId,
    outcome: "not_needed",
    evidence: "original caller explicitly closed this follow",
  });
  await h.store.remove(ordinary.id);
  const reordered = {
    extra: oneShot.extra,
    followingSince: oneShot.followingSince,
    messageId: oneShot.messageId,
    childAgentId: oneShot.childAgentId,
    callerAgentId: oneShot.callerAgentId,
    id: oneShot.id,
  };
  await writeFile(
    h.file,
    JSON.stringify([reordered, ordinary, { invalid: "repair still required" }], null, 2),
  );
  expect(await migrateLegacyFinishSubscriptions(input)).toBe(0);
  expect(await h.store.list()).toEqual([]);
  const copies = (await h.store.legacyRecovery!.list()).filter(
    (row) => row.legacyId === oneShot.id,
  );
  expect(copies).toHaveLength(2);
  expect(copies.every((row) => row.state === "resolved")).toBe(true);
  expect(await h.store.legacyRecovery!.sources()).toHaveLength(2);
});

test("upgrades a version-one subscription database without changing its settled progress", async () => {
  const dir = await createTempDir("legacy-finish-v1-", { cleanup: "manual" });
  cleanup.push(() => removeTempDir(dir));
  const path = join(dir, "paseo.db");
  const old = openDaemonDatabase({
    path,
    modules: [
      { ...agentSubscriptionsSchema, migrations: agentSubscriptionsSchema.migrations.slice(0, 1) },
    ],
    logger,
  });
  const prior = await createSqliteAgentSubscriptionStore(old).upsert({
    subscriberAgentId: "parent",
    targetAgentId: "child",
    targetServerId: null,
    boundToParent: false,
    lastNotifiedTurnId: "finished-before-upgrade",
  });
  old.close();
  const database = openDaemonDatabase({ path, modules: [agentSubscriptionsSchema], logger });
  cleanup.push(() => database.close());
  const store = createSqliteAgentSubscriptionStore(database);
  await writeFile(join(dir, "finish-subscriptions.json"), JSON.stringify([ordinary, oneShot]));
  await migrateLegacyFinishSubscriptions({ paseoHome: dir, serverId: "local", store, logger });
  expect(await store.get("parent", "child", null)).toMatchObject({
    id: prior.id,
    boundToParent: false,
    lastNotifiedTurnId: "finished-before-upgrade",
  });
  expect(await store.legacyRecovery!.list()).toContainEqual(
    expect.objectContaining({ legacyId: oneShot.id, state: "needs_review" }),
  );
});

test("preserves duplicate original IDs that address different edges for explicit review", async () => {
  const h = await fixture([ordinary, { ...ordinary, childAgentId: "different-child" }]);
  await migrateLegacyFinishSubscriptions({
    paseoHome: h.dir,
    serverId: "local",
    store: h.store,
    logger,
  });
  expect(await h.store.list()).toHaveLength(1);
  expect(await h.store.legacyRecovery!.list()).toContainEqual(
    expect.objectContaining({
      legacyId: ordinary.id,
      state: "needs_review",
      reason: "legacy_id_conflict",
      record: { ...ordinary, childAgentId: "different-child" },
    }),
  );
});

test("recovers one-shots previously skipped into .migrated without replacing either source file", async () => {
  const h = await fixture([ordinary]);
  const archived = Buffer.from(JSON.stringify([oneShot]));
  await writeFile(h.file + ".migrated", archived);
  await migrateLegacyFinishSubscriptions({
    paseoHome: h.dir,
    serverId: "local",
    store: h.store,
    logger,
  });
  expect(await readFile(h.file + ".migrated")).toEqual(archived);
  expect(await readFile(h.file, "utf8")).toBe(JSON.stringify([ordinary]));
  expect(await h.store.legacyRecovery!.sources()).toHaveLength(2);
  expect(await h.store.legacyRecovery!.list()).toContainEqual(
    expect.objectContaining({ legacyId: oneShot.id, state: "needs_review" }),
  );
});

test("a known undelivered outcome stays pending without a receiver and records inactive-caller resolution", async () => {
  const h = await fixture([{ ...ordinary, undeliveredReason: "deleted" }]);
  const input = { paseoHome: h.dir, serverId: "local", store: h.store, logger };
  await migrateLegacyFinishSubscriptions(input);
  expect((await h.store.legacyRecovery!.list())[0].state).toBe("notice_pending");
  const callback = vi.fn(async () => "caller_inactive" as const);
  await migrateLegacyFinishSubscriptions({ ...input, onLegacyUndelivered: callback });
  await migrateLegacyFinishSubscriptions({ ...input, onLegacyUndelivered: callback });
  expect(callback).toHaveBeenCalledTimes(1);
  expect(callback).toHaveBeenCalledWith(
    expect.objectContaining({
      legacyId: ordinary.id,
      notificationId: "legacy-finish:legacy-parent:undelivered:deleted",
      reason: "deleted",
    }),
  );
  expect((await h.store.legacyRecovery!.list())[0]).toMatchObject({
    state: "resolved",
    record: { undeliveredReason: "deleted" },
    resolution: { outcome: "caller_inactive" },
  });
});

test("subscription startup exposes and resolves a preserved one-shot without observation, enqueue or task resend", async () => {
  const h = await fixture([oneShot]);
  const enqueue = vi.fn();
  const open = vi.fn();
  const service = createAgentSubscriptions({
    store: h.store,
    paseoHome: h.dir,
    serverId: "local",
    logger,
    messages: () => ({
      enqueue,
      hasPending: () => false,
      onEnqueued: () => () => {},
      onChange: () => () => {},
    }),
    callerIsActive: async () => true,
    open,
    hasLocalRootWork: () => false,
    wasTurnTriggeredOnlyByNotificationFrom: () => false,
    getLocalTargetInfo: async () => null,
  });
  cleanup.push(() => service.close());
  await service.start();
  const [follow] = await service.listLegacyFollows();
  expect(follow.record).toEqual(oneShot);
  await expect(
    service.resolveLegacyFollow({
      recoveryId: follow.recoveryId,
      outcome: "not_needed",
      evidence: " ",
    }),
  ).rejects.toThrow("requires evidence");
  await service.resolveLegacyFollow({
    recoveryId: follow.recoveryId,
    outcome: "not_needed",
    evidence: "operator retained the original receipt; no further notice requested",
  });
  expect((await service.listLegacyFollows())[0].state).toBe("resolved");
  expect(service.awaitedCount("caller")).toBe(0);
  expect(open).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

test.each([false, true])(
  "a delivered legacy notice cannot replay after a lost journal acknowledgement (v2 owner: %s)",
  async (existing) => {
    const h = await fixture([{ ...oneShot, undeliveredReason: "archived" }]);
    const noticeId = "undelivered:child:original-message";
    const sent: string[] = [];
    const errors: unknown[] = [];
    const open = async (crash: boolean) => {
      const database = openDaemonDatabase({
        path: join(h.dir, "delivery.db"),
        modules: [messageReceiptsSchema, agentMessageQueueSchema],
        logger,
      });
      const receipts = new MessageReceipts({
        database,
        legacyDirectory: join(h.dir, "receipts"),
        logger,
      });
      await receipts.initialize();
      const store = createSqliteAgentMessageQueueStore(database);
      if (existing && crash) {
        await store.enqueue({
          id: noticeId,
          recipientId: "caller",
          enqueuedAt: oneShot.followingSince,
          text: "The earlier daemon already queued this notice",
          source: {
            kind: "agent-notification",
            event: "closed",
            agentId: "child",
            serverId: "local",
          },
          attachments: [],
          unarchive: false,
          clearPendingPermissions: false,
          held: false,
          urgency: "steer",
        });
      }
      const timers = new Set<() => void>();
      const delivery = createAgentMessageDelivery({
        store,
        schedule: (_delay, callback) => {
          timers.add(callback);
          return () => {
            timers.delete(callback);
          };
        },
        dispatch: async (batch) => {
          if (!batch.admit()) throw new Error("Invalid notice admission");
          sent.push(...batch.messageIds);
          return "turn_started";
        },
        onDelivered: async ({ recipientId, id, fingerprint }) => {
          if (!fingerprint) throw new Error("Missing notice fingerprint");
          await receipts.complete({ agentId: recipientId, messageId: id, fingerprint });
        },
        onError: (error) => errors.push(error),
      });
      const service = createAgentSubscriptions({
        store: crash
          ? {
              ...h.store,
              legacyRecovery: {
                ...h.store.legacyRecovery!,
                acknowledgeNotice: async () => {
                  throw new Error("lost journal acknowledgement");
                },
              },
            }
          : h.store,
        receipts: () => receipts,
        messages: () => delivery,
        callerIsActive: async () => true,
        paseoHome: h.dir,
        serverId: "local",
        logger,
        open: vi.fn(),
        hasLocalRootWork: () => false,
        wasTurnTriggeredOnlyByNotificationFrom: () => false,
        getLocalTargetInfo: async () => null,
      });
      try {
        await delivery.start();
        if (crash) await expect(service.start()).rejects.toThrow("lost journal acknowledgement");
        else await service.start();
        for (const callback of timers) callback();
        await delivery.runInOrder("caller", async () => {});
        expect(await store.listAll()).toEqual([]);
        expect(await receipts.hasCompleted({ agentId: "caller", messageId: noticeId })).toBe(true);
      } finally {
        await service.close();
        await delivery.close();
        receipts.close();
        database.close();
      }
    };
    await open(true);
    expect((await h.store.legacyRecovery!.list())[0].state).toBe("notice_pending");
    await open(false);
    expect((await h.store.legacyRecovery!.list())[0].state).toBe("resolved");
    expect(sent).toEqual([noticeId]);
    expect(errors).toEqual([]);
  },
);

test("initialization imports both sources once without touching producers or observers", async () => {
  const h = await fixture([ordinary, oneShot]);
  const migrated = join(h.dir, "finish-subscriptions.json.migrated");
  await writeFile(migrated, JSON.stringify([{ ...oneShot, undeliveredReason: "deleted" }]));
  const unexpected = vi.fn((): never => {
    throw new Error("producer accessed during import");
  });
  const service = createAgentSubscriptions({
    store: h.store,
    paseoHome: h.dir,
    serverId: "local",
    logger,
    messages: unexpected,
    receipts: unexpected,
    callerIsActive: unexpected,
    open: unexpected,
    hasLocalRootWork: unexpected,
    wasTurnTriggeredOnlyByNotificationFrom: unexpected,
    getLocalTargetInfo: unexpected,
  });
  cleanup.push(() => service.close());
  const importSource = vi.spyOn(h.store.legacyRecovery!, "importSource");
  await Promise.all([service.initialize(), service.initialize()]);
  await service.initialize();
  expect(importSource).toHaveBeenCalledTimes(2);
  expect((await h.store.legacyRecovery!.sources()).map((s) => s.sourceName).sort()).toEqual([
    "finish-subscriptions.json",
    "finish-subscriptions.json.migrated",
  ]);
  expect((await service.listLegacyFollows()).map((entry) => entry.state).sort()).toEqual([
    "needs_review",
    "notice_pending",
    "subscription",
  ]);
  expect(unexpected).not.toHaveBeenCalled();
});
