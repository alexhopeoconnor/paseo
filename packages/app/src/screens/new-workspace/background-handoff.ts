import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { flushDraftPersistStorageOrThrow, useDraftStore } from "@/stores/draft-store";
import type { DraftRecord } from "@/stores/draft-store/state";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";

/**
 * The ready workspace's draft tab owns the draft once New workspace hands it off, including a
 * retry after the first agent start fails. Its metadata moves with it, like its text and setup.
 */
export function handOffDraftMetadata(input: {
  serverId: string;
  draftId: string;
  metadata: Readonly<Record<string, JsonValue>>;
}): void {
  if (Object.keys(input.metadata).length === 0) return;
  useDraftStore.getState().patchDraftMetadata({
    draftKey: buildDraftStoreKey({
      serverId: input.serverId,
      agentId: input.draftId,
      draftId: input.draftId,
    }),
    patch: { ...input.metadata },
  });
}

export interface WorkspaceDraftOwnership {
  draftOccurrenceKey: string | null;
  draftVersion: number | null;
  submissionCheckpointId: string | null;
}

interface WorkspaceDraftCleanupInput {
  draftId?: string;
  draftKey: string;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  draftContextScopeKey: string | null;
  /** A resumed operation must clear only the exact draft occurrence it originally consumed. */
  expectedOwnership?: WorkspaceDraftOwnership;
}

export function workspaceDraftOwnership(draft: DraftRecord | undefined): WorkspaceDraftOwnership {
  return {
    draftOccurrenceKey: draft?.draftOccurrenceKey ?? null,
    draftVersion: draft?.version ?? null,
    submissionCheckpointId: draft?.submissionCheckpointId ?? null,
  };
}

export function workspaceDraftOwnershipMatches(
  expected: WorkspaceDraftOwnership,
  current: WorkspaceDraftOwnership,
): boolean {
  return (
    current.draftOccurrenceKey === expected.draftOccurrenceKey &&
    (expected.draftVersion === null || current.draftVersion === expected.draftVersion) &&
    (expected.submissionCheckpointId === null ||
      current.submissionCheckpointId === expected.submissionCheckpointId)
  );
}

/** Capture ownership before workspace creation starts, not when its response arrives. */
export function captureWorkspaceDraftCleanup(input: WorkspaceDraftCleanupInput): () => void {
  const draftId = input.draftId?.trim() ?? "";
  const scopeKey = input.draftContextScopeKey ?? "";
  const draft = useDraftStore.getState().drafts[input.draftKey];
  const draftVersion = draft?.version;
  const occurrence = draft?.draftOccurrenceKey;
  const submissionCheckpointId = draft?.submissionCheckpointId;
  if (
    input.expectedOwnership &&
    !workspaceDraftOwnershipMatches(input.expectedOwnership, workspaceDraftOwnership(draft))
  ) {
    // A newer draft owns the editor now. Record late success elsewhere, but never clear it.
    return () => {};
  }
  const metadata = useDraftStore.getState().metadataByDraftKey[input.draftKey];
  const setup = useWorkspaceDraftSubmissionStore.getState().setupByDraftId[draftId];
  const attachments = useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey];

  return () => {
    // Text typed into a newer draft is published after the next paint; it is newer state too.
    useDraftStore.getState().flushDraftText(input.draftKey);
    // These stores update independently. A context-only edit does not bump the text version.
    // Any newer draft state owns the whole draft, including its unchanged context.
    const currentDraft = useDraftStore.getState().drafts[input.draftKey];
    if (
      !currentDraft ||
      currentDraft.version !== draftVersion ||
      currentDraft.draftOccurrenceKey !== occurrence ||
      currentDraft.submissionCheckpointId !== submissionCheckpointId ||
      useDraftStore.getState().metadataByDraftKey[input.draftKey] !== metadata ||
      useWorkspaceDraftSubmissionStore.getState().setupByDraftId[draftId] !== setup ||
      useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey] !== attachments
    ) {
      return;
    }
    useWorkspaceDraftSubmissionStore.getState().clearDraftSetup({ draftId });
    if (scopeKey) {
      useWorkspaceAttachmentsStore.getState().clearWorkspaceAttachments({ scopeKey });
    }
    input.clearDraft("sent");
    // A sent tombstone remains safely bound if this best-effort cleanup flush
    // fails. The durable recovery record must never become a retryable or
    // inferred draft association.
    void flushDraftPersistStorageOrThrow().catch((error) => {
      console.warn("[NewWorkspace] Failed to flush the consumed draft", error);
    });
  };
}

/**
 * The workspace draft tab normally issues create_agent once it mounts on the destination screen.
 * When the user leaves the New workspace screen before creation resolves, that tab never mounts,
 * so this path issues the request itself. The agent tab opens on its own when the workspace is
 * next visited — `reconcileTabs` auto-opens agents.
 *
 * The caller must not write a pending entry to the draft-submission or create-flow stores on this
 * path: those drive the draft tab's auto-submit, and the daemon does not dedupe create_agent by
 * clientMessageId, so a leftover entry would create a second agent when the workspace is opened.
 */
export async function createWorkspaceAgentInBackground(input: {
  clearConsumedDraft: () => void;
  createAgent: () => Promise<unknown>;
}): Promise<void> {
  await input.createAgent();
  input.clearConsumedDraft();
}
