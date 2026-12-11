import type { CreateWorkspaceRequestOptions } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceCreateResponse,
} from "@getpaseo/protocol/messages";
import {
  ensureCreationAttemptsHydrated,
  flushCreationAttempts,
  useCreationAttemptStore,
  type CreationAttempt,
  type CreationAttemptKind,
} from "@/stores/creation-attempt-store";

export type CreationWorkspacePayload = Pick<
  WorkspaceCreateResponse["payload"],
  "agent" | "creation" | "error" | "workspace"
>;

export interface KeyedWorkspaceCreationInput {
  serverId: string;
  /** Stable draft/screen owner. */
  ownerKey: string;
  draftId: string;
  draftOccurrenceKey: string | null;
  draftVersion?: number | null;
  submissionCheckpointId?: string | null;
  kind: CreationAttemptKind;
  launchTargetKey: string;
  authoredInputKey: string | null;
  clientMessageId?: string | null;
  worktreeSlug: string;
  terminalPrompt?: string | null;
  request: Omit<CreateWorkspaceRequestOptions, "idempotencyKey" | "onEvent">;
  createWorkspace: (options: CreateWorkspaceRequestOptions) => Promise<CreationWorkspacePayload>;
  onEvent?: (snapshot: CreationSnapshot) => void;
  createFailedMessage: string;
}

export interface KeyedWorkspaceCreationResult {
  attempt: CreationAttempt;
  workspace: NonNullable<CreationWorkspacePayload["workspace"]>;
  agent?: AgentSnapshotPayload;
}

/**
 * One daemon creation request under a durable operation key. The persisted attempt freezes the
 * wire request, so a retry after a reload resends exactly what the daemon may already have
 * accepted instead of deriving a second workspace from transient screen state.
 */
export async function runKeyedWorkspaceCreation(
  input: KeyedWorkspaceCreationInput,
): Promise<KeyedWorkspaceCreationResult> {
  await ensureCreationAttemptsHydrated();
  const attempt = useCreationAttemptStore.getState().begin({
    serverId: input.serverId,
    ownerKey: input.ownerKey,
    draftId: input.draftId,
    draftOccurrenceKey: input.draftOccurrenceKey,
    draftVersion: input.draftVersion ?? null,
    submissionCheckpointId: input.submissionCheckpointId ?? null,
    kind: input.kind,
    launchTargetKey: input.launchTargetKey,
    authoredInputKey: input.authoredInputKey,
    request: input.request as Record<string, unknown>,
    worktreeSlug: input.worktreeSlug,
    clientMessageId: input.clientMessageId ?? null,
    terminalPrompt: input.terminalPrompt ?? null,
  });
  // The daemon may dedupe a request only while the operation record is durable. Do not cross
  // this boundary until the record that names the key is on disk; a failed write means no RPC.
  await flushCreationAttempts();
  const payload = await input.createWorkspace({
    ...(attempt.request as Omit<CreateWorkspaceRequestOptions, "idempotencyKey" | "onEvent">),
    idempotencyKey: attempt.id,
    onEvent: (snapshot) => {
      useCreationAttemptStore.getState().recordSnapshot({ attemptId: attempt.id, snapshot });
      input.onEvent?.(snapshot);
    },
  });
  if (payload.creation) {
    useCreationAttemptStore
      .getState()
      .recordSnapshot({ attemptId: attempt.id, snapshot: payload.creation });
  }
  if (payload.error || !payload.workspace) {
    useCreationAttemptStore.getState().fail({
      attemptId: attempt.id,
      error: payload.error ?? input.createFailedMessage,
      unknown: payload.creation?.outcomeUnknown === true,
    });
    throw new Error(payload.error ?? input.createFailedMessage);
  }
  useCreationAttemptStore.getState().complete({
    attemptId: attempt.id,
    workspace: payload.workspace,
    agent: payload.agent ?? null,
  });
  return { attempt, workspace: payload.workspace, agent: payload.agent };
}
