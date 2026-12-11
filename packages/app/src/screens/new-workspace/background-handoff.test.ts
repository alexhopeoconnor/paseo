import { beforeEach, describe, expect, it } from "vitest";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useDraftStore } from "@/stores/draft-store";
import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import {
  captureWorkspaceDraftCleanup,
  createWorkspaceAgentInBackground,
} from "./background-handoff";

const DRAFT_ID = "draft_1";
const DRAFT_KEY = "new-workspace";
const SCOPE_KEY = "draft:draft_1";

function saveDraft(text: string) {
  useDraftStore
    .getState()
    .saveDraftInput({ draftKey: DRAFT_KEY, draft: { text, attachments: [] } });
}

function bindDraftCheckpoint() {
  const store = useDraftStore.getState();
  const snapshot = store.getDraftSubmissionSnapshot(DRAFT_KEY);
  if (!snapshot) throw new Error("Expected an active draft snapshot");
  const bound = store.bindDraftSubmissionCheckpoint({
    draftKey: DRAFT_KEY,
    expectedVersion: snapshot.version,
    submissionCheckpointId: "checkpoint-1",
  });
  if (!bound) throw new Error("Expected to bind the draft checkpoint");
}

function draftText(): string | undefined {
  return useDraftStore.getState().drafts[DRAFT_KEY]?.input.text;
}

function captureCleanup() {
  return captureWorkspaceDraftCleanup({
    draftId: DRAFT_ID,
    draftKey: DRAFT_KEY,
    clearDraft: (lifecycle) =>
      useDraftStore.getState().clearDraftInput({ draftKey: DRAFT_KEY, lifecycle }),
    draftContextScopeKey: SCOPE_KEY,
  });
}

function run(createAgent: () => Promise<unknown>, clearConsumedDraft = captureCleanup()) {
  return createWorkspaceAgentInBackground({ createAgent, clearConsumedDraft });
}

beforeEach(() => {
  useDraftStore.setState({ drafts: {}, metadataByDraftKey: {} });
  useWorkspaceDraftSubmissionStore.setState({ pendingByDraftId: {}, setupByDraftId: {} });
  useCreateFlowStore.setState({ pendingByDraftId: {} });
  useWorkspaceAttachmentsStore.setState({ attachmentsByScope: { [SCOPE_KEY]: [] } });
  saveDraft("do the thing");
  bindDraftCheckpoint();
});

describe("createWorkspaceAgentInBackground", () => {
  it("preserves context added to a newer draft without editing its text", async () => {
    await run(async () => {
      useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
        scopeKey: SCOPE_KEY,
        attachment: {
          kind: "chat_history",
          id: "fork-context",
          attachment: {
            type: "text",
            mimeType: "text/plain",
            contextKind: "chat_history",
            title: "Chat history",
            text: "Preserve this context",
          },
          source: { serverId: "local", agentId: "agent-1" },
        },
      });
      useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
        draftId: DRAFT_ID,
        setup: {
          cwd: "/work/new-repo",
          provider: "codex",
          modeId: null,
          model: null,
          thinkingOptionId: null,
          providerOptions: {},
        },
      });
    });
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
    expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID]?.setup.cwd).toBe(
      "/work/new-repo",
    );
  });

  it("keeps the draft when its metadata changed after the submission captured ownership", async () => {
    const clearConsumedDraft = captureCleanup();
    useDraftStore.getState().patchDraftMetadata({
      draftKey: DRAFT_KEY,
      patch: { pluginSelection: "changed" },
    });

    await run(async () => {}, clearConsumedDraft);

    expect(draftText()).toBe("do the thing");
    expect(useDraftStore.getState().metadataByDraftKey[DRAFT_KEY]).toEqual({
      pluginSelection: "changed",
    });
  });

  it("keeps a newer draft when resuming an operation that consumed an older occurrence", async () => {
    const consumed = useDraftStore.getState().getDraftSubmissionSnapshot(DRAFT_KEY);
    if (!consumed) throw new Error("Expected an active draft snapshot");
    saveDraft("newer draft while creation was pending");
    useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
      draftId: DRAFT_ID,
      setup: {
        cwd: "/work/newer",
        provider: "codex",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: {},
      },
    });
    useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
      scopeKey: SCOPE_KEY,
      attachment: {
        kind: "chat_history",
        id: "newer-context",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "Newer context",
          text: "Keep this context",
        },
        source: { serverId: "local", agentId: "agent-1" },
      },
    });
    const cleanup = captureWorkspaceDraftCleanup({
      draftId: DRAFT_ID,
      draftKey: DRAFT_KEY,
      clearDraft: (lifecycle) =>
        useDraftStore.getState().clearDraftInput({ draftKey: DRAFT_KEY, lifecycle }),
      draftContextScopeKey: SCOPE_KEY,
      expectedOwnership: {
        draftOccurrenceKey: consumed.draftOccurrenceKey,
        draftVersion: consumed.version,
        submissionCheckpointId: consumed.submissionCheckpointId ?? null,
      },
    });

    await run(async () => {}, cleanup);

    expect(draftText()).toBe("newer draft while creation was pending");
    expect(useDraftStore.getState().drafts[DRAFT_KEY]?.lifecycle).toBe("active");
    expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID]?.setup.cwd).toBe(
      "/work/newer",
    );
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
  });

  it("creates one agent and clears the consumed draft setup, attachments and input", async () => {
    let calls = 0;
    useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
      draftId: DRAFT_ID,
      setup: {
        cwd: "/work/repo",
        provider: "claude",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: {},
      },
    });

    await run(async () => {
      calls += 1;
    });

    expect(calls).toBe(1);
    expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId).toEqual({});
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toBeUndefined();
    expect(draftText()).toBe("");
    expect(useDraftStore.getState().drafts[DRAFT_KEY]?.submissionCheckpointId).toBe("checkpoint-1");
  });

  it("preserves context changed while workspace creation was pending", async () => {
    const clearConsumedDraft = captureCleanup();
    useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
      scopeKey: SCOPE_KEY,
      attachment: {
        kind: "chat_history",
        id: "fork-context",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "Chat history",
          text: "Preserve this context",
        },
        source: { serverId: "local", agentId: "agent-1" },
      },
    });
    await run(async () => undefined, clearConsumedDraft);
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
    expect(draftText()).toBe("do the thing");
  });

  it("leaves no pending submission behind, so no draft tab can create a second agent", async () => {
    await run(async () => undefined);

    expect(useWorkspaceDraftSubmissionStore.getState().pendingByDraftId).toEqual({});
    expect(useCreateFlowStore.getState().pendingByDraftId).toEqual({});
  });

  it("rethrows a failed creation and keeps the prompt for retry", async () => {
    const failure = new Error("daemon exploded");

    await expect(
      run(async () => {
        throw failure;
      }),
    ).rejects.toThrow(failure);

    expect(draftText()).toBe("do the thing");
  });

  it("keeps a prompt typed into the shared draft while creation was in flight", async () => {
    await run(async () => {
      saveDraft("a different idea");
    });

    expect(draftText()).toBe("a different idea");
  });
  it("keeps text typed while workspace creation was pending that has not been published yet", () => {
    const clearConsumedDraft = captureCleanup();
    useDraftStore.getState().stageDraftText({ draftKey: DRAFT_KEY, text: "Keep this newer draft" });

    // Creation completes before the staged text is published after the next paint.
    clearConsumedDraft();
    useDraftStore.getState().flushDraftText(DRAFT_KEY);

    expect(draftText()).toBe("Keep this newer draft");
  });

  it("keeps a newer draft written while workspace creation was pending", async () => {
    useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
      scopeKey: SCOPE_KEY,
      attachment: {
        kind: "chat_history",
        id: "fork-context",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "Chat history",
          text: "Preserve this context",
        },
        source: { serverId: "local", agentId: "agent-1" },
      },
    });
    const clearConsumedDraft = captureCleanup();
    saveDraft("a newer workspace idea");
    await run(async () => undefined, clearConsumedDraft);
    expect(draftText()).toBe("a newer workspace idea");
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
  });
});
