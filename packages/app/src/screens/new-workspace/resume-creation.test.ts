import AsyncStorage from "@react-native-async-storage/async-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreationAttemptStore } from "@/stores/creation-attempt-store";
import type { CreationWorkspacePayload } from "./creation-attempt";
import { resumePersistedCreation, type ResumeCreationHost } from "./resume-creation";

const workspace = {
  id: "workspace-1",
  workspaceDirectory: "/repo/workspace-1",
} as unknown as NonNullable<CreationWorkspacePayload["workspace"]>;

beforeEach(async () => {
  await AsyncStorage.clear();
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
  await useCreationAttemptStore.persist.rehydrate();
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
});

function terminalAttempt() {
  return useCreationAttemptStore.getState().begin({
    serverId: "server-1",
    ownerKey: "new-workspace",
    draftId: "draft-1",
    draftOccurrenceKey: null,
    draftVersion: null,
    submissionCheckpointId: null,
    kind: "terminal",
    launchTargetKey: "terminal:blank",
    authoredInputKey: "terminal",
    request: { source: { kind: "directory", path: "/repo" } },
    worktreeSlug: "clever-fox",
    clientMessageId: null,
    terminalPrompt: "echo resumed",
  });
}

function host(overrides: Partial<ResumeCreationHost> = {}): ResumeCreationHost {
  return {
    serverId: "server-1",
    draftId: "draft-1",
    worktreeSlug: "clever-fox",
    profiles: [],
    createWorkspace: vi.fn().mockResolvedValue({ workspace, error: null }),
    createTerminal: vi.fn().mockResolvedValue({ terminalId: "term-1" }),
    sendTerminalInput: vi.fn(),
    mergeWorkspace: vi.fn(),
    clearDraft: vi.fn(),
    navigate: vi.fn(),
    createFailedMessage: "failed",
    ...overrides,
  };
}

function chatAttempt() {
  return useCreationAttemptStore.getState().begin({
    serverId: "server-1",
    ownerKey: "new-workspace",
    draftId: "draft-1",
    draftOccurrenceKey: "occurrence-1",
    draftVersion: 4,
    submissionCheckpointId: "checkpoint-1",
    kind: "chat",
    launchTargetKey: "chat",
    authoredInputKey: "authored-1",
    request: { source: { kind: "directory", path: "/repo" } },
    worktreeSlug: "clever-fox",
    clientMessageId: "message-1",
  });
}

describe("resumePersistedCreation", () => {
  it("records late chat success and consumes the attempt even when draft cleanup is a no-op", async () => {
    const attempt = chatAttempt();
    const creationHost = host({
      createWorkspace: vi.fn().mockResolvedValue({
        workspace,
        agent: { id: "agent-1" },
        error: null,
      }),
      clearDraft: vi.fn(),
    });

    await resumePersistedCreation(attempt, creationHost);

    expect(creationHost.navigate).toHaveBeenCalledWith({
      serverId: "server-1",
      workspaceId: "workspace-1",
      target: { kind: "agent", agentId: "agent-1" },
    });
    expect(creationHost.clearDraft).toHaveBeenCalledTimes(1);
    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.consumedAt).not.toBeNull();
  });

  it("records a late chat success without navigating or clearing a fresh draft occurrence", async () => {
    const attempt = chatAttempt();
    const creationHost = host({
      createWorkspace: vi.fn().mockResolvedValue({
        workspace,
        agent: { id: "agent-1" },
        error: null,
      }),
      ownsCurrentDraft: () => false,
    });

    await resumePersistedCreation(attempt, creationHost);

    expect(creationHost.createWorkspace).toHaveBeenCalledTimes(1);
    expect(creationHost.mergeWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ id: "workspace-1" }),
    );
    expect(creationHost.navigate).not.toHaveBeenCalled();
    expect(creationHost.clearDraft).not.toHaveBeenCalled();
    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.consumedAt).not.toBeNull();
  });

  it("records a late terminal completion without navigating a fresh draft occurrence", async () => {
    const attempt = terminalAttempt();
    const creationHost = host({ ownsCurrentDraft: () => false });

    await resumePersistedCreation(attempt, creationHost);

    expect(creationHost.createWorkspace).toHaveBeenCalledTimes(1);
    expect(creationHost.createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/workspace-1",
      workspaceId: "workspace-1",
      name: undefined,
    });
    expect(creationHost.sendTerminalInput).toHaveBeenCalledWith("term-1", "echo resumed\r");
    expect(creationHost.navigate).not.toHaveBeenCalled();
    expect(creationHost.clearDraft).not.toHaveBeenCalled();
    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.consumedAt).not.toBeNull();
  });

  it("records a late terminal completion without clearing a newer /new draft", async () => {
    const attempt = terminalAttempt();
    const creationHost = host();

    await resumePersistedCreation(attempt, creationHost);

    expect(creationHost.createWorkspace).toHaveBeenCalledTimes(1);
    expect(creationHost.createTerminal).toHaveBeenCalledWith({
      workspaceDirectory: "/repo/workspace-1",
      workspaceId: "workspace-1",
      name: undefined,
    });
    expect(creationHost.sendTerminalInput).toHaveBeenCalledWith("term-1", "echo resumed\r");
    expect(creationHost.navigate).toHaveBeenCalledWith({
      serverId: "server-1",
      workspaceId: "workspace-1",
      target: { kind: "terminal", terminalId: "term-1" },
    });
    expect(creationHost.clearDraft).not.toHaveBeenCalled();
    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.consumedAt).not.toBeNull();
    expect(
      useCreationAttemptStore.getState().attempts[attempt.id]?.milestones.terminalInputSent,
    ).toBe(true);
  });
});
