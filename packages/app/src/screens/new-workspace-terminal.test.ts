import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreationAttemptStore } from "@/stores/creation-attempt-store";
import {
  runCreateTerminalWorkspace,
  type CreateTerminalWorkspaceInput,
} from "./new-workspace-terminal";

function createRecordingNavigate() {
  const recorded: Array<{ serverId: string; workspaceId: string; target: unknown }> = [];
  return {
    recorded,
    navigate: (serverId: string, workspaceId: string, target: unknown) => {
      recorded.push({ serverId, workspaceId, target });
    },
  };
}

function workspaceResult(id = "workspace-123") {
  return { workspace: { id, workspaceDirectory: `/repo/${id}` } };
}

function terminalInput(
  overrides: Partial<CreateTerminalWorkspaceInput> = {},
): CreateTerminalWorkspaceInput {
  return {
    cwd: "/repo",
    prompt: "fix the bug",
    profile: { command: "claude", args: ["{{{prompt}}}"] },
    profileName: "Claude Code",
    ensureWorkspace: vi.fn().mockResolvedValue(workspaceResult()),
    createTerminal: vi.fn().mockResolvedValue({ terminalId: "term-1" }),
    sendTerminalInput: vi.fn(),
    serverId: "server-abc",
    draftId: "draft-1",
    worktreeSlug: "clever-fox",
    navigate: vi.fn(),
    ...overrides,
  };
}

function expectEnsureWorkspaceCall(
  ensureWorkspace: ReturnType<typeof vi.fn>,
  expected: { prompt?: string; terminalPrompt?: string },
) {
  expect(ensureWorkspace).toHaveBeenCalledWith({
    cwd: "/repo",
    prompt: expected.prompt ?? "fix the bug",
    attachments: [],
    withInitialAgent: false,
    kind: "terminal",
    draftId: "draft-1",
    worktreeSlug: "clever-fox",
    terminalPrompt: expected.terminalPrompt ?? expected.prompt ?? "fix the bug",
    draftOccurrenceKey: null,
    clientMessageId: null,
  });
}

beforeEach(() => {
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
});

describe("runCreateTerminalWorkspace", () => {
  it("creates the workspace without a chat agent, substitutes the prompt into the profile, and navigates to the terminal tab", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult());
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-1" });
    const sendTerminalInput = vi.fn();
    const { navigate, recorded } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({ ensureWorkspace, createTerminal, sendTerminalInput, navigate }),
    );

    // Seeds the generated title and branch name without creating a chat agent.
    expectEnsureWorkspaceCall(ensureWorkspace, {});
    expect(createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/workspace-123",
      workspaceId: "workspace-123",
      name: "Claude Code",
      command: "claude",
      args: ["fix the bug"],
    });
    expect(recorded).toEqual([
      {
        serverId: "server-abc",
        workspaceId: "workspace-123",
        target: { kind: "terminal", terminalId: "term-1" },
      },
    ]);
  });

  it("drops a sentinel-only arg when the prompt is empty, so a bare command still launches", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-1"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-2" });
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "",
        ensureWorkspace,
        createTerminal,
        sendTerminalInput: vi.fn(),
        navigate,
      }),
    );

    expect(createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/ws-1",
      workspaceId: "ws-1",
      name: "Claude Code",
      command: "claude",
      args: [],
    });
  });

  it("does not seed workspace naming from a hidden draft for a launch-only profile", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-1"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-2" });
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "hidden draft from the previous profile",
        profile: { command: "npm", args: ["run", "dev"] },
        profileName: "Dev server",
        ensureWorkspace,
        createTerminal,
        sendTerminalInput: vi.fn(),
        navigate,
      }),
    );

    expectEnsureWorkspaceCall(ensureWorkspace, {
      prompt: "",
      terminalPrompt: "hidden draft from the previous profile",
    });
    expect(createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/ws-1",
      workspaceId: "ws-1",
      name: "Dev server",
      command: "npm",
      args: ["run", "dev"],
    });
  });

  it("does not type into the terminal when a profile took the prompt as argv", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-9"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-9" });
    const sendTerminalInput = vi.fn();
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({ ensureWorkspace, createTerminal, sendTerminalInput, navigate }),
    );

    expect(sendTerminalInput).not.toHaveBeenCalled();
  });

  it("seeds workspace naming from a blank terminal's command too", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-7"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-7" });
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "npm run dev",
        profile: null,
        profileName: undefined,
        ensureWorkspace,
        createTerminal,
        sendTerminalInput: vi.fn(),
        navigate,
      }),
    );

    expectEnsureWorkspaceCall(ensureWorkspace, { prompt: "npm run dev" });
  });

  it("types the command into the shell, with a carriage return, for a blank terminal", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-5"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-5" });
    const sendTerminalInput = vi.fn();
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "  npm run dev  ",
        profile: null,
        profileName: undefined,
        ensureWorkspace,
        createTerminal,
        sendTerminalInput,
        navigate,
      }),
    );

    // The shell parses it, so it is typed rather than turned into argv.
    expect(createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/ws-5",
      workspaceId: "ws-5",
      name: undefined,
    });
    expect(sendTerminalInput).toHaveBeenCalledWith("term-5", "npm run dev\r");
  });

  it("launches a blank terminal without typing anything when no command was entered", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-6"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-6" });
    const sendTerminalInput = vi.fn();
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "   ",
        profile: null,
        profileName: undefined,
        ensureWorkspace,
        createTerminal,
        sendTerminalInput,
        navigate,
      }),
    );

    expect(sendTerminalInput).not.toHaveBeenCalled();
  });

  it("launches the default shell with no command/args and no name when profile is null", async () => {
    const ensureWorkspace = vi.fn().mockResolvedValue(workspaceResult("ws-1"));
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-3" });
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "ls -la",
        profile: null,
        profileName: undefined,
        ensureWorkspace,
        createTerminal,
        sendTerminalInput: vi.fn(),
        navigate,
      }),
    );

    expect(createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/ws-1",
      workspaceId: "ws-1",
      name: undefined,
    });
  });

  it("reuses a completed terminal instead of creating a second one after a reload", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: "server-abc",
      ownerKey: "new-workspace",
      draftId: "draft-1",
      draftOccurrenceKey: null,
      kind: "terminal",
      launchTargetKey: "terminal:blank",
      authoredInputKey: "terminal",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });
    useCreationAttemptStore.getState().recordTerminalCreated({
      attemptId: attempt.id,
      terminalId: "term-existing",
    });
    const ensureWorkspace = vi
      .fn()
      .mockResolvedValue({ workspace: { id: "workspace-123" }, creationAttemptId: attempt.id });
    const createTerminal = vi.fn();
    const sendTerminalInput = vi.fn();
    const { navigate, recorded } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({ ensureWorkspace, createTerminal, sendTerminalInput, navigate }),
    );

    expect(createTerminal).not.toHaveBeenCalled();
    expect(sendTerminalInput).not.toHaveBeenCalled();
    expect(recorded).toEqual([
      {
        serverId: "server-abc",
        workspaceId: "workspace-123",
        target: { kind: "terminal", terminalId: "term-existing" },
      },
    ]);
  });

  it("does not guess after a terminal creation outcome became unknown", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: "server-abc",
      ownerKey: "new-workspace",
      draftId: "draft-1",
      draftOccurrenceKey: null,
      kind: "terminal",
      launchTargetKey: "terminal:blank",
      authoredInputKey: "terminal",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });
    useCreationAttemptStore.getState().recordTerminalCreationStarted(attempt.id);
    const ensureWorkspace = vi
      .fn()
      .mockResolvedValue({ workspace: { id: "workspace-123" }, creationAttemptId: attempt.id });
    const createTerminal = vi.fn();
    const { navigate } = createRecordingNavigate();

    await expect(
      runCreateTerminalWorkspace(
        terminalInput({ ensureWorkspace, createTerminal, sendTerminalInput: vi.fn(), navigate }),
      ),
    ).rejects.toThrow(/unknown outcome/);
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("uses the persisted command when a reloaded composer lost its terminal prompt", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: "server-abc",
      ownerKey: "new-workspace",
      draftId: "draft-1",
      draftOccurrenceKey: null,
      kind: "terminal",
      launchTargetKey: "terminal:blank",
      authoredInputKey: "terminal",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
      terminalPrompt: "echo persisted-command",
    });
    const ensureWorkspace = vi.fn().mockResolvedValue({
      ...workspaceResult("ws-5"),
      creationAttemptId: attempt.id,
    });
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-5" });
    const sendTerminalInput = vi.fn();
    const { navigate } = createRecordingNavigate();

    await runCreateTerminalWorkspace(
      terminalInput({
        prompt: "",
        profile: null,
        profileName: undefined,
        ensureWorkspace,
        createTerminal,
        sendTerminalInput,
        navigate,
      }),
    );

    expect(sendTerminalInput).toHaveBeenCalledWith("term-5", "echo persisted-command\r");
  });

  it("records that shell input crossed the boundary before sending it, so it cannot repeat", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: "server-abc",
      ownerKey: "new-workspace",
      draftId: "draft-1",
      draftOccurrenceKey: null,
      kind: "terminal",
      launchTargetKey: "terminal:blank",
      authoredInputKey: "terminal",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });
    const ensureWorkspace = vi.fn().mockResolvedValue({
      ...workspaceResult("ws-5"),
      creationAttemptId: attempt.id,
    });
    const createTerminal = vi.fn().mockResolvedValue({ terminalId: "term-5" });
    const sendTerminalInput = vi.fn(() => {
      throw new Error("socket closed");
    });
    const { navigate } = createRecordingNavigate();

    await expect(
      runCreateTerminalWorkspace(
        terminalInput({
          prompt: "npm run dev",
          profile: null,
          profileName: undefined,
          ensureWorkspace,
          createTerminal,
          sendTerminalInput,
          navigate,
        }),
      ),
    ).rejects.toThrow("socket closed");

    expect(
      useCreationAttemptStore.getState().attempts[attempt.id]?.milestones.terminalInputSent,
    ).toBe(true);
  });

  it("marks a failed terminal request unknown instead of silently retrying it", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: "server-abc",
      ownerKey: "new-workspace",
      draftId: "draft-1",
      draftOccurrenceKey: null,
      kind: "terminal",
      launchTargetKey: "terminal:blank",
      authoredInputKey: "terminal",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });
    const ensureWorkspace = vi.fn().mockResolvedValue({
      ...workspaceResult("ws-5"),
      creationAttemptId: attempt.id,
    });
    const createTerminal = vi.fn().mockRejectedValue(new Error("socket closed"));
    const sendTerminalInput = vi.fn();
    const { navigate } = createRecordingNavigate();

    await expect(
      runCreateTerminalWorkspace(
        terminalInput({ ensureWorkspace, createTerminal, sendTerminalInput, navigate }),
      ),
    ).rejects.toThrow("socket closed");

    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.state).toBe("unknown");
    expect(sendTerminalInput).not.toHaveBeenCalled();
  });
});
