import {
  indexedDB as fakeIndexedDb,
  IDBDatabase as FakeIDBDatabase,
  IDBKeyRange as FakeIDBKeyRange,
} from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import type { ComposerAttachment } from "@/attachments/types";
import {
  collectRecoveryAttachmentIds,
  createIndexedDbSubmissionRecoveryStore,
  createNativeAsyncStorageSubmissionRecoveryStore,
  createSubmissionRecoveryOwnerKey,
  createSubmissionRecoveryReservation,
  createSubmissionRecoveryRecord,
  createUnavailableSubmissionRecoveryStore,
  getSubmissionRecoveryInspectionState,
  hasEquivalentOriginalDraftSnapshot,
  SubmissionRecoveryDatabaseBlockedError,
  type SubmissionRecoveryRecord,
} from "./workspace-draft-submission-recovery";

globalThis.indexedDB = fakeIndexedDb;
globalThis.IDBKeyRange = FakeIDBKeyRange;

let sequence = 0;

async function overwriteRawRecord(input: {
  databaseName: string;
  id: string;
  value: unknown;
}): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = fakeIndexedDb.open(input.databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("submissions", "readwrite");
      transaction.objectStore("submissions").put(input.value);
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("error", () => reject(transaction.error));
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  } finally {
    database.close();
  }
}

async function seedRawRecords(input: {
  databaseName: string;
  values: readonly unknown[];
}): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = fakeIndexedDb.open(input.databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(["submissions", "retained"], "readwrite");
      const store = transaction.objectStore("submissions");
      const retained = transaction.objectStore("retained");
      for (const value of input.values) {
        store.put(value);
        const record = value as Partial<SubmissionRecoveryRecord> & {
          id?: unknown;
          createdAt?: unknown;
          state?: unknown;
        };
        if (
          typeof record.id === "string" &&
          typeof record.createdAt === "number" &&
          record.state !== "settled"
        ) {
          retained.put({ id: record.id, createdAt: record.createdAt });
        }
      }
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("error", () => reject(transaction.error));
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  } finally {
    database.close();
  }
}

async function readRawRecord(input: { databaseName: string; id: string }): Promise<unknown> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = fakeIndexedDb.open(input.databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("submissions", "readonly");
      const request = transaction.objectStore("submissions").get(input.id);
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
  } finally {
    database.close();
  }
}

function createRecord(attachments: ComposerAttachment[] = []) {
  const id = `submission-${sequence++}`;
  return createSubmissionRecoveryRecord({
    id,
    clientMessageId: `client-${id}`,
    now: 100,
    submission: {
      kind: "agent_message",
      serverId: "server",
      agentId: "agent",
      workspaceId: "workspace",
      draftId: null,
      cwd: "/repo",
      text: "send this",
      attachments,
    },
    originalDraft: {
      ownerKey: "server:agent",
      text: "send this",
      attachments,
      selection: { start: 4, end: 4 },
    },
  });
}

function ownerScope(record: SubmissionRecoveryRecord) {
  return {
    serverId: record.submission.serverId,
    agentId: record.submission.agentId ?? "",
    workspaceId: record.submission.workspaceId,
    cwd: record.submission.cwd,
  };
}

describe("submission recovery store", () => {
  describe.each(["indexeddb", "native"] as const)(
    "retaining unsent checkpoints (%s)",
    (backend) => {
      function windows() {
        const name = `retain-unsent-${sequence++}`;
        const values = new Map<string, string>();
        const storage = {
          getItem: async (key: string) => values.get(key) ?? null,
          setItem: async (key: string, value: string) => {
            values.set(key, value);
          },
          removeItem: async (key: string) => {
            values.delete(key);
          },
        };
        return () =>
          backend === "indexeddb"
            ? createIndexedDbSubmissionRecoveryStore({ databaseName: name })
            : createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey: name });
      }

      it("retains a refused pre-write claim across reopen and permits only one later explicit claim", async () => {
        const reopen = windows();
        const sender = reopen();
        const original = createRecord();
        await sender.putIfAbsent(original);
        const claim = await sender.claimForDispatch({
          id: original.id,
          ownerId: "sender",
          now: 10,
          leaseMs: 100,
        });
        if (claim.status !== "acquired") throw new Error("Expected claim");
        const retained = await sender.retainUnsent({
          id: original.id,
          expectedRevision: claim.record.revision,
          expectedClientMessageId: original.clientMessageId,
          lease: claim.lease,
          errorMessage: "Blocked before transport",
          now: 11,
        });
        expect(retained).toMatchObject({
          status: "retained",
          record: {
            state: "queued",
            lease: null,
            dispatchLease: null,
            originalDraft: original.originalDraft,
            submission: original.submission,
          },
        });
        const observer = reopen();
        expect(await observer.get(original.id)).toEqual(
          retained.status === "retained" ? retained.record : null,
        );
        const claims = await Promise.all([
          sender.claimForDispatch({ id: original.id, ownerId: "retry-a", now: 12, leaseMs: 100 }),
          observer.claimForDispatch({ id: original.id, ownerId: "retry-b", now: 12, leaseMs: 100 }),
        ]);
        const statuses = [];
        for (const result of claims) statuses.push(result.status);
        expect(statuses.sort()).toEqual(["acquired", "busy"]);
      });

      it("refuses stale revisions, foreign fences and already accepted outcomes", async () => {
        const reopen = windows();
        const sender = reopen();
        const original = createRecord();
        await sender.putIfAbsent(original);
        const claim = await sender.claimForDispatch({
          id: original.id,
          ownerId: "sender",
          now: 10,
          leaseMs: 100,
        });
        if (claim.status !== "acquired") throw new Error("Expected claim");
        const input = {
          id: original.id,
          expectedRevision: claim.record.revision,
          expectedClientMessageId: original.clientMessageId,
          lease: claim.lease,
          errorMessage: "Blocked",
          now: 11,
        };
        await expect(
          sender.retainUnsent({ ...input, expectedRevision: input.expectedRevision - 1 }),
        ).resolves.toMatchObject({ status: "changed" });
        await expect(
          sender.retainUnsent({ ...input, lease: { ...claim.lease, fence: "foreign" } }),
        ).resolves.toMatchObject({ status: "changed" });
        await expect(sender.retainUnsent({ ...input, lease: null })).resolves.toMatchObject({
          status: "changed",
        });
        const accepted = await reopen().markSettled({
          id: original.id,
          lease: claim.lease,
          now: 12,
        });
        await expect(sender.retainUnsent(input)).resolves.toEqual({
          status: "changed",
          record: accepted,
        });
        expect(await reopen().get(original.id)).toEqual(accepted);
      });

      it("retains only an exact unleased review snapshot after confirmed withdrawal", async () => {
        const reopen = windows();
        const store = reopen();
        const pending: SubmissionRecoveryRecord = { ...createRecord(), state: "needs_review" };
        await store.putIfAbsent(pending);
        const input = {
          id: pending.id,
          expectedRevision: pending.revision,
          expectedClientMessageId: pending.clientMessageId,
          lease: null,
          errorMessage: "Withdrawn",
          now: 20,
        };
        await expect(
          store.retainUnsent({ ...input, expectedClientMessageId: "other" }),
        ).resolves.toMatchObject({ status: "changed" });
        await expect(store.retainUnsent(input)).resolves.toMatchObject({
          status: "retained",
          record: {
            state: "queued",
            errorMessage: "Withdrawn",
            originalDraft: pending.originalDraft,
          },
        });
        await expect(reopen().retainUnsent(input)).resolves.toMatchObject({ status: "changed" });
      });
    },
  );

  it("atomically reserves one stable identity for the same draft occurrence across tabs", async () => {
    const databaseName = `occurrence-reservation-${sequence++}`;
    const firstWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const secondWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const ownerKey = createSubmissionRecoveryOwnerKey({
      kind: "agent_message",
      serverId: "server",
      agentId: "agent",
      workspaceId: "workspace",
      draftId: null,
      cwd: "/repo",
    });
    const reservation = createSubmissionRecoveryReservation({
      ownerKey,
      draftOccurrenceKey: "occurrence-shared",
    });
    const base = createRecord();
    const first = {
      ...base,
      id: reservation.id,
      clientMessageId: reservation.clientMessageId,
      draftOccurrenceKey: "occurrence-shared",
      originalDraft: { ...base.originalDraft, ownerKey, selection: { start: 0, end: 0 } },
    };
    // Cursor position is tab-local UI state, not a different source
    // occurrence. The existing atomic record supplies the winner's snapshot.
    const second = {
      ...first,
      originalDraft: { ...first.originalDraft, selection: { start: 4, end: 4 } },
    };

    const [reservedFirst, reservedSecond] = await Promise.all([
      firstWindow.putIfAbsent(first),
      secondWindow.putIfAbsent(second),
    ]);
    expect(reservedFirst.id).toBe(reservation.id);
    expect(reservedSecond.clientMessageId).toBe(reservation.clientMessageId);
    expect(reservedSecond.originalDraft.selection).toEqual({ start: 0, end: 0 });

    const firstClaim = await firstWindow.claimForDispatch({
      id: reservation.id,
      ownerId: "tab-a",
      now: 100,
      leaseMs: 100,
    });
    expect(firstClaim.status).toBe("acquired");
    await expect(
      secondWindow.claimForDispatch({
        id: reservation.id,
        ownerId: "tab-b",
        now: 101,
        leaseMs: 100,
      }),
    ).resolves.toMatchObject({
      status: "busy",
      record: { clientMessageId: reservation.clientMessageId },
    });
  });

  it("uses distinct reservations for deliberate same-content draft occurrences", () => {
    const ownerKey = createSubmissionRecoveryOwnerKey({
      kind: "agent_message",
      serverId: "server",
      agentId: "agent",
      workspaceId: "workspace",
      draftId: null,
      cwd: "/repo",
    });
    const first = createSubmissionRecoveryReservation({
      ownerKey,
      draftOccurrenceKey: "occurrence-first",
    });
    const second = createSubmissionRecoveryReservation({
      ownerKey,
      draftOccurrenceKey: "occurrence-second",
    });
    expect(second).not.toEqual(first);
  });

  it("claims atomically across two windows and turns an expired dispatch into needs review", async () => {
    const databaseName = `submission-recovery-${sequence++}`;
    const firstWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const secondWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await firstWindow.putIfAbsent(record);

    const firstClaim = await firstWindow.claimForDispatch({
      id: record.id,
      ownerId: "window-a",
      now: 1_000,
      leaseMs: 50,
    });
    expect(firstClaim.status).toBe("acquired");

    const overlapping = await secondWindow.claimForDispatch({
      id: record.id,
      ownerId: "window-b",
      now: 1_025,
      leaseMs: 50,
    });
    expect(overlapping.status).toBe("busy");

    const stale = await secondWindow.claimForDispatch({
      id: record.id,
      ownerId: "window-b",
      now: 1_051,
      leaseMs: 50,
    });
    expect(stale).toMatchObject({ status: "needs_review", record: { state: "needs_review" } });

    // An uncertain expired send is never converted into a retryable claim.
    await expect(
      firstWindow.claimForDispatch({
        id: record.id,
        ownerId: "window-a",
        now: 1_100,
        leaseMs: 50,
      }),
    ).resolves.toMatchObject({ status: "needs_review" });
  });

  it("settles a late ACK after another window marks its expired dispatch uncertain", async () => {
    const databaseName = `late-ack-${sequence++}`;
    const sendingWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const observingWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await sendingWindow.putIfAbsent(record);
    const claim = await sendingWindow.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 100,
      leaseMs: 10,
    });
    if (claim.status !== "acquired") throw new Error("Expected send claim");

    await expect(
      observingWindow.claimForDispatch({
        id: record.id,
        ownerId: "observer",
        now: 111,
        leaseMs: 10,
      }),
    ).resolves.toMatchObject({
      status: "needs_review",
      record: { state: "needs_review", dispatchLease: claim.lease },
    });

    await expect(
      sendingWindow.markSettled({ id: record.id, lease: claim.lease, now: 120 }),
    ).resolves.toMatchObject({ state: "settled", acceptedAt: 120, dispatchLease: claim.lease });
    await expect(
      observingWindow.claimForDispatch({
        id: record.id,
        ownerId: "observer",
        now: 121,
        leaseMs: 10,
      }),
    ).resolves.toMatchObject({ status: "settled" });
  });

  it("refuses a stale inspected discard when a late ACK settles the same record", async () => {
    const databaseName = `discard-late-ack-${sequence++}`;
    const sender = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const inspector = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await sender.putIfAbsent(record);
    const claim = await sender.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 10,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");
    const uncertain = await inspector.claimForDispatch({
      id: record.id,
      ownerId: "observer",
      now: 21,
      leaseMs: 10,
    });
    if (uncertain.status !== "needs_review") throw new Error("Expected uncertain record");
    const inspected = uncertain.record;

    await expect(
      sender.markSettled({ id: record.id, lease: claim.lease, now: 22 }),
    ).resolves.toMatchObject({ state: "settled", dispatchLease: claim.lease, acceptedAt: 22 });
    await expect(
      inspector.discardInspected({
        id: inspected.id,
        expectedRevision: inspected.revision,
        expectedClientMessageId: inspected.clientMessageId,
        now: 23,
      }),
    ).resolves.toMatchObject({ status: "changed", record: { state: "settled" } });
    await expect(inspector.get(record.id)).resolves.toMatchObject({
      state: "settled",
      dispatchLease: claim.lease,
      acceptedAt: 22,
    });
  });

  it("retains a dispatch fence after attempted discard so a later ACK and reservation survive", async () => {
    const databaseName = `discard-fence-${sequence++}`;
    const sender = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const inspector = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await sender.putIfAbsent(record);
    const claim = await sender.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 10,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");
    const uncertain = await inspector.claimForDispatch({
      id: record.id,
      ownerId: "observer",
      now: 21,
      leaseMs: 10,
    });
    if (uncertain.status !== "needs_review") throw new Error("Expected uncertain record");

    await expect(
      inspector.discardInspected({
        id: uncertain.record.id,
        expectedRevision: uncertain.record.revision,
        expectedClientMessageId: uncertain.record.clientMessageId,
        now: 22,
      }),
    ).resolves.toMatchObject({ status: "changed", record: { state: "needs_review" } });
    await expect(
      sender.markSettled({ id: record.id, lease: claim.lease, now: 23 }),
    ).resolves.toMatchObject({ state: "settled", dispatchLease: claim.lease, acceptedAt: 23 });

    // A stale tab may try to reserve the same occurrence again, but the
    // retained accepted record is returned rather than recreated as queued.
    await expect(inspector.putIfAbsent(record)).resolves.toMatchObject({
      state: "settled",
      clientMessageId: record.clientMessageId,
      dispatchLease: claim.lease,
    });
  });

  it("keeps native dispatch provenance through a refused discard until a late ACK settles it", async () => {
    const values = new Map<string, string>();
    const store = createNativeAsyncStorageSubmissionRecoveryStore({
      storage: {
        getItem: async (key) => values.get(key) ?? null,
        setItem: async (key, value) => {
          values.set(key, value);
        },
        removeItem: async (key) => {
          values.delete(key);
        },
      },
      storageKey: `native-discard-fence-${sequence++}`,
    });
    const record = createRecord();
    await store.putIfAbsent(record);
    const claim = await store.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 10,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");
    const uncertain = await store.claimForDispatch({
      id: record.id,
      ownerId: "observer",
      now: 21,
      leaseMs: 10,
    });
    if (uncertain.status !== "needs_review") throw new Error("Expected uncertain record");

    await expect(
      store.discardInspected({
        id: uncertain.record.id,
        expectedRevision: uncertain.record.revision,
        expectedClientMessageId: uncertain.record.clientMessageId,
        now: 22,
      }),
    ).resolves.toMatchObject({ status: "changed", record: { dispatchLease: claim.lease } });
    await expect(
      store.markSettled({ id: record.id, lease: claim.lease, now: 23 }),
    ).resolves.toMatchObject({
      state: "settled",
      acceptedAt: 23,
      dispatchLease: claim.lease,
    });
  });

  it("only discards the exact current inspected recovery revision", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({
      databaseName: `discard-current-${sequence++}`,
    });
    const record = createRecord();
    await store.putIfAbsent(record);
    await expect(
      store.discardInspected({
        id: record.id,
        expectedRevision: record.revision,
        expectedClientMessageId: "different-client-message-id",
        now: 9,
      }),
    ).resolves.toMatchObject({ status: "changed", record: { id: record.id } });
    await expect(
      store.discardInspected({
        id: record.id,
        expectedRevision: record.revision,
        expectedClientMessageId: record.clientMessageId,
        now: 10,
      }),
    ).resolves.toEqual({ status: "removed" });
    await expect(store.get(record.id)).resolves.toMatchObject({
      id: record.id,
      state: "retired",
      retirementReason: "discard-inspected",
      retiredAt: 10,
      revision: record.revision + 1,
    });
  });

  it("does not settle a queued checkpoint without its dispatch fence", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({
      databaseName: `no-fence-${sequence++}`,
    });
    const record = createRecord();
    await store.putIfAbsent(record);

    await expect(
      store.markSettled({ id: record.id, lease: null, now: 101 }),
    ).resolves.toMatchObject({ state: "queued" });
  });

  it("only retires a queued checkpoint when it still matches the exact queue snapshot", async () => {
    const databaseName = `queued-discard-${sequence++}`;
    const editorWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const sendingWindow = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await editorWindow.putIfAbsent(record);

    const activeClaim = await sendingWindow.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 100,
    });
    if (activeClaim.status !== "acquired") throw new Error("Expected active claim");

    await expect(
      editorWindow.discardQueued({
        id: record.id,
        clientMessageId: record.clientMessageId,
        submission: { text: record.submission.text, attachments: record.submission.attachments },
      }),
    ).resolves.toMatchObject({ status: "not_queued", record: { state: "dispatching" } });
    await expect(editorWindow.get(record.id)).resolves.toMatchObject({ state: "dispatching" });

    const queuedRecord = createRecord();
    await editorWindow.putIfAbsent(queuedRecord);
    await expect(
      editorWindow.discardQueued({
        id: queuedRecord.id,
        clientMessageId: queuedRecord.clientMessageId,
        submission: {
          text: `${queuedRecord.submission.text} edited`,
          attachments: queuedRecord.submission.attachments,
        },
      }),
    ).resolves.toMatchObject({ status: "mismatch" });
    await expect(editorWindow.get(queuedRecord.id)).resolves.toMatchObject({ state: "queued" });

    await expect(
      editorWindow.discardQueued({
        id: queuedRecord.id,
        clientMessageId: queuedRecord.clientMessageId,
        submission: {
          text: queuedRecord.submission.text,
          attachments: queuedRecord.submission.attachments,
        },
      }),
    ).resolves.toEqual({ status: "removed" });
    await expect(editorWindow.get(queuedRecord.id)).resolves.toMatchObject({
      id: queuedRecord.id,
      state: "retired",
      retirementReason: "discard-queued",
      revision: queuedRecord.revision + 1,
    });
  });

  it("keeps an accepted record settled when later cleanup/review work fails", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName: `settled-${sequence++}` });
    const record = createRecord();
    await store.putIfAbsent(record);
    const claim = await store.claimForDispatch({
      id: record.id,
      ownerId: "window-a",
      now: 10,
      leaseMs: 50,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");

    await store.markSettled({ id: record.id, lease: claim.lease, now: 20 });
    const afterFailedCleanup = await store.markNeedsReview({
      id: record.id,
      lease: claim.lease,
      errorMessage: "cleanup failed",
      now: 30,
    });

    expect(afterFailedCleanup).toMatchObject({ state: "settled", acceptedAt: 20 });
  });

  it("exposes queued and expired dispatch records for inspection without claiming either", () => {
    const queued = createRecord();
    expect(getSubmissionRecoveryInspectionState(queued, 1_000)).toBe("queued");

    const dispatchLease = { ownerId: "sender", fence: "fence", expiresAt: 100 };
    const expiredDispatch = {
      ...createRecord(),
      state: "dispatching" as const,
      lease: dispatchLease,
      dispatchLease,
    };
    expect(getSubmissionRecoveryInspectionState(expiredDispatch, 101)).toBe("dispatching_unknown");
    // Classification is read-only; the fence stays available for a late ACK.
    expect(expiredDispatch.dispatchLease).toEqual(dispatchLease);
  });

  it("recognizes a settled snapshot after failed draft cleanup without blocking newer edits", async () => {
    const databaseName = `accepted-reload-${sequence++}`;
    const beforeReload = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await beforeReload.putIfAbsent(record);
    const claim = await beforeReload.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 20,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");
    await beforeReload.markSettled({ id: record.id, lease: claim.lease, now: 11 });

    // Simulate reload after the accepted send's draft-clear write failed: the
    // old source bytes remain in the draft store while this settled record
    // remains durable in IndexedDB.
    const afterReload = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const settled = await afterReload.get(record.id);
    if (!settled) throw new Error("Expected settled checkpoint after reload");
    expect(getSubmissionRecoveryInspectionState(settled)).toBe("accepted");
    expect(
      hasEquivalentOriginalDraftSnapshot(settled, {
        text: record.originalDraft.text,
        attachments: record.originalDraft.attachments,
      }),
    ).toBe(true);
    expect(
      hasEquivalentOriginalDraftSnapshot(settled, {
        text: `${record.originalDraft.text} newer edit`,
        attachments: record.originalDraft.attachments,
      }),
    ).toBe(false);
  });

  it("rejects a changed payload that attempts to reuse an existing client message id", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({
      databaseName: `immutable-${sequence++}`,
    });
    const record = createRecord();
    await store.putIfAbsent(record);

    await expect(
      store.putIfAbsent({
        ...record,
        submission: { ...record.submission, text: "edited after identity reservation" },
      }),
    ).rejects.toThrow("already reserved for different draft content");
    await expect(store.get(record.id)).resolves.toMatchObject({
      submission: { text: "send this" },
    });
  });

  it("fails closed when an existing IndexedDB identity has an unreadable record", async () => {
    const databaseName = `corrupt-${sequence++}`;
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const record = createRecord();
    await store.putIfAbsent(record);
    await overwriteRawRecord({
      databaseName,
      id: record.id,
      value: { id: record.id, schemaVersion: 999, bad: true },
    });

    await expect(store.putIfAbsent(record)).rejects.toThrow(
      "unreadable or from an unsupported schema",
    );
    await expect(
      store.claimForDispatch({
        id: record.id,
        ownerId: "window-a",
        now: 1,
        leaseMs: 10,
      }),
    ).rejects.toThrow("unreadable or from an unsupported schema");
  });

  it("does not treat unavailable browser storage as a durable in-memory checkpoint", async () => {
    const store = createUnavailableSubmissionRecoveryStore();
    await expect(store.putIfAbsent(createRecord())).rejects.toThrow("storage is unavailable");
    await expect(store.list()).rejects.toThrow("storage is unavailable");
  });

  it("uses the explicit native AsyncStorage policy durably within the native runtime", async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
    };
    const storageKey = `native-submission-recovery-${sequence++}`;
    const firstRuntime = createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey });
    const secondRuntime = createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey });
    const record = createRecord();
    await firstRuntime.putIfAbsent(record);

    await expect(secondRuntime.get(record.id)).resolves.toMatchObject({
      clientMessageId: record.clientMessageId,
      submission: { text: "send this" },
    });
  });

  it("round-trips the exact staged provider switch on a v3 recovery record", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({
      databaseName: `provider-${sequence++}`,
    });
    const providerSwitch = {
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: { reasoning: "high" },
    };
    const base = createRecord();
    const record = createSubmissionRecoveryRecord({
      id: base.id,
      clientMessageId: base.clientMessageId,
      now: 100,
      submission: base.submission,
      originalDraft: base.originalDraft,
      providerSwitch,
    });
    await store.putIfAbsent(record);

    await expect(store.get(record.id)).resolves.toMatchObject({
      schemaVersion: 3,
      submission: { providerSwitch },
    });
  });

  it("reads a v2 record without inventing a provider switch", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName: `v2-${sequence++}` });
    const base = createRecord();
    const record = {
      ...base,
      schemaVersion: 2 as const,
      draftOccurrenceKey: "legacy-v2-occurrence",
    };
    await store.putIfAbsent(record);

    const stored = await store.get(record.id);
    expect(stored).toMatchObject({
      schemaVersion: 2,
      draftOccurrenceKey: "legacy-v2-occurrence",
    });
    expect(stored?.submission.providerSwitch).toBeUndefined();
  });

  it("retains image and pasted-text bytes for queued or reviewable recovery records", () => {
    const metadata = {
      id: "text-bytes",
      mimeType: "text/plain",
      storageType: "web-indexeddb" as const,
      storageKey: "text-bytes",
      createdAt: 1,
    };
    const record = createRecord([
      { kind: "image", metadata: { ...metadata, id: "image-bytes", mimeType: "image/png" } },
      { kind: "pasted_text", metadata, codePointCount: 8_000, logicalLineCount: 1 },
    ]);

    expect(collectRecoveryAttachmentIds([record])).toEqual(new Set(["image-bytes", "text-bytes"]));
    expect(collectRecoveryAttachmentIds([{ ...record, state: "settled" }])).toEqual(new Set());
  });

  it("matches an attachment-only pasted-text draft for inspection and restore", () => {
    const metadata = {
      id: "attachment-only-text",
      mimeType: "text/plain",
      storageType: "web-indexeddb" as const,
      storageKey: "attachment-only-text",
      createdAt: 1,
    };
    const attachments: ComposerAttachment[] = [
      { kind: "pasted_text", metadata, codePointCount: 8_000, logicalLineCount: 1 },
    ];
    const base = createRecord(attachments);
    const record = {
      ...base,
      submission: { ...base.submission, text: "", attachments },
      originalDraft: {
        ownerKey: "server:agent",
        text: "",
        attachments,
        selection: { start: 0, end: 0 },
      },
    };

    expect(getSubmissionRecoveryInspectionState(record)).toBe("queued");
    expect(hasEquivalentOriginalDraftSnapshot(record, { text: "", attachments })).toBe(true);
    expect(collectRecoveryAttachmentIds([record])).toEqual(new Set([metadata.id]));
  });

  it("round-trips valid fork history alongside pasted-text attachment metadata", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName: `history-${sequence++}` });
    const history: ComposerAttachment = {
      kind: "chat_history",
      id: "fork-history",
      attachment: {
        type: "text",
        mimeType: "text/plain",
        contextKind: "chat_history",
        title: "Prior conversation",
        text: "Keep this fork context exactly.",
      },
      source: {
        serverId: "server",
        agentId: "source-agent",
        boundaryMessageId: "boundary-1",
        itemCount: 3,
      },
    };
    const pastedText: ComposerAttachment = {
      kind: "pasted_text",
      metadata: {
        id: "pasted-history-text",
        mimeType: "text/plain",
        storageType: "web-indexeddb",
        storageKey: "pasted-history-text",
        createdAt: 1,
      },
      codePointCount: 8_000,
      logicalLineCount: 1,
    };
    const record = createRecord([history, pastedText]);

    await store.putIfAbsent(record);

    await expect(store.get(record.id)).resolves.toEqual(record);
  });

  it("reads only one owner's records and isolates malformed or future records", async () => {
    const databaseName = `owner-inspection-${sequence++}`;
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const first = createRecord();
    const second = createRecord();
    const otherOwner: SubmissionRecoveryRecord = {
      ...second,
      submission: { ...second.submission, agentId: "other-agent" },
    };
    await store.putIfAbsent(first);
    await store.putIfAbsent(otherOwner);

    const future = {
      id: "future-record",
      schemaVersion: 999,
      submission: first.submission,
    };
    const malformed = {
      id: "malformed-record",
      schemaVersion: 3,
      submission: first.submission,
      bad: true,
    };
    await overwriteRawRecord({ databaseName, id: future.id, value: future });
    await overwriteRawRecord({ databaseName, id: malformed.id, value: malformed });

    const inspection = await store.inspectOwner(ownerScope(first));
    expect(inspection.records).toEqual([first]);
    expect(inspection.unreadable).toEqual(
      expect.arrayContaining([
        { id: "future-record", schemaVersion: 999, reason: "future" },
        { id: "malformed-record", schemaVersion: 3, reason: "malformed" },
      ]),
    );
    await expect(store.inspectOwner(ownerScope(otherOwner))).resolves.toEqual({
      records: [otherOwner],
      unreadable: [],
    });
    // One unreadable record must not hide unrelated history.
    await expect(store.list()).resolves.toEqual(expect.arrayContaining([first, otherOwner]));
    await expect(store.listUnreadable()).resolves.toEqual(
      expect.arrayContaining([
        { id: "future-record", schemaVersion: 999, reason: "future" },
        { id: "malformed-record", schemaVersion: 3, reason: "malformed" },
      ]),
    );
    await expect(store.get("future-record")).rejects.toThrow("unreadable or from an unsupported");
    // Quarantine is read-only: the raw stored object is still there.
    expect(await readRawRecord({ databaseName, id: "future-record" })).toEqual(future);
  });

  it("settles only the exact late receipt with a durable dispatch fence", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName: `receipt-${sequence++}` });
    const record = createRecord();
    await store.putIfAbsent(record);
    const claim = await store.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 10,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");
    const uncertain = await store.markNeedsReview({
      id: record.id,
      lease: claim.lease,
      errorMessage: "connection timed out",
      now: 21,
    });
    if (!uncertain) throw new Error("Expected retained record");

    await expect(
      store.markSettledFromReceipt({
        id: record.id,
        clientMessageId: "different-client-message-id",
        acceptanceLevel: "delivery-completed",
        now: 30,
      }),
    ).resolves.toMatchObject({ status: "mismatch", record: { state: "needs_review" } });
    await expect(
      store.markSettledFromReceipt({
        id: record.id,
        clientMessageId: record.clientMessageId,
        draftOccurrenceKey: "different-occurrence",
        acceptanceLevel: "delivery-completed",
        now: 31,
      }),
    ).resolves.toMatchObject({ status: "mismatch" });
    await expect(
      store.markSettledFromReceipt({
        id: record.id,
        clientMessageId: record.clientMessageId,
        draftOccurrenceKey: record.draftOccurrenceKey,
        acceptanceLevel: "queue-admitted",
        now: 32,
      }),
    ).resolves.toMatchObject({
      status: "settled",
      record: {
        state: "settled",
        acceptedAt: 32,
        dispatchLease: claim.lease,
        acceptanceLevel: "queue-admitted",
      },
    });

    const completed = await store.markSettledFromReceipt({
      id: record.id,
      clientMessageId: record.clientMessageId,
      draftOccurrenceKey: record.draftOccurrenceKey,
      acceptanceLevel: "delivery-completed",
      now: 42,
    });
    expect(completed).toMatchObject({
      status: "settled",
      record: { acceptedAt: 32, updatedAt: 42, acceptanceLevel: "delivery-completed" },
    });
    await expect(
      store.markSettledFromReceipt({
        id: record.id,
        clientMessageId: record.clientMessageId,
        draftOccurrenceKey: record.draftOccurrenceKey,
        acceptanceLevel: "queue-admitted",
        now: 43,
      }),
    ).resolves.toEqual(completed);

    const queued = createRecord();
    await store.putIfAbsent(queued);
    await expect(
      store.markSettledFromReceipt({
        id: queued.id,
        clientMessageId: queued.clientMessageId,
        acceptanceLevel: "delivery-completed",
        now: 33,
      }),
    ).resolves.toMatchObject({ status: "not-dispatched", record: { state: "queued" } });

    const delivered = createRecord();
    await store.putIfAbsent(delivered);
    const deliveryClaim = await store.claimForDispatch({
      id: delivered.id,
      ownerId: "sender",
      now: 40,
      leaseMs: 10,
    });
    if (deliveryClaim.status !== "acquired") throw new Error("Expected delivery claim");
    await expect(
      store.markSettledFromReceipt({
        id: delivered.id,
        clientMessageId: delivered.clientMessageId,
        acceptanceLevel: "delivery-completed",
        now: 50,
      }),
    ).resolves.toMatchObject({
      status: "settled",
      record: { state: "settled", acceptanceLevel: "delivery-completed" },
    });
  });

  it("dismisses a reminder without changing delivery state or deleting its evidence", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName: `dismiss-${sequence++}` });
    const record = createRecord();
    await store.putIfAbsent(record);
    const dismissed = await store.dismiss({
      id: record.id,
      expectedRevision: record.revision,
      expectedClientMessageId: record.clientMessageId,
      now: 300,
    });
    expect(dismissed).toMatchObject({
      status: "dismissed",
      record: { state: "queued", dismissedAt: 300, revision: record.revision + 1 },
    });
    await expect(
      store.dismiss({
        id: record.id,
        expectedRevision: record.revision,
        expectedClientMessageId: record.clientMessageId,
        now: 301,
      }),
    ).resolves.toMatchObject({ status: "changed" });
    await expect(store.get(record.id)).resolves.toMatchObject({
      state: "queued",
      dismissedAt: 300,
      revision: record.revision + 1,
    });
    const inspection = await store.inspectOwner(ownerScope(record));
    expect(inspection.records).toEqual([
      expect.objectContaining({ id: record.id, dismissedAt: 300 }),
    ]);
  });

  it("retires a proved pre-write attempt with its exact revision and lease", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({
      databaseName: `pre-write-${sequence++}`,
    });
    const record = createRecord();
    await store.putIfAbsent(record);
    const claim = await store.claimForDispatch({
      id: record.id,
      ownerId: "sender",
      now: 10,
      leaseMs: 100,
    });
    if (claim.status !== "acquired") throw new Error("Expected claim");

    await expect(
      store.retireBeforeWrite({
        id: record.id,
        expectedRevision: record.revision,
        expectedClientMessageId: record.clientMessageId,
        lease: claim.lease,
        now: 11,
      }),
    ).resolves.toMatchObject({ status: "changed", record: { state: "dispatching" } });
    await expect(
      store.retireBeforeWrite({
        id: record.id,
        expectedRevision: claim.record.revision,
        expectedClientMessageId: record.clientMessageId,
        lease: { ...claim.lease, fence: "other-fence" },
        now: 12,
      }),
    ).resolves.toMatchObject({ status: "changed", record: { state: "dispatching" } });
    await expect(
      store.retireBeforeWrite({
        id: record.id,
        expectedRevision: claim.record.revision,
        expectedClientMessageId: record.clientMessageId,
        lease: claim.lease,
        now: 13,
      }),
    ).resolves.toMatchObject({
      status: "retired",
      record: {
        state: "retired",
        retirementReason: "pre-write",
        retiredAt: 13,
        dispatchLease: claim.lease,
      },
    });
    await expect(
      store.claimForDispatch({
        id: record.id,
        ownerId: "sender",
        now: 14,
        leaseMs: 100,
      }),
    ).resolves.toMatchObject({ status: "retired" });
    await expect(store.putIfAbsent(record)).resolves.toMatchObject({
      state: "retired",
      retirementReason: "pre-write",
    });
    await expect(
      store.markSettledFromReceipt({
        id: record.id,
        clientMessageId: record.clientMessageId,
        acceptanceLevel: "delivery-completed",
        now: 15,
      }),
    ).resolves.toMatchObject({ status: "not-dispatched", record: { state: "retired" } });
  });

  it("pages retained records and skips settled history", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName: `pages-${sequence++}` });
    const retained = [createRecord(), createRecord(), createRecord()];
    const settled = [createRecord(), createRecord()];
    for (const record of retained) await store.putIfAbsent(record);
    for (const record of settled) {
      await store.putIfAbsent(record);
      const claim = await store.claimForDispatch({
        id: record.id,
        ownerId: "sender",
        now: 10,
        leaseMs: 10,
      });
      if (claim.status !== "acquired") throw new Error("Expected claim");
      await store.markSettled({ id: record.id, lease: claim.lease, now: 20 });
    }

    const firstPage = await store.listRetainedPage({ limit: 2 });
    expect(firstPage.records).toHaveLength(2);
    expect(firstPage.nextAfterId).toEqual(expect.any(String));
    const secondPage = await store.listRetainedPage({
      afterId: firstPage.nextAfterId ?? undefined,
      limit: 2,
    });
    expect(secondPage.records).toHaveLength(1);
    expect(secondPage.nextAfterId).toBeNull();
    expect([...firstPage.records, ...secondPage.records]).toEqual(expect.arrayContaining(retained));
    expect([...firstPage.records, ...secondPage.records]).toHaveLength(3);
  });

  it("keeps retired tombstone attachments pinned while settled history is released", () => {
    const record = createRecord([
      {
        kind: "image",
        metadata: {
          id: "retired-image",
          mimeType: "image/png",
          storageType: "web-indexeddb",
          storageKey: "retired-image",
          createdAt: 1,
        },
      },
    ]);
    const retired: SubmissionRecoveryRecord = {
      ...record,
      state: "retired",
      retiredAt: 20,
      retirementReason: "discard-inspected",
    };
    expect(getSubmissionRecoveryInspectionState(retired)).toBeNull();
    expect(collectRecoveryAttachmentIds([retired])).toEqual(new Set(["retired-image"]));
    expect(collectRecoveryAttachmentIds([{ ...retired, state: "settled" }])).toEqual(new Set());
  });

  it("migrates the native monolithic document into isolated per-record storage", async () => {
    const storageKey = `native-migration-${sequence++}`;
    const values = new Map<string, string>();
    const valid = createRecord();
    const future = {
      id: "native-future",
      schemaVersion: 99,
      submission: valid.submission,
    };
    const malformed = {
      id: "native-malformed",
      schemaVersion: 3,
      submission: valid.submission,
      bad: true,
    };
    values.set(
      storageKey,
      JSON.stringify({ schemaVersion: 1, records: [valid, future, malformed] }),
    );
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
    };
    const store = createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey });

    await expect(store.list()).resolves.toEqual([valid]);
    await expect(store.listUnreadable()).resolves.toEqual(
      expect.arrayContaining([
        { id: "native-future", schemaVersion: 99, reason: "future" },
        { id: "native-malformed", schemaVersion: 3, reason: "malformed" },
      ]),
    );
    const inspection = await store.inspectOwner(ownerScope(valid));
    expect(inspection.records).toEqual([valid]);
    expect(inspection.unreadable).toHaveLength(2);
    expect(values.has(storageKey)).toBe(false);
    expect(values.has(`${storageKey}:record:${encodeURIComponent(valid.id)}`)).toBe(true);
    expect(values.get(`${storageKey}:record:${encodeURIComponent("native-future")}`)).toBe(
      JSON.stringify(future),
    );
    await expect(store.get("native-future")).rejects.toThrow("unreadable or from an unsupported");
  });

  it("rebuilds native indexes from record keys after an interrupted index write", async () => {
    const storageKey = `native-index-repair-${sequence++}`;
    const values = new Map<string, string>();
    const record = createRecord();
    values.set(`${storageKey}:record:${encodeURIComponent(record.id)}`, JSON.stringify(record));
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
      getAllKeys: async () => [...values.keys()],
    };
    const store = createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey });

    await expect(store.list()).resolves.toEqual([record]);
    await expect(store.inspectOwner(ownerScope(record))).resolves.toEqual({
      records: [record],
      unreadable: [],
    });
    expect(JSON.parse(values.get(`${storageKey}:index:all`) ?? "[]")).toEqual([record.id]);
  });

  it("bounds native owner reads to that owner's record keys", async () => {
    const storageKey = `native-owner-read-${sequence++}`;
    const values = new Map<string, string>();
    let recordReads = 0;
    const storage = {
      getItem: async (key: string) => {
        if (key.startsWith(`${storageKey}:record:`)) recordReads += 1;
        return values.get(key) ?? null;
      },
      setItem: async (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
    };
    const store = createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey });
    const first = createRecord();
    const sameServerOtherAgent: SubmissionRecoveryRecord = {
      ...createRecord(),
      submission: { ...first.submission, agentId: "another-agent" },
    };
    await store.putIfAbsent(first);
    await store.putIfAbsent(sameServerOtherAgent);

    recordReads = 0;
    const inspection = await store.inspectOwner(ownerScope(first));
    expect(inspection.records).toEqual([first]);
    expect(recordReads).toBe(1);
  });

  it("bounds owner inspection on 2,000 settled records and keeps exact bound history addressable", async () => {
    const databaseName = `settled-bounds-${sequence++}`;
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    await store.list();
    const values: SubmissionRecoveryRecord[] = [];
    for (let index = 0; index < 2_000; index += 1) {
      const base = createRecord();
      values.push({
        ...base,
        id: `settled-${index}`,
        clientMessageId: `settled-client-${index}`,
        state: "settled",
        acceptedAt: 100,
      });
    }
    const active = createRecord();
    values.push(active);
    await seedRawRecords({ databaseName, values });

    const scope = ownerScope(active);
    const bounded = await store.inspectOwner(scope);
    expect(bounded.records).toEqual([active]);
    expect(bounded.records.length).toBe(1);
    const settled = values[0]!;
    const withBound = await store.inspectOwner(scope, { includeIds: [settled.id] });
    expect(withBound.records).toEqual(expect.arrayContaining([settled, active]));
    expect(withBound.records).toHaveLength(2);
    // The normal inspection returns only the live attempt, not 2,000 settled payloads.
    expect(JSON.stringify(bounded.records).length).toBeLessThan(
      JSON.stringify(values).length / 100,
    );
    const retained = await store.listRetainedPage({ limit: 50 });
    expect(retained.records).toEqual([active]);
    expect(retained.nextAfterId).toBeNull();
  });

  it("shares a blocked v2 upgrade and recovers when the old window closes", async () => {
    const databaseName = `blocked-upgrade-${sequence++}`;
    const original = createRecord();
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = fakeIndexedDb.open(databaseName, 2);
      request.addEventListener("upgradeneeded", () => {
        request.result.createObjectStore("submissions", { keyPath: "id" }).put(original);
      });
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const open = vi.spyOn(fakeIndexedDb, "open");
    try {
      await expect(store.inspectOwner(ownerScope(original))).rejects.toThrow(/blocked/i);
      const next = createRecord();
      const retries = Promise.allSettled([store.listUnreadable(), store.putIfAbsent(next)]);
      expect(open).toHaveBeenCalledTimes(1);
      for (const result of await retries) {
        expect(result).toMatchObject({
          status: "rejected",
          reason: expect.any(SubmissionRecoveryDatabaseBlockedError),
        });
      }
      const [upgrade] = open.mock.results;
      if (upgrade?.type !== "return") throw new Error("Expected the pending upgrade request");
      const request = upgrade.value;
      const upgraded = new Promise<void>((resolve, reject) => {
        request.addEventListener("success", () => resolve());
        request.addEventListener("error", () => reject(request.error));
      });
      legacy.close();
      await upgraded;
      expect((await store.inspectOwner(ownerScope(original))).records).toEqual([original]);
      await expect(store.putIfAbsent(next)).resolves.toEqual(next);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      legacy.close();
      open.mockRestore();
    }
  });

  it("shares a cold inventory failure and retries the inventory once for concurrent readers", async () => {
    const store = createIndexedDbSubmissionRecoveryStore({
      databaseName: `inventory-${sequence++}`,
    });
    const record = createRecord();
    await store.putIfAbsent(record);
    const transactions = vi.spyOn(FakeIDBDatabase.prototype, "transaction");
    const read = () =>
      Promise.allSettled([store.listUnreadable(), store.inspectOwner(ownerScope(record))]);
    try {
      const error = new DOMException("Inventory transaction failed", "AbortError");
      transactions.mockImplementationOnce(() => {
        throw error;
      });
      expect(await read()).toEqual([
        { status: "rejected", reason: error },
        { status: "rejected", reason: error },
      ]);
      expect(await read()).toEqual([
        { status: "fulfilled", value: [] },
        { status: "fulfilled", value: { records: [record], unreadable: [] } },
      ]);
      await store.listUnreadable();
      expect(transactions.mock.calls.filter(([, mode]) => mode === "readwrite")).toHaveLength(2);
    } finally {
      transactions.mockRestore();
    }
  });

  it("closes on a version change and retries a failed older-version reopen", async () => {
    const databaseName = `versionchange-${sequence++}`;
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    await store.list();
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = fakeIndexedDb.open(databaseName, 5);
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    upgraded.close();
    // The open listener closed the cached v4 handle. A later operation must
    // attempt a fresh open and fail with a retryable version error rather than
    // reuse a dead or blocked connection.
    await expect(store.list()).rejects.toBeInstanceOf(Error);
    await expect(store.list()).rejects.toBeInstanceOf(Error);
  });

  it("keeps owner-scoped inspection bounded on a 2,000-record IndexedDB fixture", async () => {
    const databaseName = `large-${sequence++}`;
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    await store.list();
    const values: SubmissionRecoveryRecord[] = [];
    for (let index = 0; index < 2_000; index += 1) {
      const base = createRecord();
      values.push({
        ...base,
        id: `large-${index}`,
        clientMessageId: `large-client-${index}`,
        submission: {
          ...base.submission,
          agentId: index < 2 ? "owner-agent" : "other-agent",
        },
      });
    }
    await seedRawRecords({ databaseName, values });

    const inspection = await store.inspectOwner({
      serverId: "server",
      agentId: "owner-agent",
      workspaceId: "workspace",
      cwd: "/repo",
    });
    expect(inspection.records).toHaveLength(2);
    expect(inspection.unreadable).toEqual([]);
    const page = await store.listRetainedPage({ limit: 50 });
    expect(page.records).toHaveLength(50);
    expect(page.nextAfterId).toEqual(expect.any(String));
    const all = await store.list();
    expect(all).toHaveLength(2_000);
  });
});
