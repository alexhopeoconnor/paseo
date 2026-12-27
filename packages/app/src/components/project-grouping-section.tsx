import { router, type Href } from "expo-router";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ProjectGroupingError,
  type ProjectGroupInspectionResult,
} from "@getpaseo/client/project-grouping";
import { ProjectGroupingPanel } from "@/components/project-grouping-panel";
import { useProjects } from "@/hooks/use-projects";
import { useHostFeatureAvailability } from "@/runtime/host-features";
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
    projectKind: project.projectKind ?? "unknown",
    logicalGroupId: project.logicalGroupId,
    logicalGroupRevision: project.logicalGroupRevision,
  };
}

function resultDisposition(
  results: AppProjectGroupingResult["results"],
  memberCount: number,
): "complete" | "pending" | "terminal" {
  if (results.length !== memberCount) return "pending";
  if (results.every((entry) => entry.status === "confirmed")) return "complete";
  if (results.some((entry) => entry.status === "uncertain" || entry.status === "unavailable")) {
    return "pending";
  }
  return "terminal";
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
  pendingInspection: ProjectGroupInspectionResult | null;
  lists: ReadonlyMap<string, GroupingPanelListRead>;
  error: string | null;
}

const emptyReads: GroupingReads = {
  key: "",
  inspection: null,
  pendingInspection: null,
  lists: emptyLists,
  error: null,
};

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
  const { projects, refetch, runtimeStates } = useProjects();
  const featureAvailability = useHostFeatureAvailability(
    selectedHost.serverId,
    "logicalProjectGroups",
  );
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
  const pendingReadGroupId = pending?.logicalGroupId ?? null;
  const activeGroupId = currentGroupId ?? pendingGroupId;
  const connectionStatuses = useHostRuntimeConnectionStatuses(serverIds);
  // Only a current online hello can establish a legacy host. Otherwise let
  // the bound adapter report unavailable instead of prompting an upgrade.
  const supported =
    connectionStatuses.get(selectedHost.serverId) !== "online" || featureAvailability !== false;
  // Other clients can change membership without changing the selected group.
  // Only grouping and host changes invalidate these authoritative reads.
  const readKey = useMemo(
    () =>
      JSON.stringify([
        activeGroupId,
        pendingReadGroupId,
        Array.from(connectionStatuses),
        cachedProjects.map(({ serverId, projectId, logicalGroupId, logicalGroupRevision }) => [
          serverId,
          projectId,
          logicalGroupId,
          logicalGroupRevision,
        ]),
      ]),
    [activeGroupId, cachedProjects, connectionStatuses, pendingReadGroupId],
  );
  const [reads, setReads] = useState<GroupingReads | null>(null);
  const currentReads = supported && reads?.key === readKey ? reads : null;
  const {
    inspection: currentInspection,
    pendingInspection,
    lists: listReads,
    error: readsError,
  } = currentReads ?? emptyReads;
  const readsLoading = supported && serverIds.length > 0 && !currentReads;

  useEffect(() => {
    if (!supported || serverIds.length === 0) return;
    let cancelled = false;
    async function load() {
      try {
        const inspectionPromise = activeGroupId
          ? inspectAppProjectGroup({ logicalGroupId: activeGroupId, serverIds })
          : Promise.resolve(null);
        // An uncertain unlink can outlive the selected project's membership.
        // Keep checking its original group even after a move or complete unlink.
        const pendingPromise =
          pendingReadGroupId && pendingReadGroupId !== activeGroupId
            ? inspectAppProjectGroup({ logicalGroupId: pendingReadGroupId, serverIds })
            : inspectionPromise;
        const [inspection, pendingGroupInspection, entries] = await Promise.all([
          inspectionPromise,
          pendingPromise,
          Promise.all(serverIds.map(readHostProjects)),
        ]);
        if (!cancelled) {
          setReads({
            key: readKey,
            inspection,
            pendingInspection: pendingGroupInspection,
            lists: new Map(entries),
            error: null,
          });
        }
      } catch (cause) {
        if (!cancelled) {
          const error = cause instanceof Error ? cause.message : String(cause);
          setReads({
            key: readKey,
            inspection: null,
            pendingInspection: null,
            lists: emptyLists,
            error,
          });
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [activeGroupId, pendingReadGroupId, readKey, serverIds, supported]);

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

  const panelModel = useMemo(() => {
    const hosts = projects.flatMap((entry) => entry.hosts);
    const members = model.members.map((member): GroupingPanelMember => {
      const runtime = runtimeStates.find((state) => state.serverId === member.serverId);
      if (!runtime?.isOnline || runtime.error) return { ...member, workspaceCount: "unavailable" };
      if (runtime.isLoading || runtime.isFetching) return { ...member, workspaceCount: "loading" };
      const host = hosts.find(
        (entry) => entry.serverId === member.serverId && entry.projectId === member.projectId,
      );
      return { ...member, workspaceCount: host?.workspaceCount ?? "unavailable" };
    });
    return { ...model, members };
  }, [model, projects, runtimeStates]);

  const openWorkspaceForm = useCallback((member: GroupingPanelMember) => {
    if (typeof member.workspaceCount !== "number" || !member.projectRootPath) return;
    router.navigate(
      buildNewWorkspaceRoute({
        serverId: member.serverId,
        projectId: member.projectId,
        sourceDirectory: member.projectRootPath,
        displayName: member.projectName,
      }) as Href,
    );
  }, []);

  const [result, setResult] = useState<AppProjectGroupingResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pending || busy) return;
    const disposition = resultDisposition(pending.results, pending.members.length);
    if (disposition !== "pending") {
      // Retire terminal entries saved by older clients as well as new results.
      setResult(disposition === "complete" ? null : pending);
      forget(pending.operationId);
      return;
    }
    if (readsLoading || !pendingInspection) return;
    if (pendingInspection.logicalGroupId !== pending.logicalGroupId) return;
    const complete = pending.members.every((member) => {
      const host = pendingInspection.results.find((entry) => entry.serverId === member.serverId);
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
  }, [busy, forget, pending, pendingInspection, readsLoading]);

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
        const disposition = resultDisposition(next.results, input.members.length);
        if (disposition === "complete") {
          setResult(null);
          forget(operationId);
        } else if (disposition === "pending") {
          remember({
            operationId,
            action: input.action,
            logicalGroupId: input.logicalGroupId,
            members: input.members,
            results: next.results,
            updatedAt: Date.now(),
          });
        } else {
          // A terminal conflict needs a fresh user decision and revisions.
          // Preserve its result, rather than offering an identical futile retry.
          forget(operationId);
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
      model={panelModel}
      onNewWorkspace={openWorkspaceForm}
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
