import {
  resolveWorkspaceBranch,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import type { HostProjectListItem } from "@/projects/host-project-model";
import { buildWorkspaceStructure } from "@/projects/workspace-structure";
import { selectPrHintFromStatus } from "@/git/pr-hint";

export interface WorkspaceSummary {
  id: string;
  name: string;
  title?: string;
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  /** Started by automation rather than the user. The sidebar hides it unless asked. */
  background: boolean;
  status: WorkspaceDescriptor["status"];
  currentBranch: string | null;
  archivingAt?: string;
  /** Pull/merge request number backing this workspace, so a query can find it. */
  changeRequestNumber: number | null;
  statusEnteredAt: Date | null;
}

export interface ProjectHostEntry {
  serverId: string;
  projectId: string;
  projectName: string;
  projectCustomName: string | null;
  serverName: string;
  isOnline: boolean;
  repoRoot: string;
  workspaceCount: number;
  workspaces: WorkspaceSummary[];
  gitRuntime?: WorkspaceDescriptor["gitRuntime"];
  githubRuntime?: WorkspaceDescriptor["githubRuntime"];
  customIconRevision?: string | null;
  iconRevision?: string;
  logicalGroupId?: string | null;
  logicalGroupRevision?: number;
}

export interface ProjectSummary {
  viewKey: string;
  memberViewKeys?: readonly string[];
  groupingSource?: "logical" | "equivalence" | "placement";
  logicalGroupId?: string | null;
  projectName: string;
  projectCustomName?: string | null;
  hosts: ProjectHostEntry[];
  totalWorkspaceCount: number;
  hostCount: number;
  onlineHostCount: number;
  githubUrl?: string;
}

export interface ProjectHost {
  serverId: string;
  serverName: string;
  isOnline: boolean;
  workspaces: WorkspaceDescriptor[];
  projects: ProjectDescriptor[];
}

export interface BuildProjectsInput {
  hosts: ProjectHost[];
}

/** A workspace that belongs to no project, on the host that runs it. */
export interface UnownedWorkspaceEntry {
  serverId: string;
  serverName: string;
  workspace: WorkspaceSummary;
}

export interface BuildProjectsResult {
  projects: ProjectSummary[];
  unownedWorkspaces: UnownedWorkspaceEntry[];
}

export function getProjectSummaryForHostProject(
  projects: readonly ProjectSummary[],
  serverId: string,
  projectId: string,
): ProjectSummary | undefined {
  for (const project of projects) {
    for (const host of project.hosts) {
      if (host.serverId === serverId && host.projectId === projectId) return project;
    }
  }
  return undefined;
}

export function getProjectHostEntry(
  project: ProjectSummary | undefined,
  serverId: string,
  projectId?: string,
): ProjectHostEntry | undefined {
  for (const host of project?.hosts ?? []) {
    if (host.serverId === serverId && (!projectId || host.projectId === projectId)) return host;
  }
  return undefined;
}

interface HostGroup {
  serverId: string;
  projectId: string;
  projectName: string;
  projectCustomName: string | null;
  serverName: string;
  isOnline: boolean;
  workspaces: WorkspaceDescriptor[];
  customIconRevision?: string | null;
  iconRevision?: string;
  logicalGroupId?: string | null;
  logicalGroupRevision?: number;
  // The project record exists before its first workspace. Keep its editable
  // root at the project boundary instead of deriving it from child rows.
  projectRoot: string;
}

interface ProjectGroup {
  viewKey: string;
  memberViewKeys: Set<string>;
  groupingSource?: "logical" | "equivalence" | "placement";
  logicalGroupId?: string | null;
  projectName: string;
  projectCustomName: string | null;
  hostsByServerId: Map<string, HostGroup>;
}

function findProjectMetadata(
  host: ProjectHost,
  projectId: string,
): {
  customName: string | null;
  displayName: string;
  logicalGroupId: string | null;
  logicalGroupRevision: number;
} | null {
  for (const project of host.projects) {
    if (project.projectId === projectId) {
      return {
        customName: project.projectCustomName ?? null,
        displayName: project.projectDisplayName,
        logicalGroupId: project.logicalGroupId ?? null,
        logicalGroupRevision: project.logicalGroupRevision ?? 0,
      };
    }
  }
  return null;
}

function buildHostProjectEntries(hosts: ProjectHost[]): HostProjectListItem[] {
  return buildWorkspaceStructure({
    sessions: hosts.map((host) => ({
      serverId: host.serverId,
      projects: host.projects,
      workspaces: host.workspaces,
    })),
  }).projects;
}

function resolveHostRepoRoot(input: {
  projectRoot: string;
  workspaces: readonly WorkspaceDescriptor[];
}): string {
  return input.workspaces[0]?.projectRootPath || input.projectRoot;
}

/**
 * Resolve the workspace's pull/merge request number.
 *
 * The wire carries the number directly, so prefer it. `selectPrHintFromStatus`
 * is only the fallback: it derives the number by regex-parsing the PR/MR URL,
 * which yields null for a noncanonical or absent URL even when the daemon sent
 * a perfectly good number.
 */
function toChangeRequestNumber(workspace: WorkspaceDescriptor): number | null {
  const pullRequest = workspace.githubRuntime?.pullRequest;
  if (!pullRequest) return null;
  return pullRequest.number ?? selectPrHintFromStatus(pullRequest, workspace.forge)?.number ?? null;
}

function toWorkspaceSummary(workspace: WorkspaceDescriptor): WorkspaceSummary {
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.title ? { title: workspace.title } : {}),
    workspaceKind: workspace.workspaceKind,
    background: workspace.background ?? false,
    status: workspace.status,
    currentBranch: resolveWorkspaceBranch(workspace),
    ...(workspace.archivingAt ? { archivingAt: workspace.archivingAt } : {}),
    changeRequestNumber: toChangeRequestNumber(workspace),
    statusEnteredAt: workspace.statusEnteredAt,
  };
}

function toHostEntry(group: HostGroup): ProjectHostEntry {
  const repoRoot = resolveHostRepoRoot(group);
  const canonical =
    group.workspaces.find((workspace) => workspace.projectRootPath === repoRoot) ??
    group.workspaces[0];
  return {
    serverId: group.serverId,
    projectId: group.projectId,
    projectName: group.projectName,
    projectCustomName: group.projectCustomName,
    serverName: group.serverName,
    isOnline: group.isOnline,
    repoRoot,
    workspaceCount: group.workspaces.length,
    workspaces: group.workspaces.map(toWorkspaceSummary),
    gitRuntime: canonical?.gitRuntime,
    githubRuntime: canonical?.githubRuntime,
    customIconRevision: canonical?.projectCustomIconRevision ?? group.customIconRevision,
    iconRevision: group.iconRevision,
    ...(group.logicalGroupId ? { logicalGroupId: group.logicalGroupId } : {}),
    ...(group.logicalGroupRevision !== undefined
      ? { logicalGroupRevision: group.logicalGroupRevision }
      : {}),
  };
}

function compareHosts(left: ProjectHostEntry, right: ProjectHostEntry): number {
  const name = left.serverName.localeCompare(right.serverName);
  if (name !== 0) {
    return name;
  }
  return left.serverId.localeCompare(right.serverId);
}

function toProjectSummary(draft: ProjectGroup): ProjectSummary {
  const hosts = Array.from(draft.hostsByServerId.values()).map(toHostEntry).sort(compareHosts);
  const totalWorkspaceCount = hosts.reduce((sum, host) => sum + host.workspaceCount, 0);
  const hostCount = new Set(hosts.map((host) => host.serverId)).size;
  const onlineHostCount = new Set(
    hosts.filter((host) => host.isOnline).map((host) => host.serverId),
  ).size;
  return {
    viewKey: draft.viewKey,
    memberViewKeys: Array.from(draft.memberViewKeys),
    groupingSource: draft.groupingSource,
    logicalGroupId: draft.logicalGroupId,
    projectName: draft.projectName,
    projectCustomName: draft.projectCustomName,
    hosts,
    totalWorkspaceCount,
    hostCount,
    onlineHostCount,
  };
}

function ensureProjectGroup(
  groups: Map<string, ProjectGroup>,
  hostProject: HostProjectListItem,
  customName: ReturnType<typeof findProjectMetadata>,
): ProjectGroup {
  const existing = groups.get(hostProject.viewKey);
  if (existing) {
    for (const key of hostProject.memberViewKeys ?? []) existing.memberViewKeys.add(key);
    if (customName?.customName && !existing.projectCustomName) {
      existing.projectCustomName = customName.customName;
      existing.projectName = customName.displayName;
    }
    return existing;
  }
  const created: ProjectGroup = {
    viewKey: hostProject.viewKey,
    memberViewKeys: new Set(hostProject.memberViewKeys ?? []),
    groupingSource: hostProject.groupingSource,
    logicalGroupId: hostProject.logicalGroupId,
    projectName: customName?.displayName ?? hostProject.projectName,
    projectCustomName: customName?.customName ?? null,
    hostsByServerId: new Map(),
  };
  groups.set(hostProject.viewKey, created);
  return created;
}

function addHostGroup(
  group: ProjectGroup,
  input: {
    host: ProjectHost;
    hostProject: HostProjectListItem;
    placement: HostProjectListItem["hosts"][number];
    customName: ReturnType<typeof findProjectMetadata>;
    projectRoot: string;
  },
): void {
  const { host, hostProject, placement, customName, projectRoot } = input;
  const projectId = placement.projectId;
  const hostKey = `${host.serverId}:${projectId}`;
  if (group.hostsByServerId.has(hostKey)) return;
  group.hostsByServerId.set(hostKey, {
    serverId: host.serverId,
    projectId,
    projectName: customName?.displayName ?? hostProject.projectName,
    projectCustomName: customName?.customName ?? null,
    serverName: host.serverName,
    isOnline: host.isOnline,
    workspaces: [],
    customIconRevision: placement.customIconRevision,
    iconRevision: placement.iconRevision,
    logicalGroupId: customName?.logicalGroupId ?? placement.logicalGroupId ?? null,
    logicalGroupRevision: customName?.logicalGroupRevision ?? placement.logicalGroupRevision ?? 0,
    projectRoot,
  });
}

function addHostProjects(
  groups: Map<string, ProjectGroup>,
  host: ProjectHost,
  hostProjects: HostProjectListItem[],
): void {
  const repoRootByProjectId = new Map(
    host.projects.map((project) => [project.projectId, project.projectRootPath]),
  );

  for (const hostProject of hostProjects) {
    for (const placement of hostProject.hosts) {
      if (placement.serverId !== host.serverId) continue;
      const projectId = placement.projectId;
      const customName = findProjectMetadata(host, projectId);
      const group = ensureProjectGroup(groups, hostProject, customName);
      addHostGroup(group, {
        host,
        hostProject,
        placement,
        customName,
        projectRoot: repoRootByProjectId.get(projectId) ?? "",
      });
    }
  }
}

function attachHostWorkspaces(
  groups: Map<string, ProjectGroup>,
  host: ProjectHost,
  hostProjects: HostProjectListItem[],
): void {
  const projectViewKeyByProjectId = new Map(
    hostProjects.flatMap((project) =>
      project.hosts
        .filter((placement) => placement.serverId === host.serverId && placement.projectId)
        .map((placement) => [placement.projectId!, project.viewKey] as const),
    ),
  );

  for (const workspace of host.workspaces) {
    if (workspace.projectId === null) continue;
    const key = projectViewKeyByProjectId.get(workspace.projectId);
    if (key)
      groups
        .get(key)
        ?.hostsByServerId.get(`${host.serverId}:${workspace.projectId}`)
        ?.workspaces.push(workspace);
  }
}

export function buildProjects(input: BuildProjectsInput): BuildProjectsResult {
  const groups = new Map<string, ProjectGroup>();
  const projectEntries = buildHostProjectEntries(input.hosts);

  for (const host of input.hosts) {
    const hostProjects = projectEntries.filter((project) =>
      project.hosts.some((placement) => placement.serverId === host.serverId),
    );
    addHostProjects(groups, host, hostProjects);
    attachHostWorkspaces(groups, host, hostProjects);
  }

  const projects = Array.from(groups.values()).map(toProjectSummary);
  projects.sort((left, right) => {
    const name = left.projectName.localeCompare(right.projectName);
    if (name !== 0) {
      return name;
    }
    return left.viewKey.localeCompare(right.viewKey);
  });

  const unownedWorkspaces = input.hosts.flatMap((host) =>
    host.workspaces
      .filter((workspace) => workspace.projectId === null)
      .map((workspace) => ({
        serverId: host.serverId,
        serverName: host.serverName,
        workspace: toWorkspaceSummary(workspace),
      })),
  );

  return { projects, unownedWorkspaces };
}
