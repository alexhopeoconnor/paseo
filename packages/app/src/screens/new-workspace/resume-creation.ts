import type { CreateWorkspaceRequestOptions } from "@getpaseo/client/internal/daemon-client";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import { normalizeWorkspaceDescriptor, type WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  flushCreationAttempts,
  useCreationAttemptStore,
  type CreationAttempt,
} from "@/stores/creation-attempt-store";
import { runKeyedWorkspaceCreation, type CreationWorkspacePayload } from "./creation-attempt";
import { runCreateTerminalWorkspace } from "../new-workspace-terminal";

export interface ResumeCreationHost {
  serverId: string;
  draftId: string;
  worktreeSlug: string;
  profiles: readonly TerminalProfile[];
  createWorkspace: (options: CreateWorkspaceRequestOptions) => Promise<CreationWorkspacePayload>;
  createTerminal: Parameters<typeof runCreateTerminalWorkspace>[0]["createTerminal"];
  sendTerminalInput: Parameters<typeof runCreateTerminalWorkspace>[0]["sendTerminalInput"];
  mergeWorkspace: (workspace: WorkspaceDescriptor) => void;
  clearDraft: () => void;
  /** Late completion may record the original workspace without stealing a fresh occurrence. */
  ownsCurrentDraft?: () => boolean;
  navigate: (input: { serverId: string; workspaceId: string; target?: WorkspaceTabTarget }) => void;
  createFailedMessage: string;
}

function attemptSourceDirectory(attempt: CreationAttempt): string {
  const source = attempt.request.source as
    | { kind?: string; path?: string; cwd?: string }
    | undefined;
  return source?.kind === "directory" ? (source.path ?? "") : (source?.cwd ?? "");
}

function attemptTerminalProfile(
  attempt: CreationAttempt,
  profiles: readonly TerminalProfile[],
): TerminalProfile | null {
  if (!attempt.launchTargetKey.startsWith("terminal:")) return null;
  const profileId = attempt.launchTargetKey.slice("terminal:".length);
  if (profileId === "blank") return null;
  const profile = profiles.find((candidate) => candidate.id === profileId);
  if (!profile) {
    throw new Error("The terminal profile for this creation is no longer available.");
  }
  return profile;
}

async function resumeTerminalCreation(
  attempt: CreationAttempt,
  workspace: WorkspaceDescriptor,
  host: ResumeCreationHost,
): Promise<void> {
  const profile = attemptTerminalProfile(attempt, host.profiles);
  await runCreateTerminalWorkspace({
    cwd: attemptSourceDirectory(attempt),
    prompt: attempt.terminalPrompt ?? "",
    profile,
    profileName: profile?.name,
    ensureWorkspace: async () => ({ workspace, creationAttemptId: attempt.id }),
    createTerminal: host.createTerminal,
    sendTerminalInput: host.sendTerminalInput,
    serverId: attempt.serverId,
    draftId: attempt.draftId ?? host.draftId,
    worktreeSlug: attempt.worktreeSlug ?? host.worktreeSlug,
    navigate: (serverId, workspaceId, target) => host.navigate({ serverId, workspaceId, target }),
  });
}

/**
 * Replays one persisted creation under its original key and finishes the screen's real success
 * path. The daemon's keyed receipt decides whether this observes, joins or replays the operation.
 */
export async function resumePersistedCreation(
  attempt: CreationAttempt,
  host: ResumeCreationHost,
): Promise<void> {
  const result = await runKeyedWorkspaceCreation({
    serverId: attempt.serverId,
    ownerKey: attempt.ownerKey,
    draftId: attempt.draftId ?? host.draftId,
    draftOccurrenceKey: attempt.draftOccurrenceKey,
    draftVersion: attempt.draftVersion,
    submissionCheckpointId: attempt.submissionCheckpointId,
    kind: attempt.kind,
    launchTargetKey: attempt.launchTargetKey,
    authoredInputKey: attempt.authoredInputKey,
    clientMessageId: attempt.clientMessageId,
    worktreeSlug: attempt.worktreeSlug ?? host.worktreeSlug,
    terminalPrompt: attempt.terminalPrompt,
    request: attempt.request as Omit<CreateWorkspaceRequestOptions, "idempotencyKey" | "onEvent">,
    createWorkspace: host.createWorkspace,
    createFailedMessage: host.createFailedMessage,
  });
  const workspace = normalizeWorkspaceDescriptor(result.workspace);
  host.mergeWorkspace(workspace);
  const ownsCurrentDraft = () => host.ownsCurrentDraft?.() ?? true;

  if (attempt.kind === "terminal") {
    // Terminal creation has no consumed chat/empty draft. A newer /new draft stays untouched.
    await resumeTerminalCreation(attempt, workspace, {
      ...host,
      navigate: (input) => {
        if (ownsCurrentDraft()) host.navigate(input);
      },
    });
    return;
  }

  const canHandoff = ownsCurrentDraft();
  if (attempt.kind === "chat") {
    if (!result.agent) throw new Error("Workspace creation returned no agent");
    if (canHandoff) {
      host.navigate({
        serverId: attempt.serverId,
        workspaceId: workspace.id,
        target: { kind: "agent", agentId: result.agent.id },
      });
    }
  } else if (canHandoff) {
    host.navigate({ serverId: attempt.serverId, workspaceId: workspace.id });
  }
  if (canHandoff) host.clearDraft();
  useCreationAttemptStore.getState().consume(attempt.id);
  await flushCreationAttempts();
}
