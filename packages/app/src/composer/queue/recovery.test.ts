import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaseoAgentQueueItem } from "@getpaseo/client";
import {
  __setSubmissionRecoveryStoreForTests,
  createNativeAsyncStorageSubmissionRecoveryStore,
  type SubmissionRecoveryRecord,
} from "@/stores/workspace-draft-submission-recovery";
import { editQueuedMessage, queuedMessageToDraft } from "./actions";
import {
  cancelQueuedMessageEdit,
  confirmQueuedMessageEdit,
  retainQueuedMessageEdit,
} from "./recovery";

afterEach(() => __setSubmissionRecoveryStoreForTests(null));

const owner = { serverId: "server", agentId: "agent", workspaceId: "workspace", cwd: "/repo" };
const queued: PaseoAgentQueueItem = {
  id: "already-host-owned",
  seq: 1,
  enqueuedAt: "2026-12-27T00:00:00Z",
  sender: { kind: "user" },
  held: false,
  state: "queued",
  text: "  exact Q\n ",
  attachments: [{ type: "text", mimeType: "text/plain", text: "exact attachment\n" }],
  providerSwitch: { provider: "claude", model: "original-model" },
};

function fixture(writeError?: Error) {
  let failure = writeError;
  const values = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      if (failure) throw failure;
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
  const reopen = () =>
    createNativeAsyncStorageSubmissionRecoveryStore({ storage, storageKey: "queue-edit-test" });
  __setSubmissionRecoveryStoreForTests(reopen());
  const restored: SubmissionRecoveryRecord[] = [];
  return {
    reopen,
    restored,
    failWrites: (error: Error) => {
      failure = error;
    },
    prepareRestore: async () => {
      const pending = await retainQueuedMessageEdit(owner, queuedMessageToDraft(queued));
      return {
        restore: async (message: ReturnType<typeof queuedMessageToDraft>) => {
          restored.push(await confirmQueuedMessageEdit(pending, message));
        },
        cancel: () => cancelQueuedMessageEdit(pending),
      };
    },
  };
}

describe("durable queue Edit recovery", () => {
  it("keeps Q reviewable after confirmed withdrawal when its confirmation write fails", async () => {
    const f = fixture();
    const withdraw = vi.fn(async () => {
      f.failWrites(new Error("confirmation write failed"));
      return { withdrawn: true as const, item: queued };
    });
    await expect(
      editQueuedMessage({
        model: { withdraw },
        messageId: queued.id,
        prepareRestore: f.prepareRestore,
        alreadySending: vi.fn(),
      }),
    ).rejects.toThrow("confirmation write failed");
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(f.restored).toEqual([]);
    expect((await f.reopen().inspectOwner(owner)).records).toMatchObject([
      {
        state: "needs_review",
        originalDraft: { text: queued.text, attachments: queuedMessageToDraft(queued).attachments },
      },
    ]);
  });

  it("does not withdraw when retaining Q fails", async () => {
    const f = fixture(new Error("storage unavailable"));
    const withdraw = vi.fn(async () => ({ withdrawn: true as const, item: queued }));
    await expect(
      editQueuedMessage({
        model: { withdraw },
        messageId: queued.id,
        prepareRestore: f.prepareRestore,
        alreadySending: vi.fn(),
      }),
    ).rejects.toThrow("storage unavailable");
    expect(withdraw).not.toHaveBeenCalled();
    expect(f.restored).toEqual([]);
  });

  it("retains an ambiguous withdrawal as review-only across a fresh persistence owner", async () => {
    const f = fixture();
    const withdraw = vi.fn(async () => {
      throw new Error("lost withdrawal reply");
    });
    await expect(
      editQueuedMessage({
        model: { withdraw },
        messageId: queued.id,
        prepareRestore: f.prepareRestore,
        alreadySending: vi.fn(),
      }),
    ).rejects.toThrow("lost withdrawal reply");
    const inspection = await f.reopen().inspectOwner(owner);
    expect(inspection.records).toHaveLength(1);
    const record = inspection.records[0]!;
    expect(record).toMatchObject({
      state: "needs_review",
      lease: null,
      dispatchLease: null,
      originalDraft: { text: queued.text, attachments: queuedMessageToDraft(queued).attachments },
      submission: { providerSwitch: queuedMessageToDraft(queued).providerSwitch },
    });
    expect(record.clientMessageId).not.toBe(queued.id);
    await expect(
      f
        .reopen()
        .claimForDispatch({ id: record.id, ownerId: "fresh-owner", now: Date.now(), leaseMs: 100 }),
    ).resolves.toMatchObject({ status: "needs_review" });
    expect(f.restored).toEqual([]);
    expect(withdraw).toHaveBeenCalledTimes(1);
  });

  it("retains confirmed Q with a fresh wire identity and exact provider/attachment bytes across reopen", async () => {
    const f = fixture();
    const withdraw = vi.fn(async () => ({ withdrawn: true as const, item: queued }));
    await editQueuedMessage({
      model: { withdraw },
      messageId: queued.id,
      prepareRestore: f.prepareRestore,
      alreadySending: vi.fn(),
    });
    const inspection = await f.reopen().inspectOwner(owner);
    expect(inspection.records).toEqual(f.restored);
    expect(inspection.records).toHaveLength(1);
    expect(inspection.records[0]).toMatchObject({
      state: "queued",
      lease: null,
      dispatchLease: null,
      originalDraft: { text: queued.text, attachments: queuedMessageToDraft(queued).attachments },
      submission: { providerSwitch: queuedMessageToDraft(queued).providerSwitch },
    });
    expect(inspection.records[0]!.clientMessageId).not.toBe(queued.id);
    expect(withdraw).toHaveBeenCalledTimes(1);
  });

  it("discards only its pending snapshot when the host refuses withdrawal", async () => {
    const f = fixture();
    const alreadySending = vi.fn();
    await editQueuedMessage({
      model: { withdraw: async () => ({ withdrawn: false, reason: "already_dispatching" }) },
      messageId: queued.id,
      prepareRestore: f.prepareRestore,
      alreadySending,
    });
    expect(alreadySending).toHaveBeenCalledTimes(1);
    expect(f.restored).toEqual([]);
    expect((await f.reopen().list())[0]).toMatchObject({
      state: "retired",
      originalDraft: { text: queued.text },
    });
  });

  it("persists the authoritative withdrawn payload before retiring a different earlier snapshot", async () => {
    const f = fixture();
    const pending = await retainQueuedMessageEdit(owner, queuedMessageToDraft(queued));
    const actual = queuedMessageToDraft({ ...queued, text: "authoritative Q" });
    const confirmed = await confirmQueuedMessageEdit(pending, actual);
    expect(await f.reopen().get(confirmed.id)).toEqual(confirmed);
    expect(confirmed.originalDraft.text).toBe("authoritative Q");
    expect(await f.reopen().get(pending.id)).toMatchObject({
      state: "retired",
      originalDraft: { text: queued.text },
    });
  });
});
