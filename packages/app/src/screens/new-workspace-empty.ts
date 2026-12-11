import type { normalizeWorkspaceDescriptor } from "@/stores/session-store";
import type { MessagePayload } from "@/composer/types";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

export function isEmptyWorkspaceSubmission(payload: MessagePayload): boolean {
  return !payload.text.trim() && payload.attachments.length === 0;
}

export interface CreateEmptyWorkspaceInput {
  payload: MessagePayload;
  ensureWorkspace: (input: {
    cwd: string;
    prompt: string;
    attachments: AgentAttachment[];
    withInitialAgent: boolean;
    kind: "empty-workspace";
    draftId: string;
    worktreeSlug?: string;
    draftOccurrenceKey: string | null;
    clientMessageId?: string | null;
  }) => Promise<{
    workspace: ReturnType<typeof normalizeWorkspaceDescriptor>;
    creationAttemptId?: string;
  }>;
  serverId: string;
  draftId: string;
  worktreeSlug: string;
  draftOccurrenceKey: string | null;
  clientMessageId?: string | null;
  navigate: (serverId: string, workspaceId: string) => void;
}

export async function runCreateEmptyWorkspace(
  input: CreateEmptyWorkspaceInput,
): Promise<{ creationAttemptId?: string }> {
  const {
    payload,
    ensureWorkspace,
    serverId,
    draftId,
    worktreeSlug,
    draftOccurrenceKey,
    clientMessageId,
    navigate,
  } = input;
  const ensured = await ensureWorkspace({
    cwd: payload.cwd,
    prompt: "",
    attachments: [],
    withInitialAgent: false,
    kind: "empty-workspace",
    draftId,
    worktreeSlug,
    draftOccurrenceKey,
    clientMessageId,
  });
  navigate(serverId, ensured.workspace.id);
  return { creationAttemptId: ensured.creationAttemptId };
}
