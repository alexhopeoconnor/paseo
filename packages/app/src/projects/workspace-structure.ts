import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { projectDisplayNameFromProjectId } from "@/utils/project-display-name";
import { compareNames, compareText } from "@/utils/collation";

export interface WorkspaceStructureHostPlacement {
  serverId: string;
  projectId: string;
  iconWorkingDir: string;
  worktreeSupport: "supported" | "unsupported" | "unknown";
  customIconRevision?: string | null;
  iconRevision?: string;
  logicalGroupId?: string | null;
  logicalGroupRevision?: number;
}

export type ProjectGroupingSource = "logical" | "equivalence" | "placement";

export interface WorkspaceStructureProject {
  viewKey: string;
  /** Every member's stable automatic/placement key, used to preserve old filters/collapse. */
  memberViewKeys?: string[];
  groupingSource?: ProjectGroupingSource;
  logicalGroupId?: string | null;
  projectKey: string | null;
  projectName: string;
  projectKind: WorkspaceDescriptor["projectKind"] | "unknown";
  iconWorkingDir: string;
  hosts: WorkspaceStructureHostPlacement[];
  workspaceKeys: string[];
}

export interface WorkspaceStructure {
  projects: WorkspaceStructureProject[];
  /** Workspaces that belong to no project, across every host, in the active sort. */
  unownedWorkspaceKeys: string[];
}

interface WorkspaceStructureSession {
  serverId: string;
  projects: Iterable<ProjectDescriptor>;
  workspaces: Iterable<WorkspaceDescriptor>;
}

export type WorkspaceSort = "manual" | "created" | "lastPrompt";

interface WorkspaceSortItem {
  workspaceName: string;
  workspaceKey: string;
  sortTime: number;
}

interface ProjectDraft {
  viewKey: string;
  memberViewKeys: Set<string>;
  groupingSource: ProjectGroupingSource;
  logicalGroupId: string | null;
  projectKey: string | null;
  projectName: string;
  hasCustomName: boolean;
  projectKind: WorkspaceDescriptor["projectKind"];
  iconWorkingDir: string;
  hosts: Map<string, WorkspaceStructureHostPlacement>;
  workspaces: WorkspaceSortItem[];
}

interface BaseProjectView {
  viewKey: string;
  memberViewKey: string;
  groupingSource: Exclude<ProjectGroupingSource, "logical">;
}

/**
 * The single app boundary that turns host-local projects into grouped display projects, and
 * collects the workspaces that belong to no project into one list across hosts.
 */
export function buildWorkspaceStructure(input: {
  sessions: WorkspaceStructureSession[];
  workspaceSort?: WorkspaceSort;
}): WorkspaceStructure {
  const byProject = new Map<string, ProjectDraft>();
  const projectEntries: Array<{ serverId: string; project: ProjectDescriptor }> = [];
  const keyCountsByServer = new Map<string, Map<string, number>>();
  const viewKeyByServerProjectId = new Map<string, Map<string, string>>();

  for (const session of input.sessions) {
    for (const project of session.projects) {
      projectEntries.push({ serverId: session.serverId, project });
      const sharedKey = project.projectKey ?? null;
      if (sharedKey) {
        const counts = getOrCreate(keyCountsByServer, session.serverId, () => new Map());
        counts.set(sharedKey, (counts.get(sharedKey) ?? 0) + 1);
      }
    }
  }

  const allocatedViewKeys = new Set(
    projectEntries.flatMap(({ project }) => (project.projectKey ? [project.projectKey] : [])),
  );

  for (const { serverId, project } of projectEntries) {
    const base = resolveBaseProjectView({
      keyCountsByServer,
      allocatedViewKeys,
      serverId,
      project,
    });
    const viewKey = project.logicalGroupId
      ? createProjectViewKey({ kind: "logical", logicalGroupId: project.logicalGroupId })
      : base.viewKey;
    allocatedViewKeys.add(viewKey);
    addProjectToView({
      byProject,
      viewKey,
      base,
      logicalGroupId: project.logicalGroupId ?? null,
      serverId,
      project,
    });
    getOrCreate(viewKeyByServerProjectId, serverId, () => new Map()).set(
      project.projectId,
      viewKey,
    );
  }

  const unownedWorkspaces: WorkspaceSortItem[] = [];
  for (const session of input.sessions) {
    for (const workspace of session.workspaces) {
      const item: WorkspaceSortItem = {
        sortTime: workspaceSortTime(workspace, input.workspaceSort),
        workspaceName: workspace.name,
        workspaceKey: `${session.serverId}:${workspace.id}`,
      };
      if (workspace.projectId === null) {
        unownedWorkspaces.push(item);
        continue;
      }
      const viewKey = viewKeyByServerProjectId.get(session.serverId)?.get(workspace.projectId);
      if (!viewKey) continue;
      byProject.get(viewKey)?.workspaces.push(item);
    }
  }
  const compareWorkspaces = input.workspaceSort
    ? compareWorkspaceTimes
    : compareWorkspaceStructureItems;

  const projects = Array.from(byProject.values())
    .map((draft) => ({
      viewKey: draft.viewKey,
      memberViewKeys: Array.from(draft.memberViewKeys),
      groupingSource: draft.groupingSource,
      logicalGroupId: draft.logicalGroupId,
      projectKey: draft.projectKey,
      projectName: draft.projectName,
      projectKind: draft.projectKind,
      iconWorkingDir: draft.iconWorkingDir,
      hosts: Array.from(draft.hosts.values()),
      workspaceKeys: draft.workspaces
        .sort(compareWorkspaces)
        .map((workspace) => workspace.workspaceKey),
    }))
    .sort(
      (left, right) =>
        compareNames(left.projectName, right.projectName) ||
        compareText(left.viewKey, right.viewKey),
    );
  return {
    projects,
    unownedWorkspaceKeys: unownedWorkspaces
      .sort(compareWorkspaces)
      .map((workspace) => workspace.workspaceKey),
  };
}

export function createProjectViewKey(
  identity:
    | { kind: "equivalence"; projectKey: string }
    | { kind: "placement"; serverId: string; projectId: string }
    | { kind: "logical"; logicalGroupId: string },
): string {
  switch (identity.kind) {
    case "equivalence":
      return identity.projectKey;
    case "placement":
      return JSON.stringify([identity.serverId, identity.projectId]);
    case "logical":
      return JSON.stringify(["logical", identity.logicalGroupId]);
  }
}

function allocatePlacementViewKey(
  allocatedViewKeys: Set<string>,
  serverId: string,
  projectId: string,
): string {
  const legacyKey = createProjectViewKey({ kind: "placement", serverId, projectId });
  if (!allocatedViewKeys.has(legacyKey)) {
    allocatedViewKeys.add(legacyKey);
    return legacyKey;
  }

  for (let suffix = 0; ; suffix += 1) {
    const collisionKey = JSON.stringify(["placement", serverId, projectId, suffix]);
    if (allocatedViewKeys.has(collisionKey)) continue;
    allocatedViewKeys.add(collisionKey);
    return collisionKey;
  }
}

function resolveBaseProjectView(input: {
  keyCountsByServer: Map<string, Map<string, number>>;
  allocatedViewKeys: Set<string>;
  serverId: string;
  project: ProjectDescriptor;
}): BaseProjectView {
  const { keyCountsByServer, allocatedViewKeys, serverId, project } = input;
  const sharedKey = project.projectKey ?? null;
  const canUseSharedKey =
    sharedKey !== null && keyCountsByServer.get(serverId)?.get(sharedKey) === 1;
  if (canUseSharedKey) {
    return {
      viewKey: createProjectViewKey({ kind: "equivalence", projectKey: sharedKey }),
      memberViewKey: sharedKey,
      groupingSource: "equivalence",
    };
  }
  const placementKey = allocatePlacementViewKey(allocatedViewKeys, serverId, project.projectId);
  return {
    viewKey: placementKey,
    memberViewKey: placementKey,
    groupingSource: "placement",
  };
}

function addProjectToView(input: {
  byProject: Map<string, ProjectDraft>;
  viewKey: string;
  base: BaseProjectView;
  logicalGroupId: string | null;
  serverId: string;
  project: ProjectDescriptor;
}): void {
  const { byProject, viewKey, base, logicalGroupId, serverId, project } = input;
  const sharedKey = project.projectKey ?? null;
  const placement: WorkspaceStructureHostPlacement = {
    serverId,
    projectId: project.projectId,
    iconWorkingDir: project.projectRootPath,
    worktreeSupport: project.projectKind === "git" ? "supported" : "unsupported",
    customIconRevision: project.projectCustomIconRevision,
    iconRevision: project.projectIconRevision,
    ...(project.logicalGroupId ? { logicalGroupId: project.logicalGroupId } : {}),
    ...(project.logicalGroupRevision !== undefined
      ? { logicalGroupRevision: project.logicalGroupRevision }
      : {}),
  };
  const draft = byProject.get(viewKey);
  if (!draft) {
    byProject.set(viewKey, {
      viewKey,
      memberViewKeys: new Set([base.memberViewKey]),
      groupingSource: logicalGroupId ? "logical" : base.groupingSource,
      logicalGroupId,
      // An explicit logical group is not an automatic projectKey equivalence.
      projectKey: logicalGroupId ? null : sharedKey,
      projectName:
        project.projectCustomName ??
        project.projectDisplayName ??
        projectDisplayNameFromProjectId(project.projectId),
      hasCustomName: Boolean(project.projectCustomName),
      projectKind: project.projectKind,
      iconWorkingDir: project.projectRootPath,
      hosts: new Map([[`${serverId}:${project.projectId}`, placement]]),
      workspaces: [],
    });
  } else {
    draft.memberViewKeys.add(base.memberViewKey);
    if (logicalGroupId && !draft.logicalGroupId) {
      draft.logicalGroupId = logicalGroupId;
      draft.groupingSource = "logical";
      draft.projectKey = null;
    }
    if (project.projectCustomName && !draft.hasCustomName) {
      draft.projectName = project.projectCustomName;
      draft.hasCustomName = true;
    }
    draft.hosts.set(`${serverId}:${project.projectId}`, placement);
  }
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  map.set(key, value);
  return value;
}

function compareWorkspaceStructureItems(left: WorkspaceSortItem, right: WorkspaceSortItem): number {
  return (
    compareNames(left.workspaceName, right.workspaceName) ||
    compareText(left.workspaceKey, right.workspaceKey)
  );
}

export function workspaceSortTime(
  workspace: Pick<WorkspaceDescriptor, "createdAt" | "lastUserMessageAt">,
  sort: WorkspaceSort | undefined,
): number {
  if (!sort) return 0;
  const time =
    sort === "lastPrompt"
      ? (workspace.lastUserMessageAt ?? workspace.createdAt)
      : workspace.createdAt;
  return time?.getTime() ?? 0;
}

function compareWorkspaceTimes(left: WorkspaceSortItem, right: WorkspaceSortItem): number {
  return right.sortTime - left.sortTime || left.workspaceKey.localeCompare(right.workspaceKey);
}
