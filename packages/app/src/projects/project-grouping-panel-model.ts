import type {
  ProjectGroupInspectionResult,
  ProjectGroupInspectionStatus,
} from "@getpaseo/client/project-grouping";

export interface GroupingPanelProject {
  projectId: string;
  projectDisplayName: string;
  projectCustomName: string | null;
  projectRootPath: string;
  projectKind: string;
  logicalGroupId: string | null;
  logicalGroupRevision: number;
}

export type GroupingPanelListRead =
  | { status: "ready"; supported: boolean; projects: readonly GroupingPanelProject[] }
  | { status: "unavailable" | "unsupported" | "failed"; detail?: string };

export interface GroupingPanelSelectedHost {
  serverId: string;
  projectId: string;
  hostName: string;
  projectName: string;
  projectRootPath: string;
  projectKind: string;
  expectedRevision: number;
}

export interface GroupingPanelConfiguredHost {
  serverId: string;
  hostName: string;
}

export interface GroupingPanelCachedProject {
  serverId: string;
  projectId: string;
  hostName: string;
  projectName: string;
  projectRootPath: string;
  projectKind: string;
  logicalGroupId: string | null;
  logicalGroupRevision: number;
}

export interface GroupingPanelMember {
  workspaceCount?: number | "loading" | "unavailable";
  key: string;
  serverId: string;
  projectId: string;
  hostName: string;
  projectName: string;
  projectRootPath: string;
  projectKind: string;
  expectedRevision: number;
}

export interface GroupingPanelIssue {
  key: string;
  serverId: string;
  hostName: string;
  status: Exclude<ProjectGroupInspectionStatus, "confirmed">;
  detail?: string;
}

export interface GroupingPanelCandidate {
  suggested?: boolean;
  key: string;
  serverId: string;
  projectId: string;
  hostName: string;
  projectName: string;
  projectRootPath: string;
  projectKind: string;
  expectedRevision: number;
  logicalGroupId: string | null;
  disabledReason?: "other_group" | "host_member" | "host_selected";
}

export interface ProjectGroupingPanelModel {
  members: GroupingPanelMember[];
  issues: GroupingPanelIssue[];
  candidates: GroupingPanelCandidate[];
}

interface PanelInput {
  groupId: string | null;
  selectedHost: GroupingPanelSelectedHost;
  hosts: readonly GroupingPanelConfiguredHost[];
  inspection: ProjectGroupInspectionResult | null;
  lists: ReadonlyMap<string, GroupingPanelListRead>;
  cachedProjects: readonly GroupingPanelCachedProject[];
}

function identityKey(serverId: string, projectId: string): string {
  return `${serverId}:${projectId}`;
}

function projectNameOf(project: {
  projectCustomName: string | null;
  projectDisplayName: string;
}): string {
  return project.projectCustomName ?? project.projectDisplayName;
}

function hostNameLookup(input: PanelInput): (serverId: string, fallback?: string) => string {
  const names = new Map(input.hosts.map((host) => [host.serverId, host.hostName]));
  names.set(input.selectedHost.serverId, input.selectedHost.hostName);
  return (serverId, fallback) => names.get(serverId) ?? fallback ?? serverId;
}

function cachedByServer(input: PanelInput): Map<string, GroupingPanelCachedProject> {
  return new Map(
    input.cachedProjects.map((project) => [
      identityKey(project.serverId, project.projectId),
      project,
    ]),
  );
}

function groupServerIds(input: PanelInput): Set<string> {
  const ids = new Set<string>();
  if (!input.groupId) return ids;
  for (const project of input.cachedProjects) {
    if (project.logicalGroupId === input.groupId) ids.add(project.serverId);
  }
  for (const [serverId, read] of input.lists) {
    if (read.status !== "ready") continue;
    if (read.projects.some((project) => project.logicalGroupId === input.groupId)) {
      ids.add(serverId);
    }
  }
  return ids;
}

function listedProject(
  input: PanelInput,
  serverId: string,
  projectId: string,
): GroupingPanelProject | undefined {
  const read = input.lists.get(serverId);
  if (read?.status !== "ready") return undefined;
  return read.projects.find((project) => project.projectId === projectId);
}

function memberProjectName(
  listed: GroupingPanelProject | undefined,
  fallback: GroupingPanelCachedProject | undefined,
  projectId: string,
): string {
  if (listed) return projectNameOf(listed);
  if (fallback) return fallback.projectName;
  return projectId;
}

function memberProjectRoot(
  listed: GroupingPanelProject | undefined,
  fallback: GroupingPanelCachedProject | undefined,
): string {
  if (listed) return listed.projectRootPath;
  if (fallback) return fallback.projectRootPath;
  return "";
}

function memberProjectKind(
  listed: GroupingPanelProject | undefined,
  fallback: GroupingPanelCachedProject | undefined,
): string {
  if (listed) return listed.projectKind;
  if (fallback) return fallback.projectKind;
  return "unknown";
}

function memberRevision(
  listed: GroupingPanelProject | undefined,
  fallback: GroupingPanelCachedProject | undefined,
): number {
  if (listed) return listed.logicalGroupRevision;
  if (fallback) return fallback.logicalGroupRevision;
  return 0;
}

function buildMembers(
  input: PanelInput,
  hostName: (serverId: string, fallback?: string) => string,
): GroupingPanelMember[] {
  if (!input.groupId || !input.inspection) return [];
  const cached = cachedByServer(input);
  const members: GroupingPanelMember[] = [];
  for (const result of input.inspection.results) {
    if (result.status !== "confirmed" || !result.projectId) continue;
    const listed = listedProject(input, result.serverId, result.projectId);
    const fallback = cached.get(identityKey(result.serverId, result.projectId));
    members.push({
      key: identityKey(result.serverId, result.projectId),
      serverId: result.serverId,
      projectId: result.projectId,
      hostName: hostName(result.serverId, fallback?.hostName),
      projectName: memberProjectName(listed, fallback, result.projectId),
      projectRootPath: memberProjectRoot(listed, fallback),
      projectKind: memberProjectKind(listed, fallback),
      expectedRevision: memberRevision(listed, fallback),
    });
  }
  return members.sort(
    (left, right) =>
      left.hostName.localeCompare(right.hostName) ||
      left.projectName.localeCompare(right.projectName),
  );
}

function issueIsRelevant(
  input: PanelInput,
  status: ProjectGroupInspectionStatus,
  serverId: string,
  groupServers: ReadonlySet<string>,
): boolean {
  if (status !== "absent") return true;
  return serverId === input.selectedHost.serverId || groupServers.has(serverId);
}

function buildIssues(
  input: PanelInput,
  hostName: (serverId: string, fallback?: string) => string,
): GroupingPanelIssue[] {
  if (!input.groupId || !input.inspection) {
    return buildListIssues(input, hostName);
  }
  const groupServers = groupServerIds(input);
  const issues: GroupingPanelIssue[] = [];
  for (const result of input.inspection.results) {
    if (result.status === "confirmed") continue;
    if (!issueIsRelevant(input, result.status, result.serverId, groupServers)) continue;
    const fallback = input.cachedProjects.find(
      (project) =>
        project.serverId === result.serverId &&
        (project.logicalGroupId === input.groupId || project.projectId === result.projectId),
    );
    const status: GroupingPanelIssue["status"] = result.status;
    issues.push({
      key: result.serverId,
      serverId: result.serverId,
      hostName: hostName(result.serverId, fallback?.hostName),
      status,
      ...(result.detail ? { detail: result.detail } : {}),
    });
  }
  return issues.sort((left, right) => left.hostName.localeCompare(right.hostName));
}

function buildListIssues(
  input: PanelInput,
  hostName: (serverId: string, fallback?: string) => string,
): GroupingPanelIssue[] {
  const issues: GroupingPanelIssue[] = [];
  for (const [serverId, read] of input.lists) {
    if (read.status === "ready") continue;
    issues.push({
      key: serverId,
      serverId,
      hostName: hostName(serverId),
      status: read.status,
      detail: read.detail,
    });
  }
  return issues.sort((left, right) => left.hostName.localeCompare(right.hostName));
}

function candidateDisabledReason(
  project: GroupingPanelProject,
  groupId: string | null,
): GroupingPanelCandidate["disabledReason"] {
  if (!project.logicalGroupId) return undefined;
  if (groupId && project.logicalGroupId === groupId) return undefined;
  return "other_group";
}

function buildCandidates(
  input: PanelInput,
  hostName: (serverId: string, fallback?: string) => string,
  memberServerIds: ReadonlySet<string>,
  inspectionByServer: ReadonlyMap<string, { status: ProjectGroupInspectionStatus }>,
): GroupingPanelCandidate[] {
  const candidates: GroupingPanelCandidate[] = [];
  const normalize = (name: string) => name.toLowerCase().replace(/[\s_-]/g, "");
  const selectedName = normalize(input.selectedHost.projectName);
  for (const [serverId, read] of input.lists) {
    if (read.status !== "ready" || !read.supported) continue;
    if (serverId === input.selectedHost.serverId) continue;
    if (memberServerIds.has(serverId)) continue;
    if (input.groupId) {
      if (inspectionByServer.get(serverId)?.status !== "absent") continue;
      if (read.projects.some((project) => project.logicalGroupId === input.groupId)) continue;
    }
    for (const project of read.projects) {
      if (input.groupId && project.logicalGroupId === input.groupId) continue;
      const suggested =
        (input.selectedHost.projectRootPath !== "" &&
          project.projectRootPath === input.selectedHost.projectRootPath) ||
        (selectedName !== "" && normalize(projectNameOf(project)) === selectedName);
      candidates.push({
        ...(suggested ? { suggested: true } : {}),
        key: identityKey(serverId, project.projectId),
        serverId,
        projectId: project.projectId,
        hostName: hostName(serverId),
        projectName: projectNameOf(project),
        projectRootPath: project.projectRootPath,
        projectKind: project.projectKind,
        expectedRevision: project.logicalGroupRevision,
        logicalGroupId: project.logicalGroupId,
        ...(candidateDisabledReason(project, input.groupId)
          ? { disabledReason: "other_group" as const }
          : {}),
      });
    }
  }
  return candidates.sort(
    (left, right) =>
      Number(!!right.suggested) - Number(!!left.suggested) ||
      left.hostName.localeCompare(right.hostName) ||
      left.projectName.localeCompare(right.projectName) ||
      left.projectRootPath.localeCompare(right.projectRootPath),
  );
}

/**
 * Merges the authoritative group inspection with each host's authoritative project
 * list. Cached descriptors only supply display fallback and scope; they never make
 * a host a confirmed member.
 */
export function buildProjectGroupingPanelModel(input: PanelInput): ProjectGroupingPanelModel {
  const hostName = hostNameLookup(input);
  const members = buildMembers(input, hostName);
  const inspectionByServer = new Map(
    (input.inspection?.results ?? []).map((result) => [result.serverId, result]),
  );
  const memberServerIds = new Set(members.map((member) => member.serverId));
  return {
    members,
    issues: buildIssues(input, hostName),
    candidates: buildCandidates(input, hostName, memberServerIds, inspectionByServer),
  };
}

export function selectedHostIsMember(
  members: readonly GroupingPanelMember[],
  selectedHost: Pick<GroupingPanelSelectedHost, "serverId" | "projectId">,
): boolean {
  return members.some(
    (member) =>
      member.serverId === selectedHost.serverId && member.projectId === selectedHost.projectId,
  );
}
