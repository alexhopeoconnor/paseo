import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ProjectGroupingError,
  type ProjectGroupInspectionResult,
} from "@getpaseo/client/project-grouping";
import { ProjectGroupingPanel } from "@/components/project-grouping-panel";
import { useProjects } from "@/hooks/use-projects";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeConnectionStatuses, useHosts } from "@/runtime/host-runtime";
import type { ProjectHostEntry, ProjectSummary } from "@/utils/projects";
import {
  createLogicalGroupId,
  createProjectGroupingOperationId,
} from "@/projects/project-grouping-ids";
import {
  inspectAppProjectGroup,
  listAppProjectGroupingProjects,
  runAppProjectGrouping,
  type AppProjectGroupingProject,
  type AppProjectGroupingResult,
} from "@/projects/project-grouping";
import {
  buildProjectGroupingPanelModel,
  selectedHostIsMember,
  type GroupingPanelCandidate,
  type GroupingPanelCachedProject,
  type GroupingPanelConfiguredHost,
  type GroupingPanelListRead,
  type GroupingPanelMember,
} from "@/projects/project-grouping-panel-model";
import {
  latestPendingProjectGrouping,
  useProjectGroupingStore,
} from "@/stores/project-grouping-store";

function listReadFailure(cause: unknown): GroupingPanelListRead {
  if (cause instanceof ProjectGroupingError) {
    if (cause.code === "unsupported") {
      return { status: "unsupported", detail: cause.message };
    }
    if (cause.code === "unavailable") {
      return { status: "unavailable", detail: cause.message };
    }
  }
  return {
    status: "failed",
    detail: cause instanceof Error ? cause.message : String(cause),
  };
}

function toPanelProject(project: AppProjectGroupingProject) {
  return {
    projectId: project.projectId,
    projectDisplayName: project.projectDisplayName,
    projectCustomName: project.projectCustomName,
    projectRootPath: project.projectRootPath,
    projectKind: project.projectKind,
    logicalGroupId: project.logicalGroupId,
    logicalGroupRevision: project.logicalGroupRevision,
  };
}

function useConfiguredHosts(selectedHost: ProjectHostEntry): GroupingPanelConfiguredHost[] {
  const hosts = useHosts();
  return useMemo(() => {
    const entries = hosts
      .filter((host) => host.serverId.trim().length > 0)
      .map((host) => ({ serverId: host.serverId, hostName: host.label }));
    if (
      selectedHost.serverId.trim().length > 0 &&
      !entries.some((entry) => entry.serverId === selectedHost.serverId)
    ) {
      entries.push({ serverId: selectedHost.serverId, hostName: selectedHost.serverName });
    }
    return entries;
  }, [hosts, selectedHost.serverId, selectedHost.serverName]);
}

const emptyLists: ReadonlyMap<string, GroupingPanelListRead> = new Map();

interface GroupingReads {
  key: string;
  inspection: ProjectGroupInspectionResult | null;
  lists: ReadonlyMap<string, GroupingPanelListRead>;
  error?: string;
}

async function readHostProjects(
  serverId: string,
): Promise<readonly [string, GroupingPanelListRead]> {
  try {
    const result = await listAppProjectGroupingProjects(serverId);
    return [
      serverId,
      result.supported
        ? { status: "ready", supported: true, projects: result.projects.map(toPanelProject) }
        : { status: "unsupported" },
    ];
  } catch (cause) {
    return [serverId, listReadFailure(cause)];
  }
}

function useCachedProjects(projects: readonly ProjectSummary[]): GroupingPanelCachedProject[] {
  return useMemo(
    () =>
      projects.flatMap((project) =>
        project.hosts.map((host) => ({
          serverId: host.serverId,
          projectId: host.projectId,
          hostName: host.serverName,
          projectName: host.projectName,
          projectRootPath: host.repoRoot,
          projectKind: "unknown",
          logicalGroupId: host.logicalGroupId ?? null,
          logicalGroupRevision: host.logicalGroupRevision ?? 0,
        })),
      ),
    [projects],
  );
}

export function ProjectGroupingSection({
  project,
  selectedHost,
}: {
  project: ProjectSummary;
  selectedHost: ProjectHostEntry;
}) {
  const { projects, refetch } = useProjects();
  const supported = useHostFeature(selectedHost.serverId, "logicalProjectGroups");
  const remember = useProjectGroupingStore((state) => state.remember);
  const forget = useProjectGroupingStore((state) => state.forget);
  const pending = useProjectGroupingStore((state) =>
    latestPendingProjectGrouping(state, {
      serverId: selectedHost.serverId,
      projectId: selectedHost.projectId,
    }),
  );
  const configuredHosts = useConfiguredHosts(selectedHost);
  const cachedProjects = useCachedProjects(projects);
  const serverIds = useMemo(() => configuredHosts.map((host) => host.serverId), [configuredHosts]);
  const currentGroupId = selectedHost.logicalGroupId ?? project.logicalGroupId ?? null;
  const pendingGroupId = pending?.action === "link" ? pending.logicalGroupId : null;
  const activeGroupId = currentGroupId ?? pendingGroupId;
  const connectionStatuses = useHostRuntimeConnectionStatuses(serverIds);
  // Other clients can change membership without changing the selected group.
  // Only grouping and host changes invalidate these authoritative reads.
  const readKey = useMemo(
    () =>
      JSON.stringify([
        activeGroupId,
        Array.from(connectionStatuses),
        cachedProjects.map(({ serverId, projectId, logicalGroupId, logicalGroupRevision }) => [
          serverId,
          projectId,
          logicalGroupId,
          logicalGroupRevision,
        ]),
      ]),
    [activeGroupId, cachedProjects, connectionStatuses],
  );
  const [reads, setReads] = useState<GroupingReads | null>(null);
  const currentReads = supported && reads?.key === readKey ? reads : null;
  const currentInspection = currentReads?.inspection ?? null;
  const listReads = currentReads?.lists ?? emptyLists;
  const readsError = currentReads?.error ?? null;
  const readsLoading = supported && serverIds.length > 0 && !currentReads;

  useEffect(() => {
    if (!supported || serverIds.length === 0) return;
    let cancelled = false;
    async function load() {
      try {
        const [inspection, entries] = await Promise.all([
          activeGroupId
            ? inspectAppProjectGroup({ logicalGroupId: activeGroupId, serverIds })
            : null,
          Promise.all(serverIds.map(readHostProjects)),
        ]);
        if (!cancelled) setReads({ key: readKey, inspection, lists: new Map(entries) });
      } catch (cause) {
        if (!cancelled) {
          const error = cause instanceof Error ? cause.message : String(cause);
          setReads({ key: readKey, inspection: null, lists: emptyLists, error });
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [activeGroupId, readKey, serverIds, supported]);

  const selectedHostTarget = useMemo(() => {
    const read = listReads.get(selectedHost.serverId);
    const listed =
      read?.status === "ready"
        ? read.projects.find((entry) => entry.projectId === selectedHost.projectId)
        : undefined;
    return {
      serverId: selectedHost.serverId,
      projectId: selectedHost.projectId,
      hostName: selectedHost.serverName,
      projectName: selectedHost.projectName,
      projectRootPath: listed?.projectRootPath ?? selectedHost.repoRoot,
      projectKind: listed?.projectKind ?? "unknown",
      expectedRevision: listed?.logicalGroupRevision ?? selectedHost.logicalGroupRevision ?? 0,
    };
  }, [listReads, selectedHost]);

  const model = useMemo(
    () =>
      buildProjectGroupingPanelModel({
        groupId: activeGroupId,
        selectedHost: selectedHostTarget,
        hosts: configuredHosts,
        inspection: currentInspection,
        lists: listReads,
        cachedProjects,
      }),
    [
      activeGroupId,
      cachedProjects,
      configuredHosts,
      currentInspection,
      listReads,
      selectedHostTarget,
    ],
  );

  const [result, setResult] = useState<AppProjectGroupingResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pending || readsLoading || !currentInspection) return;
    if (activeGroupId !== pending.logicalGroupId) return;
    const complete = pending.members.every((member) => {
      const host = currentInspection.results.find((entry) => entry.serverId === member.serverId);
      if (!host) return false;
      if (pending.action === "link") {
        return host.status === "confirmed" && host.projectId === member.projectId;
      }
      return (
        host.status === "absent" ||
        (host.status === "confirmed" && host.projectId !== member.projectId)
      );
    });
    if (complete) {
      setResult(null);
      forget(pending.operationId);
    }
  }, [activeGroupId, currentInspection, forget, pending, readsLoading]);

  const execute = useCallback(
    async (input: {
      action: "link" | "unlink";
      logicalGroupId: string;
      operationId?: string;
      members: Array<{ serverId: string; projectId: string; expectedRevision: number }>;
    }) => {
      if (input.members.length === 0 || busy) return;
      setBusy(true);
      setError(null);
      const operationId = input.operationId ?? createProjectGroupingOperationId();
      remember({
        operationId,
        action: input.action,
        logicalGroupId: input.logicalGroupId,
        members: input.members,
        results: [],
        updatedAt: Date.now(),
      });
      try {
        const next = await runAppProjectGrouping({ ...input, operationId });
        setResult(next);
        const complete = next.results.every((entry) => entry.status === "confirmed");
        if (complete) {
          setResult(null);
          forget(operationId);
        } else {
          remember({
            operationId,
            action: input.action,
            logicalGroupId: input.logicalGroupId,
            members: input.members,
            results: next.results,
            updatedAt: Date.now(),
          });
        }
        void refetch();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(message);
        const invalidInput =
          cause instanceof ProjectGroupingError &&
          (cause.code === "invalid_input" ||
            cause.code === "duplicate_server" ||
            cause.code === "duplicate_project");
        const results = input.members.map(({ serverId, projectId }) => ({
          serverId,
          projectId,
          status: invalidInput ? ("failed" as const) : ("uncertain" as const),
          detail: message,
        }));
        if (invalidInput) {
          setResult({ operationId, logicalGroupId: input.logicalGroupId, results });
          forget(operationId);
        } else {
          remember({
            operationId,
            action: input.action,
            logicalGroupId: input.logicalGroupId,
            members: input.members,
            results,
            updatedAt: Date.now(),
          });
        }
      } finally {
        setBusy(false);
      }
    },
    [busy, forget, refetch, remember],
  );

  const linkSelected = useCallback(
    (candidates: readonly GroupingPanelCandidate[]) => {
      if (candidates.length === 0 || busy) return;
      const groupId = currentGroupId ?? pendingGroupId ?? createLogicalGroupId();
      const members = candidates.map(({ serverId, projectId, expectedRevision }) => ({
        serverId,
        projectId,
        expectedRevision,
      }));
      if (!selectedHostIsMember(model.members, selectedHost)) {
        members.unshift({
          serverId: selectedHost.serverId,
          projectId: selectedHost.projectId,
          expectedRevision: selectedHostTarget.expectedRevision,
        });
      }
      void execute({ action: "link", logicalGroupId: groupId, members });
    },
    [
      busy,
      currentGroupId,
      execute,
      model.members,
      pendingGroupId,
      selectedHost,
      selectedHostTarget,
    ],
  );

  const unlinkSelected = useCallback(
    (members: readonly GroupingPanelMember[]) => {
      if (!currentGroupId || members.length === 0 || busy) return;
      void execute({
        action: "unlink",
        logicalGroupId: currentGroupId,
        members: members.map(({ serverId, projectId, expectedRevision }) => ({
          serverId,
          projectId,
          expectedRevision,
        })),
      });
    },
    [busy, currentGroupId, execute],
  );

  const retry = useCallback(() => {
    if (!pending) return;
    void execute({
      action: pending.action,
      logicalGroupId: pending.logicalGroupId,
      operationId: pending.operationId,
      members: pending.members,
    });
  }, [execute, pending]);

  return (
    <ProjectGroupingPanel
      supported={supported}
      loading={readsLoading}
      currentGroupId={selectedHostIsMember(model.members, selectedHost) ? activeGroupId : null}
      canUnlink={Boolean(currentGroupId)}
      model={model}
      pending={pending}
      result={result}
      busy={busy}
      error={error ?? readsError}
      onLink={linkSelected}
      onUnlink={unlinkSelected}
      onRetry={retry}
    />
  );
}
