import {
  inspectProjectGroup,
  ProjectGroupingError,
  runProjectGrouping,
  type ProjectGroupingAdapter,
  type ProjectGroupingMember,
  type ProjectGroupingResult,
} from "@getpaseo/client/project-grouping";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore, isHostRuntimeConnected } from "@/runtime/host-runtime";

export type AppProjectGroupingMember = ProjectGroupingMember;
export type AppProjectGroupingResult = ProjectGroupingResult;

export interface AppProjectGroupingProject {
  projectId: string;
  projectDisplayName: string;
  projectCustomName: string | null;
  projectRootPath: string;
  projectKind: WorkspaceDescriptorPayload["projectKind"];
  logicalGroupId: string | null;
  logicalGroupRevision: number;
}

export interface AppProjectGroupingProjectList {
  supported: boolean;
  projects: AppProjectGroupingProject[];
}

type GroupingClient = NonNullable<ReturnType<ReturnType<typeof getHostRuntimeStore>["getClient"]>>;

/**
 * The client that answered the latest hello for this exact host, while it is online.
 * A stale or re-routed client must not be used for a read or mutation.
 */
function requireOnlineClient(serverId: string): GroupingClient {
  const runtime = getHostRuntimeStore();
  if (!isHostRuntimeConnected(runtime.getSnapshot(serverId))) {
    throw new ProjectGroupingError("unavailable", `Host ${serverId} is offline`);
  }
  const client = runtime.getClient(serverId);
  if (!client) {
    throw new ProjectGroupingError("unavailable", `Host ${serverId} is unavailable`);
  }
  const hello = client.getLastServerInfoMessage();
  if (!hello) {
    throw new ProjectGroupingError("unavailable", `Host ${serverId} has not completed its hello`);
  }
  if (hello.serverId !== serverId) {
    throw new ProjectGroupingError("failed", `Host ${serverId} is connected to ${hello.serverId}`);
  }
  return client;
}

function supportsGrouping(client: GroupingClient): boolean {
  return client.getLastServerInfoMessage()?.features?.logicalProjectGroups === true;
}

/** The daemon's project list, including the fields the grouping UI shows. */
export async function listAppProjectGroupingProjects(
  serverId: string,
): Promise<AppProjectGroupingProjectList> {
  const client = requireOnlineClient(serverId);
  if (!supportsGrouping(client)) return { supported: false, projects: [] };
  const payload = await client.listProjects();
  return {
    supported: true,
    projects: payload.projects.map((project) => ({
      projectId: project.projectId,
      projectDisplayName: project.projectDisplayName,
      projectCustomName: project.projectCustomName ?? null,
      projectRootPath: project.projectRootPath,
      projectKind: project.projectKind,
      logicalGroupId: project.logicalGroupId ?? null,
      logicalGroupRevision: project.logicalGroupRevision ?? 0,
    })),
  };
}

const adapter: ProjectGroupingAdapter = {
  async listProjects(serverId) {
    const list = await listAppProjectGroupingProjects(serverId);
    return {
      supported: list.supported,
      projects: list.projects.map((project) => ({
        projectId: project.projectId,
        logicalGroupId: project.logicalGroupId,
        logicalGroupRevision: project.logicalGroupRevision,
      })),
    };
  },
  async setProjectGrouping(serverId, input) {
    const client = requireOnlineClient(serverId);
    if (!supportsGrouping(client)) {
      throw new ProjectGroupingError(
        "unsupported",
        `Host ${serverId} does not support project grouping`,
      );
    }
    return await client.setProjectGrouping(input);
  },
};

export async function runAppProjectGrouping(input: {
  action: "link" | "unlink";
  logicalGroupId: string;
  operationId: string;
  members: AppProjectGroupingMember[];
}): Promise<AppProjectGroupingResult> {
  return await runProjectGrouping(input, adapter);
}

/** Reads the daemon-owned group on each configured host. */
export async function inspectAppProjectGroup(input: {
  logicalGroupId: string;
  serverIds: readonly string[];
}) {
  return await inspectProjectGroup(input.logicalGroupId, [...input.serverIds], adapter);
}
