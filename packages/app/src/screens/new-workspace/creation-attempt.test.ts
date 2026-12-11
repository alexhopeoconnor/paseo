import AsyncStorage from "@react-native-async-storage/async-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateWorkspaceRequestOptions } from "@getpaseo/client/internal/daemon-client";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import { useCreationAttemptStore } from "@/stores/creation-attempt-store";
import {
  runKeyedWorkspaceCreation,
  type CreationWorkspacePayload,
  type KeyedWorkspaceCreationInput,
} from "./creation-attempt";

const workspace = {
  id: "workspace-1",
  workspaceDirectory: "/repo/workspace-1",
} as unknown as NonNullable<CreationWorkspacePayload["workspace"]>;

function input(overrides: Partial<KeyedWorkspaceCreationInput> = {}): KeyedWorkspaceCreationInput {
  return {
    serverId: "server-1",
    ownerKey: "new-workspace",
    draftId: "draft_1",
    draftOccurrenceKey: "occurrence-1",
    kind: "empty-workspace",
    launchTargetKey: "chat",
    authoredInputKey: "authored-1",
    clientMessageId: "message-1",
    worktreeSlug: "clever-fox",
    request: {
      source: { kind: "directory", path: "/repo", projectId: "prj_1" },
    },
    createWorkspace: vi.fn().mockResolvedValue({ workspace, error: null }),
    createFailedMessage: "Workspace creation failed",
    ...overrides,
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
  await useCreationAttemptStore.persist.rehydrate();
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
});

describe("runKeyedWorkspaceCreation", () => {
  it("freezes the request under one key so a reload cannot create a second workspace from drifted setup", async () => {
    const calls: CreateWorkspaceRequestOptions[] = [];
    const createWorkspace = vi.fn(async (options: CreateWorkspaceRequestOptions) => {
      calls.push(options);
      return { workspace, error: null } satisfies CreationWorkspacePayload;
    });

    await runKeyedWorkspaceCreation(input({ createWorkspace }));
    // The screen remounts and rebuilds a slightly different request, but the authored input
    // is unchanged, so the persisted request and key win.
    const persisted = await AsyncStorage.getItem("@paseo:creation-attempts");
    if (!persisted) throw new Error("Expected persisted creation attempts");
    useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
    await AsyncStorage.setItem("@paseo:creation-attempts", persisted);
    await useCreationAttemptStore.persist.rehydrate();
    await runKeyedWorkspaceCreation(
      input({
        createWorkspace,
        request: {
          source: { kind: "worktree", cwd: "/repo", projectId: "prj_1", worktreeSlug: "new-slug" },
        },
      }),
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.idempotencyKey).toBe(calls[1]?.idempotencyKey);
    expect(calls[1]?.source).toEqual({
      kind: "directory",
      path: "/repo",
      projectId: "prj_1",
    });
    expect(Object.values(useCreationAttemptStore.getState().attempts)).toHaveLength(1);
  });

  it("performs no RPC when the operation record cannot be persisted, then retries the same key", async () => {
    const setItem = vi.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("disk full"));
    const createWorkspace = vi.fn().mockResolvedValue({
      workspace,
      error: null,
    } satisfies CreationWorkspacePayload);
    try {
      await expect(runKeyedWorkspaceCreation(input({ createWorkspace }))).rejects.toThrow(
        "disk full",
      );
      expect(createWorkspace).not.toHaveBeenCalled();
      const attempt = Object.values(useCreationAttemptStore.getState().attempts)[0];
      expect(attempt).toBeTruthy();
      const persisted = await AsyncStorage.getItem("@paseo:creation-attempts");
      const attempts = persisted
        ? (JSON.parse(persisted) as { state?: { attempts?: Record<string, unknown> } }).state
            ?.attempts
        : undefined;
      expect(attempts?.[attempt!.id]).toBeUndefined();
    } finally {
      setItem.mockRestore();
    }

    await runKeyedWorkspaceCreation(input({ createWorkspace }));
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    const options = createWorkspace.mock.calls[0]?.[0] as CreateWorkspaceRequestOptions;
    const attempt = Object.values(useCreationAttemptStore.getState().attempts)[0]!;
    expect(options.idempotencyKey).toBe(attempt.id);
    expect(await AsyncStorage.getItem("@paseo:creation-attempts")).toContain(attempt.id);
  });

  it("starts a new operation for newer authored input", async () => {
    const keys: unknown[] = [];
    const createWorkspace = vi.fn(async (options: CreateWorkspaceRequestOptions) => {
      keys.push(options.idempotencyKey);
      return { workspace, error: null } satisfies CreationWorkspacePayload;
    });

    await runKeyedWorkspaceCreation(input({ createWorkspace }));
    await runKeyedWorkspaceCreation(
      input({
        createWorkspace,
        authoredInputKey: "authored-2",
        request: { source: { kind: "directory", path: "/repo", projectId: "prj_1" } },
      }),
    );

    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(Object.values(useCreationAttemptStore.getState().attempts)).toHaveLength(2);
  });

  it("records workspace and agent milestones from creation events", async () => {
    const steps: CreationSnapshot[] = [
      {
        kind: "workspace",
        idempotencyKey: "unused-by-the-store",
        revision: 1,
        phase: "workspace_ready",
        workspaceId: "workspace-1",
        agentId: null,
        workspace,
        error: null,
      },
      {
        kind: "workspace",
        idempotencyKey: "unused-by-the-store",
        revision: 2,
        phase: "completed",
        workspaceId: "workspace-1",
        agentId: "agent-1",
        workspace,
        error: null,
      },
    ];
    const createWorkspace = vi.fn(
      async (options: { onEvent?: (snapshot: CreationSnapshot) => void }) => {
        for (const step of steps) options.onEvent?.(step);
        return { workspace, error: null } satisfies CreationWorkspacePayload;
      },
    );

    await runKeyedWorkspaceCreation(input({ createWorkspace, kind: "chat" }));

    const attempt = Object.values(useCreationAttemptStore.getState().attempts)[0];
    expect(attempt?.state).toBe("completed");
    expect(attempt?.milestones).toMatchObject({
      revision: 2,
      phase: "completed",
      workspaceId: "workspace-1",
      agentId: "agent-1",
    });
    expect(attempt?.milestones.workspace).toEqual(workspace);
  });

  it("records an unknown outcome and does not mark the operation complete", async () => {
    const createWorkspace = vi.fn().mockResolvedValue({
      workspace: null,
      error: "workspace_request_outcome_unknown",
      creation: {
        kind: "workspace",
        idempotencyKey: "unused-by-the-store",
        revision: 2,
        phase: "failed",
        workspaceId: "workspace-1",
        agentId: null,
        error: "workspace_request_outcome_unknown",
        outcomeUnknown: true,
      },
    } satisfies CreationWorkspacePayload);

    await expect(runKeyedWorkspaceCreation(input({ createWorkspace }))).rejects.toThrow(
      "workspace_request_outcome_unknown",
    );

    const attempt = Object.values(useCreationAttemptStore.getState().attempts)[0];
    expect(attempt?.state).toBe("unknown");
    expect(attempt?.milestones.phase).toBe("failed");
  });
});
