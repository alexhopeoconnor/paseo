import { beforeEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import {
  applyPersistedDraftStorageUpdate,
  flushDraftPersistStorage,
  flushDraftPersistStorageOrThrow,
  useDraftStore,
} from "./index";
import { DRAFT_STORE_VERSION } from "./state";

async function waitForDurableDraftStorage(): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      await flushDraftPersistStorageOrThrow();
      return;
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  throw new Error("Draft storage did not become durable.");
}

const draftKey = "draft:metadata";

describe("a draft's plugin metadata", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      metadataByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });

  it("is there when the draft's composer mounts again", () => {
    const store = useDraftStore.getState();
    store.editDraftText({ draftKey, text: "review this" });
    store.patchDraftMetadata({ draftKey, patch: { "plugin.review": true, "plugin.tag": "a" } });
    store.patchDraftMetadata({ draftKey, patch: { "plugin.tag": null } });

    // A remount reads the store again; nothing from the unmounted composer is kept.
    const remounted = useDraftStore.getState();
    expect(remounted.getDraftInput(draftKey)?.text).toBe("review this");
    expect(remounted.metadataByDraftKey[draftKey]).toEqual({ "plugin.review": true });
  });

  it("is dropped with the prompt once the draft is sent, and not before", () => {
    const store = useDraftStore.getState();
    store.patchDraftMetadata({ draftKey, patch: { "plugin.review": true } });

    store.clearDraftInput({ draftKey, lifecycle: "abandoned" });
    expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toEqual({
      "plugin.review": true,
    });

    store.clearDraftMetadata({ draftKey });
    expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toBeUndefined();
  });
});

describe("cross-window draft storage sync", () => {
  beforeEach(async () => {
    await useDraftStore.persist.rehydrate();
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      metadataByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });

  it("skips setState on no-op storage updates and notifies mounted editors when peer text changes", () => {
    useDraftStore.setState({
      drafts: {
        agentA: {
          input: { text: "old text", attachments: [] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
      },
    });

    const listener = vi.fn();
    const unsubscribe = useDraftStore.subscribe(listener);
    try {
      const sameEnvelope = JSON.stringify({
        version: DRAFT_STORE_VERSION,
        state: {
          drafts: {
            agentA: {
              input: { text: "old text", attachments: [] },
              lifecycle: "active",
              updatedAt: 100,
              version: 1,
            },
          },
          createModalDraft: null,
        },
      });
      expect(applyPersistedDraftStorageUpdate(sameEnvelope)).toBe(false);
      expect(listener).not.toHaveBeenCalled();

      const updatedEnvelope = JSON.stringify({
        version: DRAFT_STORE_VERSION,
        state: {
          drafts: {
            agentA: {
              input: { text: "from peer window", attachments: [] },
              lifecycle: "active",
              updatedAt: 200,
              version: 2,
            },
          },
          createModalDraft: null,
        },
      });
      expect(applyPersistedDraftStorageUpdate(updatedEnvelope)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useDraftStore.getState().getDraftInput("agentA")?.text).toBe("from peer window");
      expect(useDraftStore.getState().textReplacementRequestByDraftKey.agentA).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it("writes abandoned tombstones when discarding orphaned workspace drafts so peers do not resurrect them", () => {
    const orphanKey = buildDraftStoreKey({
      serverId: "srv-1",
      agentId: "",
      draftId: "orphan-1",
    });
    useDraftStore.setState({
      drafts: {
        [orphanKey]: {
          input: { text: "stale tab draft", attachments: [] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
      },
    });

    expect(useDraftStore.getState().discardOrphanedWorkspaceDrafts(new Set())).toBe(true);
    expect(useDraftStore.getState().drafts[orphanKey]).toMatchObject({
      lifecycle: "abandoned",
      input: { text: "", attachments: [] },
    });
    // Subsequent sweeps treat the tombstone as already discarded.
    expect(useDraftStore.getState().discardOrphanedWorkspaceDrafts(new Set())).toBe(false);
  });

  it("flushes locally staged typing before merging a delayed peer storage update", () => {
    const store = useDraftStore.getState();
    useDraftStore.setState({
      drafts: {
        agentA: {
          input: { text: "hel", attachments: [] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
      },
    });

    // User types before the next paint commits the staged edit.
    store.stageDraftText({ draftKey: "agentA", text: "hello" });

    // A delayed peer update with an older timestamp arrives before paint.
    const delayedPeerUpdate = JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: {
        drafts: {
          agentA: {
            input: { text: "from peer earlier", attachments: [] },
            lifecycle: "active",
            updatedAt: Date.now() - 10_000,
            version: 2,
          },
        },
        createModalDraft: null,
      },
    });

    expect(applyPersistedDraftStorageUpdate(delayedPeerUpdate)).toBe(false);
    expect(useDraftStore.getState().getDraftInput("agentA")?.text).toBe("hello");
    expect(useDraftStore.getState().textReplacementRequestByDraftKey.agentA).toBeUndefined();
  });

  it("starts a fresh durable occurrence for an existing chat and removes its binding only", async () => {
    const key = "agent:fresh-chat";
    const store = useDraftStore.getState();
    store.saveDraftInput({
      draftKey: key,
      draft: { text: "uncertain send", attachments: [] },
    });
    const bound = store.bindDraftSubmissionCheckpoint({
      draftKey: key,
      expectedVersion: store.getDraftRevision(key),
      submissionCheckpointId: "attempt-x",
    });
    if (!bound) throw new Error("Expected a bound attempt");
    await waitForDurableDraftStorage();
    const expected = store.getDraftSubmissionRestoreSnapshot(key);

    const result = await useDraftStore.getState().startFreshDraft(expected);
    expect(result.status).toBe("started");
    if (result.status !== "started") throw new Error("Expected a fresh occurrence");
    expect(result.snapshot).toMatchObject({
      draftKey: key,
      draftOccurrenceKey: expect.any(String),
      input: { text: "", attachments: [] },
    });
    expect(result.snapshot.submissionCheckpointId).toBeUndefined();
    expect(result.snapshot.draftOccurrenceKey).not.toBe(expected.draftOccurrenceKey);
    expect(useDraftStore.getState().drafts[key]).toMatchObject({
      lifecycle: "active",
      input: { text: "", attachments: [] },
    });
    expect(useDraftStore.getState().drafts[key]?.submissionCheckpointId).toBeUndefined();
  });

  it("starts a fresh durable occurrence for an empty draft with no live record", async () => {
    const key = "agent:fresh-empty";
    await waitForDurableDraftStorage();
    const result = await useDraftStore.getState().startFreshDraft({
      draftKey: key,
      version: null,
    });
    expect(result.status).toBe("started");
    if (result.status !== "started") throw new Error("Expected a fresh occurrence");
    expect(result.snapshot).toMatchObject({
      draftKey: key,
      version: 1,
      input: { text: "", attachments: [] },
    });
    expect(result.snapshot.submissionCheckpointId).toBeUndefined();
  });

  it("does not replace a newer peer occurrence when the fresh-draft CAS loses", async () => {
    const key = "agent:fresh-race";
    const store = useDraftStore.getState();
    store.saveDraftInput({
      draftKey: key,
      draft: { text: "attempt A", attachments: [] },
    });
    const bound = store.bindDraftSubmissionCheckpoint({
      draftKey: key,
      expectedVersion: store.getDraftRevision(key),
      submissionCheckpointId: "attempt-a",
    });
    if (!bound) throw new Error("Expected a bound attempt");
    await waitForDurableDraftStorage();
    const staleExpected = store.getDraftSubmissionRestoreSnapshot(key);

    const peerEnvelope = JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: {
        drafts: {
          [key]: {
            input: { text: "peer attempt B", attachments: [] },
            lifecycle: "active",
            updatedAt: Date.now() + 1_000,
            version: 9,
            draftOccurrenceKey: "occurrence-b",
            submissionCheckpointId: "attempt-b",
          },
        },
        createModalDraft: null,
      },
    });
    expect(applyPersistedDraftStorageUpdate(peerEnvelope)).toBe(true);

    const result = await useDraftStore.getState().startFreshDraft(staleExpected);
    expect(result).toEqual({
      status: "changed",
      snapshot: expect.objectContaining({
        draftOccurrenceKey: "occurrence-b",
        submissionCheckpointId: "attempt-b",
        input: { text: "peer attempt B", attachments: [] },
      }),
    });
    expect(useDraftStore.getState().getDraftInput(key)?.text).toBe("peer attempt B");
  });

  it("reports a fresh-draft persistence failure without claiming the clear is durable", async () => {
    const key = "agent:fresh-failure";
    const store = useDraftStore.getState();
    store.saveDraftInput({
      draftKey: key,
      draft: { text: "keep me recoverable", attachments: [] },
    });
    const bound = store.bindDraftSubmissionCheckpoint({
      draftKey: key,
      expectedVersion: store.getDraftRevision(key),
      submissionCheckpointId: "attempt-failure",
    });
    if (!bound) throw new Error("Expected a bound attempt");
    await waitForDurableDraftStorage();
    const expected = store.getDraftSubmissionRestoreSnapshot(key);

    const setItem = vi.spyOn(AsyncStorage, "setItem").mockRejectedValue(new Error("disk full"));
    try {
      const result = await useDraftStore.getState().startFreshDraft(expected);
      expect(result.status).toBe("persistence_failed");
      if (result.status !== "persistence_failed") throw new Error("Expected a failed flush");
      expect(result.error).toEqual(
        expect.objectContaining({ message: expect.stringContaining("disk full") }),
      );
      // The in-memory occurrence is fresh, but success was not claimed. The
      // previous recovery attempt and its source bytes remain retained.
      expect(useDraftStore.getState().getDraftInput(key)).toEqual({
        text: "",
        attachments: [],
      });
      expect(useDraftStore.getState().drafts[key]?.draftOccurrenceKey).not.toBe(
        expected.draftOccurrenceKey,
      );
    } finally {
      setItem.mockRestore();
      await flushDraftPersistStorage();
    }
  });
});
