import type {
  CreateWorkspaceRequestOptions,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { beforeEach, describe, expect, it } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCreationAttemptStore } from "@/stores/creation-attempt-store";
import type { HostProjectListItem } from "@/projects/host-projects";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  createNewWorkspace,
  type DurableWorkspaceCreationIdentity,
  type NewWorkspacePlacement,
} from "./create-workspace";

beforeEach(async () => {
  await AsyncStorage.clear();
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
  await useCreationAttemptStore.persist.rehydrate();
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
});

const SERVER_ID = "host";

type WorkspaceCreatePayload = Awaited<ReturnType<DaemonClient["createWorkspace"]>>;

function workspacePayload(input: {
  id: string;
  projectId: string | null;
  workspaceDirectory: string;
}): NonNullable<WorkspaceCreatePayload["workspace"]> {
  const owned = input.projectId !== null;
  return {
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: owned ? "API" : null,
    projectRootPath: owned ? "/work/api" : null,
    projectKind: owned ? "git" : null,
    workspaceDirectory: input.workspaceDirectory,
    workspaceKind: "directory",
    name: input.id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    activityAt: null,
    diffStat: null,
    scripts: [],
  };
}

const HOST_DISCONNECTED = "Host is not connected";
const MESSAGES = {
  createFailed: "Failed",
  hostCannotCreateWithNoProject: "Update the host",
  chooseProject: "Choose a project",
};

const NO_PROJECT_WORKSPACE = workspacePayload({
  id: "ws-1",
  projectId: null,
  workspaceDirectory: "/home/me/.paseo/workspaces/ws-1",
});

function recordingClient(
  workspace: NonNullable<WorkspaceCreatePayload["workspace"]>,
  host: { connected: boolean; projectlessWorkspaces: boolean } = {
    connected: true,
    projectlessWorkspaces: true,
  },
) {
  const requests: CreateWorkspaceRequestOptions[] = [];
  return {
    requests,
    resolveClient: () => {
      if (!host.connected) throw new Error(HOST_DISCONNECTED);
      return {
        getLastServerInfoMessage: (): ServerInfoStatusPayload => ({
          status: "server_info",
          serverId: SERVER_ID,
          hostname: null,
          version: null,
          features: { projectlessWorkspaces: host.projectlessWorkspaces },
        }),
        createWorkspace,
      };
    },
  };

  async function createWorkspace(request: CreateWorkspaceRequestOptions) {
    requests.push(request);
    const payload: WorkspaceCreatePayload = {
      requestId: "r",
      workspace,
      setupTerminalId: null,
      error: null,
    };
    return payload;
  }
}

function create(
  placement: NewWorkspacePlacement,
  client: ReturnType<typeof recordingClient>,
  attempt?: DurableWorkspaceCreationIdentity,
) {
  const merged: WorkspaceDescriptor[] = [];
  const agent: NonNullable<CreateWorkspaceRequestOptions["agent"]> = {
    config: { provider: "mock", cwd: "" },
    initialPrompt: "Sketch a parser",
  };
  const result = createNewWorkspace({
    placement,
    idempotencyKey: "draft-1",
    launchTarget: { kind: "chat" },
    attempt,
    resolveClient: client.resolveClient,
    metadata: {},
    withInitialAgent: true,
    agent,
    prompt: "Sketch a parser",
    attachments: [],
    mergeWorkspaces: (_serverId, workspaces) => merged.push(...workspaces),
    serverId: SERVER_ID,
    messages: MESSAGES,
  });
  return { result, merged, agent };
}

describe("createNewWorkspace", () => {
  it("preserves a projectless creation operation across a lost reply and reload, while a fresh occurrence gets its own key", async () => {
    const recording = recordingClient(NO_PROJECT_WORKSPACE);
    const attempt: DurableWorkspaceCreationIdentity = {
      ownerKey: "new-workspace",
      draftId: "draft",
      draftOccurrenceKey: "occurrence-1",
      draftVersion: 3,
      submissionCheckpointId: "checkpoint",
      kind: "chat",
      clientMessageId: "prompt-1",
      worktreeSlug: "retained-slug",
    };
    const losesReply = {
      ...recording,
      resolveClient: () => {
        const client = recording.resolveClient();
        return {
          ...client,
          createWorkspace: async (request: CreateWorkspaceRequestOptions) => {
            await client.createWorkspace(request);
            throw new Error("reply lost after admission");
          },
        };
      },
    };
    await expect(create({ kind: "no-project" }, losesReply, attempt).result).rejects.toThrow(
      "reply lost after admission",
    );
    const persisted = await AsyncStorage.getItem("@paseo:creation-attempts");
    expect(persisted).toContain(recording.requests[0]!.idempotencyKey);
    useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
    await useCreationAttemptStore.persist.rehydrate();
    const retried = await create({ kind: "no-project" }, recording, attempt).result;
    expect(recording.requests[1]!.idempotencyKey).toBe(recording.requests[0]!.idempotencyKey);
    expect(recording.requests[1]!.source).toEqual({ kind: "managed_directory" });
    expect(recording.requests[1]!.agent).toEqual(recording.requests[0]!.agent);
    expect(retried.creationAttemptId).toBe(recording.requests[0]!.idempotencyKey);
    await create({ kind: "no-project" }, recording, {
      ...attempt,
      draftOccurrenceKey: "occurrence-2",
    }).result;
    expect(recording.requests[2]!.idempotencyKey).not.toBe(recording.requests[0]!.idempotencyKey);
    expect(Object.values(useCreationAttemptStore.getState().attempts)).toHaveLength(2);
  });

  it("asks the host for a directory of its own when the workspace has no project", async () => {
    const recording = recordingClient(
      workspacePayload({
        id: "ws-1",
        projectId: null,
        workspaceDirectory: "/home/me/.paseo/workspaces/ws-1",
      }),
    );
    const { result, merged, agent } = create({ kind: "no-project" }, recording);

    const created = await result;

    expect(recording.requests).toHaveLength(1);
    expect(recording.requests[0]).toMatchObject({
      source: { kind: "managed_directory" },
      agent,
      firstAgentContext: { prompt: "Sketch a parser", attachments: [] },
    });
    expect(created.workspace.projectId).toBeNull();
    expect(created.workspace.workspaceDirectory).toBe("/home/me/.paseo/workspaces/ws-1");
    expect(merged.map((workspace) => [workspace.id, workspace.status])).toEqual([
      ["ws-1", "running"],
    ]);
  });

  it("creates a workspace in the project's directory", async () => {
    const project: HostProjectListItem = {
      viewKey: "api",
      projectKey: null,
      projectName: "API",
      projectKind: "git",
      iconWorkingDir: "/work/api",
      hosts: [
        {
          serverId: SERVER_ID,
          projectId: "api",
          iconWorkingDir: "/work/api",
          worktreeSupport: "supported",
        },
      ],
      workspaceKeys: [],
    };
    const recording = recordingClient(
      workspacePayload({ id: "ws-2", projectId: "api", workspaceDirectory: "/work/api" }),
    );
    const { result } = create(
      {
        kind: "project",
        project,
        isolation: "local",
        sourceDirectory: "/work/api",
        worktreeSlug: "calm-otter",
        checkoutRequest: undefined,
        branchName: null,
      },
      recording,
    );

    await result;

    expect(recording.requests[0]?.source).toEqual({
      kind: "directory",
      path: "/work/api",
      projectId: "api",
    });
  });

  it("reports a host that is still connecting, not an old host, when creating with no project", async () => {
    const recording = recordingClient(NO_PROJECT_WORKSPACE, {
      connected: false,
      projectlessWorkspaces: false,
    });

    await expect(create({ kind: "no-project" }, recording).result).rejects.toThrow(
      HOST_DISCONNECTED,
    );
    expect(recording.requests).toEqual([]);
  });

  it("asks to update a connected host that cannot create a workspace with no project", async () => {
    const oldHost = { connected: true, projectlessWorkspaces: false };
    const noProject = recordingClient(NO_PROJECT_WORKSPACE, oldHost);
    const nothingChosen = recordingClient(NO_PROJECT_WORKSPACE, oldHost);

    await expect(create({ kind: "no-project" }, noProject).result).rejects.toThrow(
      MESSAGES.hostCannotCreateWithNoProject,
    );
    await expect(create({ kind: "unset" }, nothingChosen).result).rejects.toThrow(
      MESSAGES.hostCannotCreateWithNoProject,
    );
    expect([...noProject.requests, ...nothingChosen.requests]).toEqual([]);
  });

  it("asks for a project when nothing is chosen on a host that can create with no project", async () => {
    const recording = recordingClient(NO_PROJECT_WORKSPACE);

    await expect(create({ kind: "unset" }, recording).result).rejects.toThrow(
      MESSAGES.chooseProject,
    );
    expect(recording.requests).toEqual([]);
  });
});
