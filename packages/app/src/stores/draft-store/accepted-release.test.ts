import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { UserComposerAttachment } from "@/attachments/types";
import {
  flushDraftPersistStorageOrThrow,
  useDraftStore,
  type DraftSubmissionSnapshot,
} from "./index";

const draftKey = "agent:accepted-release";

function canonicalAttachment(): UserComposerAttachment {
  const metadata = {
    id: "attachment-1",
    mimeType: "text/plain",
    storageType: "web-indexeddb" as const,
    storageKey: "attachment-1",
    createdAt: 1,
  };
  return { kind: "pasted_text", metadata, codePointCount: 8, logicalLineCount: 1 };
}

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

async function bindAcceptedDraft(): Promise<DraftSubmissionSnapshot> {
  const store = useDraftStore.getState();
  store.saveDraftInput({
    draftKey,
    draft: { text: "accepted source", attachments: [canonicalAttachment()] },
  });
  const bound = store.bindDraftSubmissionCheckpoint({
    draftKey,
    expectedVersion: store.getDraftRevision(draftKey),
    submissionCheckpointId: "draft-occurrence:accepted",
  });
  if (!bound) throw new Error("Expected a bound accepted draft");
  await waitForDurableDraftStorage();
  return bound;
}

async function release(snapshot: DraftSubmissionSnapshot) {
  return useDraftStore.getState().releaseAcceptedDraft({
    draftKey,
    expectedVersion: snapshot.version,
    expectedDraftOccurrenceKey: snapshot.draftOccurrenceKey,
    expectedSubmissionCheckpointId: snapshot.submissionCheckpointId ?? "",
    expectedInput: snapshot.input,
  });
}

describe("releaseAcceptedDraft", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      metadataByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await flushDraftPersistStorageOrThrow().catch(() => undefined);
  });

  it("durably releases the exact consumed snapshot through the sent tombstone", async () => {
    const bound = await bindAcceptedDraft();
    const result = await release(bound);

    expect(result.status).toBe("released");
    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      lifecycle: "sent",
      input: { text: "", attachments: [] },
      submissionCheckpointId: bound.submissionCheckpointId,
      draftOccurrenceKey: bound.draftOccurrenceKey,
      version: bound.version + 1,
    });
    expect(useDraftStore.getState().textReplacementRequestByDraftKey[draftKey]).toBe(1);
  });

  it("matches equivalent rehydrated attachment properties in a different order", async () => {
    const bound = await bindAcceptedDraft();
    const attachment = bound.input.attachments[0];
    if (attachment?.kind !== "pasted_text") throw new Error("Expected the saved text attachment");
    const { kind, metadata, ...counts } = attachment;
    const result = await release({
      ...bound,
      input: { ...bound.input, attachments: [{ ...counts, metadata, kind }] },
    });
    expect(result.status).toBe("released");
  });

  it("keeps a newer user edit when the durable version no longer matches", async () => {
    const bound = await bindAcceptedDraft();
    useDraftStore.getState().editDraftText({ draftKey, text: "newer user input" });

    const result = await release(bound);

    expect(result.status).toBe("changed");
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("newer user input");
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
  });

  it("rejects a mismatched checkpoint or attachment snapshot without clearing", async () => {
    const bound = await bindAcceptedDraft();
    const wrongCheckpoint = await useDraftStore.getState().releaseAcceptedDraft({
      draftKey,
      expectedVersion: bound.version,
      expectedDraftOccurrenceKey: bound.draftOccurrenceKey,
      expectedSubmissionCheckpointId: "draft-occurrence:other",
      expectedInput: bound.input,
    });
    expect(wrongCheckpoint.status).toBe("changed");

    const wrongAttachments = await useDraftStore.getState().releaseAcceptedDraft({
      draftKey,
      expectedVersion: bound.version,
      expectedDraftOccurrenceKey: bound.draftOccurrenceKey,
      expectedSubmissionCheckpointId: bound.submissionCheckpointId ?? "",
      expectedInput: { text: bound.input.text, attachments: [] },
    });
    expect(wrongAttachments.status).toBe("changed");
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(
      "draft-occurrence:accepted",
    );
    expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toHaveLength(1);
  });

  it("does not erase a newer attachment edit made while the durable write is in flight", async () => {
    const bound = await bindAcceptedDraft();
    let resolveWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    const write = AsyncStorage.setItem.bind(AsyncStorage);
    const setItem = vi.spyOn(AsyncStorage, "setItem").mockImplementationOnce(async (key, value) => {
      await writeGate;
      await write(key, value);
    });

    const pending = release(bound);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const newerAttachment: UserComposerAttachment = {
      kind: "pasted_text",
      metadata: {
        id: "attachment-2",
        mimeType: "text/plain",
        storageType: "web-indexeddb",
        storageKey: "attachment-2",
        createdAt: 2,
      },
      codePointCount: 6,
      logicalLineCount: 1,
    };
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: bound.input.text, attachments: [newerAttachment] },
    });
    resolveWrite();
    const result = await pending;

    expect(result.status).toBe("changed");
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: bound.input.text,
      attachments: [newerAttachment],
    });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    expect(useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey).not.toBe(
      bound.draftOccurrenceKey,
    );
    expect(useDraftStore.getState().textReplacementRequestByDraftKey[draftKey]).toBeUndefined();
  });

  it("keeps a bound attempt when a resolved storage write did not land", async () => {
    const bound = await bindAcceptedDraft();
    vi.spyOn(AsyncStorage, "setItem").mockResolvedValueOnce(undefined);

    expect((await release(bound)).status).toBe("persistence_failed");
    expect(useDraftStore.getState().getDraftSubmissionSnapshot(draftKey)).toEqual(bound);
  });

  it.each(["null", "{}", '{"version":99,"state":{}}'])(
    "preserves unreadable or future envelope %s",
    async (raw) => {
      const bound = await bindAcceptedDraft();
      vi.spyOn(AsyncStorage, "getItem").mockResolvedValueOnce(raw);
      const write = vi.spyOn(AsyncStorage, "setItem");

      expect((await release(bound)).status).toBe("persistence_failed");
      expect(write).not.toHaveBeenCalled();
      expect(useDraftStore.getState().getDraftSubmissionSnapshot(draftKey)).toEqual(bound);
    },
  );

  it("reports a failed durable release without clearing the bound draft", async () => {
    const bound = await bindAcceptedDraft();
    vi.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("disk full"));

    const result = await release(bound);

    expect(result.status).toBe("persistence_failed");
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual(bound.input);
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(
      "draft-occurrence:accepted",
    );
    expect(useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey).toBe(
      bound.draftOccurrenceKey,
    );
    expect(useDraftStore.getState().textReplacementRequestByDraftKey[draftKey]).toBeUndefined();
  });
});
