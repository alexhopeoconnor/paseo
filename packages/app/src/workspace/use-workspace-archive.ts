import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-context";
import {
  confirmRiskyWorktreeArchive,
  createWorktreeArchiveWarningLabels,
  readWorktreeArchiveRisk,
  type WorktreeArchiveWarningLabels,
} from "@/git/worktree-archive-warning";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceArchiveRedirectSnapshot } from "@/utils/workspace-archive-navigation";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { getCurrentWorkspaceArchiveImpact } from "@/workspace/archive-impact";
import { archiveWorkspaceWithUndo, supportsWorkspaceArchiveUndo } from "@/workspace/archive-undo";
import {
  archiveWorkspaceOptimistically,
  isWorkspaceArchiveAttemptPending,
  isWorkspaceArchiveIndicatorVisible,
  isWorkspaceListed,
  runWorkspaceArchiveAttempt,
  subscribeWorkspaceArchiveAttempts,
  type WorkspaceArchiveConfirmContext,
  type WorkspaceArchiveTarget,
} from "@/workspace/workspace-archive";

function purgeArchivedWorkspaceState(input: { serverId: string; workspaceId: string }): void {
  const workspaceKey = buildWorkspaceTabPersistenceKey(input);
  if (workspaceKey) {
    useWorkspaceLayoutStore.getState().purgeWorkspace(workspaceKey);
  }
}

function captureWorkspaceArchiveRedirectSnapshot(
  workspace: WorkspaceArchiveTarget,
): WorkspaceArchiveRedirectSnapshot | null {
  const descriptor = selectWorkspace(
    useSessionStore.getState(),
    workspace.serverId,
    workspace.workspaceId,
  );
  if (!descriptor) {
    return null;
  }
  return {
    serverId: workspace.serverId,
    id: descriptor.id,
    projectId: descriptor.projectId,
    projectDisplayName: descriptor.projectDisplayName,
    projectRootPath: descriptor.projectRootPath,
    workspaceDirectory: descriptor.workspaceDirectory,
  };
}

export interface WorkspaceArchiveStarted extends WorkspaceArchiveTarget {
  archivedWorkspaceSnapshot: WorkspaceArchiveRedirectSnapshot | null;
  routeWorkspaceId?: string;
}

export interface ArchiveWorkspaceInput {
  serverId: string;
  workspaceId: string;
  /** Route alias captured before optimistic removal makes its descriptor unavailable. */
  routeWorkspaceId?: string;
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  workspaceDirectory: string;
  name: string;
  /** Labels the warning's line counts. Whether to warn comes from the host's git state. */
  diffStat?: { additions: number; deletions: number } | null;
  warningLabels?: WorktreeArchiveWarningLabels;
  /** Runs once the host confirms the archive and the row is gone, with archived route data. */
  onArchiveStarted: (workspace: WorkspaceArchiveStarted) => void;
  onSetHiding?: (hiding: boolean) => void;
}

export interface WorkspaceArchiveController {
  archive: () => void;
  /** True from the press until the archive starts or you cancel it, wherever it was pressed. */
  isConfirming: boolean;
  /** True only after a brief delay while waiting on the host's pre-archive check. */
  isShowingArchiveIndicator: boolean;
}

export function useWorkspaceArchive(input: ArchiveWorkspaceInput): WorkspaceArchiveController {
  const {
    serverId,
    workspaceId,
    routeWorkspaceId,
    workspaceKind,
    workspaceDirectory,
    name,
    diffStat,
    warningLabels: customWarningLabels,
    onArchiveStarted,
    onSetHiding,
  } = input;
  const { t } = useTranslation();
  const toast = useToast();
  const warningLabels = useMemo(
    () => customWarningLabels ?? createWorktreeArchiveWarningLabels(t),
    [customWarningLabels, t],
  );
  // The archive starts after the host answers and you confirm. By then you may have opened another
  // workspace, so the redirect reads the selection from the latest render.
  const onArchiveStartedRef = useRef(onArchiveStarted);
  onArchiveStartedRef.current = onArchiveStarted;

  const archiveWorkspaceRecord = useCallback(
    async (options?: { force: boolean }) => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) {
        toast.error(t("sidebar.workspace.toasts.hostDisconnected"));
        return;
      }
      const workspace = { serverId, workspaceId };
      // Optimistic archive removes the row. Keep only immutable route fields from the
      // archive target before that hide; success is still established by the gate below.
      const archivedWorkspaceSnapshot = captureWorkspaceArchiveRedirectSnapshot(workspace);
      onSetHiding?.(true);
      try {
        let outcome: "archived" | "canceled";
        if (supportsWorkspaceArchiveUndo(serverId)) {
          outcome = await archiveWorkspaceWithUndo({
            client,
            workspace,
            force: options?.force,
            toast,
            onArchiveCommitted: () => purgeArchivedWorkspaceState(workspace),
          });
        } else {
          // COMPAT(workspaceArchiveUndo): hosts before v0.15.3 cannot undo; remove after 2027-05-06.
          outcome = await archiveWorkspaceOptimistically({
            client,
            workspace,
            force: options?.force,
          });
          if (outcome === "archived") purgeArchivedWorkspaceState(workspace);
        }
        // A failed, canceled, or undone archive leaves the row listed. Redirect only
        // after the host confirms the archive and nothing restored the workspace,
        // so a partial failure keeps its current route visible for a retry.
        if (outcome === "archived" && !isWorkspaceListed(workspace)) {
          onArchiveStartedRef.current({
            ...workspace,
            routeWorkspaceId,
            archivedWorkspaceSnapshot,
          });
        }
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("sidebar.workspace.toasts.archiveFailed"),
        );
      } finally {
        onSetHiding?.(false);
      }
    },
    [onSetHiding, routeWorkspaceId, serverId, t, toast, workspaceId],
  );

  // Ask the host what the archive would lose (combined with any running agents).
  const confirmWorktreeArchive = useCallback(
    async (context: WorkspaceArchiveConfirmContext): Promise<{ force: boolean } | null> => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) {
        toast.error(t("sidebar.workspace.toasts.hostDisconnected"));
        return null;
      }
      const risk = await readWorktreeArchiveRisk(client, workspaceDirectory).catch(
        (error: unknown) => {
          toast.error(
            error instanceof Error ? error.message : t("sidebar.workspace.toasts.archiveFailed"),
          );
          return null;
        },
      );
      if (!risk) {
        return null;
      }
      const { runningAgentCount } = getCurrentWorkspaceArchiveImpact({ serverId, workspaceId });
      const confirmed = await confirmRiskyWorktreeArchive(
        {
          workspaceName: name,
          diffStat,
          ...risk,
          ...(runningAgentCount > 0 ? { runningAgentCount } : {}),
        },
        warningLabels,
        { onPromptOpen: context.onAwaitingConfirmation },
      );
      return confirmed ? { force: risk.isDirty === true } : null;
    },
    [diffStat, name, serverId, t, toast, warningLabels, workspaceDirectory, workspaceId],
  );

  const confirmRunningAgentsArchive = useCallback(
    async (context: WorkspaceArchiveConfirmContext): Promise<{ force: boolean } | null> => {
      const { runningAgentCount } = getCurrentWorkspaceArchiveImpact({ serverId, workspaceId });
      if (runningAgentCount === 0) {
        return { force: false };
      }
      const confirmed = await confirmRiskyWorktreeArchive(
        {
          workspaceName: name,
          runningAgentCount,
        },
        warningLabels,
        { onPromptOpen: context.onAwaitingConfirmation },
      );
      return confirmed ? { force: false } : null;
    },
    [name, serverId, warningLabels, workspaceId],
  );

  const readIsConfirming = useCallback(
    () => isWorkspaceArchiveAttemptPending({ serverId, workspaceId }),
    [serverId, workspaceId],
  );
  const isConfirming = useSyncExternalStore(
    subscribeWorkspaceArchiveAttempts,
    readIsConfirming,
    readIsConfirming,
  );
  const readIsShowingArchiveIndicator = useCallback(
    () => isWorkspaceArchiveIndicatorVisible({ serverId, workspaceId }),
    [serverId, workspaceId],
  );
  const isShowingArchiveIndicator = useSyncExternalStore(
    subscribeWorkspaceArchiveAttempts,
    readIsShowingArchiveIndicator,
    readIsShowingArchiveIndicator,
  );

  const archive = useCallback(() => {
    let confirm:
      | ((context: WorkspaceArchiveConfirmContext) => Promise<{ force: boolean } | null>)
      | undefined;
    if (workspaceKind === "worktree") {
      confirm = confirmWorktreeArchive;
    } else if (getCurrentWorkspaceArchiveImpact({ serverId, workspaceId }).runningAgentCount > 0) {
      confirm = confirmRunningAgentsArchive;
    }
    void runWorkspaceArchiveAttempt({
      workspace: { serverId, workspaceId },
      confirm,
      archive: archiveWorkspaceRecord,
    });
  }, [
    archiveWorkspaceRecord,
    confirmRunningAgentsArchive,
    confirmWorktreeArchive,
    serverId,
    workspaceId,
    workspaceKind,
  ]);

  return {
    archive,
    isConfirming,
    isShowingArchiveIndicator,
  };
}
