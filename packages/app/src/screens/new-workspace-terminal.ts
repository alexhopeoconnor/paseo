import type { normalizeWorkspaceDescriptor } from "@/stores/session-store";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  profileTakesPrompt,
  substitutePrompt,
  type SubstitutableCommand,
} from "@getpaseo/protocol/terminal-profiles";
import {
  flushCreationAttempts,
  useCreationAttemptStore,
  type CreationAttempt,
} from "@/stores/creation-attempt-store";

export interface CreatedTerminal {
  terminalId: string;
}

export interface CreateTerminalWorkspaceInput {
  cwd: string;
  prompt: string;
  /** The selected profile's command/args, or null for the default shell. */
  profile: SubstitutableCommand | null;
  /** Terminal tab name: the profile's display name, or undefined for shell. */
  profileName: string | undefined;
  ensureWorkspace: (input: {
    cwd: string;
    prompt: string;
    attachments: AgentAttachment[];
    withInitialAgent: boolean;
    kind: "terminal";
    draftId: string;
    worktreeSlug?: string;
    terminalPrompt: string;
    draftOccurrenceKey: null;
    clientMessageId: null;
  }) => Promise<{
    workspace: ReturnType<typeof normalizeWorkspaceDescriptor>;
    creationAttemptId?: string;
  }>;
  createTerminal: (input: {
    workspaceDirectory: string;
    workspaceId: string;
    name?: string;
    command?: string;
    args?: string[];
  }) => Promise<CreatedTerminal>;
  /** Types text into a live terminal. Used for the shell path, where the typed command is a command, not argv. */
  sendTerminalInput: (terminalId: string, data: string) => void;
  serverId: string;
  draftId: string;
  worktreeSlug?: string;
  navigate: (serverId: string, workspaceId: string, target: WorkspaceTabTarget) => void;
}

type TerminalRecovery =
  | { kind: "created"; terminalId: string }
  | { kind: "unknown" }
  | { kind: "create" };

function terminalRecovery(attempt: CreationAttempt | undefined): TerminalRecovery {
  if (attempt?.milestones.terminalId) {
    return { kind: "created", terminalId: attempt.milestones.terminalId };
  }
  if (attempt?.milestones.terminalCreationStarted) return { kind: "unknown" };
  return { kind: "create" };
}

function namingPromptFor(profile: SubstitutableCommand | null, prompt: string): string {
  return profile && !profileTakesPrompt(profile) ? "" : prompt;
}

function terminalCommand(
  profile: SubstitutableCommand | null,
  prompt: string,
): { command?: string; args?: string[] } {
  if (!profile) return {};
  const resolved = substitutePrompt(profile, prompt);
  return { command: resolved.command, args: resolved.args };
}

function needsShellInput(
  attempt: CreationAttempt | undefined,
  profile: SubstitutableCommand | null,
  prompt: string,
): boolean {
  if (profile) return false;
  if (!prompt.trim()) return false;
  return attempt?.milestones.terminalInputSent !== true;
}

async function checkpoint(
  attemptId: string | undefined,
  record: (attemptId: string) => void,
): Promise<void> {
  if (!attemptId) return;
  record(attemptId);
  await flushCreationAttempts();
}

async function consumeAttempt(attemptId: string | undefined): Promise<void> {
  if (!attemptId) return;
  useCreationAttemptStore.getState().consume(attemptId);
  await flushCreationAttempts();
}

export async function runCreateTerminalWorkspace(
  input: CreateTerminalWorkspaceInput,
): Promise<void> {
  const {
    cwd,
    prompt,
    profile,
    profileName,
    ensureWorkspace,
    createTerminal,
    sendTerminalInput,
    serverId,
    draftId,
    navigate,
  } = input;
  // Seeds the generated workspace title and branch name. `withInitialAgent`
  // stays false, so this hands the daemon something to name the workspace after
  // without creating a chat agent. Worth passing even for a blank terminal,
  // where the text is a command: a branch called `npm-run-dev` beats a random
  // slug.
  const ensured = await ensureWorkspace({
    cwd,
    prompt: namingPromptFor(profile, prompt),
    attachments: [],
    withInitialAgent: false,
    kind: "terminal",
    draftId,
    worktreeSlug: input.worktreeSlug,
    terminalPrompt: prompt,
    draftOccurrenceKey: null,
    clientMessageId: null,
  });
  const ensuredWorkspace = ensured.workspace;
  const attemptId = ensured.creationAttemptId;
  const attempt = attemptId ? useCreationAttemptStore.getState().attempts[attemptId] : undefined;
  // A reload loses the composer's terminal text, but the frozen operation kept it.
  const effectivePrompt = attempt?.terminalPrompt ?? prompt;
  const recovery = terminalRecovery(attempt);
  if (recovery.kind === "created") {
    // Terminal creation already succeeded. Reattach; never create a second terminal or repeat input.
    navigate(serverId, ensuredWorkspace.id, {
      kind: "terminal",
      terminalId: recovery.terminalId,
    });
    await consumeAttempt(attemptId);
    return;
  }
  if (recovery.kind === "unknown") {
    throw new Error(
      "Terminal creation has an unknown outcome. Review the previous attempt before launching another terminal.",
    );
  }

  // The request must not be resent after a crash, so persist the boundary first.
  await checkpoint(attemptId, (id) =>
    useCreationAttemptStore.getState().recordTerminalCreationStarted(id),
  );
  let createdTerminal: CreatedTerminal;
  try {
    createdTerminal = await createTerminal({
      workspaceDirectory: ensuredWorkspace.workspaceDirectory,
      workspaceId: ensuredWorkspace.id,
      name: profileName,
      ...terminalCommand(profile, effectivePrompt),
    });
  } catch (error) {
    await checkpoint(attemptId, (id) =>
      useCreationAttemptStore.getState().fail({
        attemptId: id,
        error: error instanceof Error ? error.message : String(error),
        unknown: true,
      }),
    );
    throw error;
  }
  await checkpoint(attemptId, (id) =>
    useCreationAttemptStore.getState().recordTerminalCreated({
      attemptId: id,
      terminalId: createdTerminal.terminalId,
    }),
  );

  // A profile's prompt is argv, substituted into command/args above. A blank
  // terminal has no argv to substitute into, so the typed text is a command and
  // has to reach the shell the way any command does: typed at its prompt. That
  // also means the user's own shell parses it, which is the only thing that
  // gets quoting, pipes, and globs right on every platform.
  if (needsShellInput(attempt, profile, effectivePrompt)) {
    // Record before typing: a crash after the bytes cross the socket must not repeat them.
    await checkpoint(attemptId, (id) =>
      useCreationAttemptStore.getState().recordTerminalInputSent(id),
    );
    sendTerminalInput(createdTerminal.terminalId, `${effectivePrompt.trim()}\r`);
  }

  navigate(serverId, ensuredWorkspace.id, {
    kind: "terminal",
    terminalId: createdTerminal.terminalId,
  });
  // The terminal effect finished. A later launch is a new operation, not a replay of this one.
  await consumeAttempt(attemptId);
}
