import { useCallback } from "react";
import type { RedirectIfArchivingActiveWorkspaceInput } from "@/utils/workspace-archive-redirect";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import {
  useWorkspaceArchive,
  type WorkspaceArchiveStarted,
} from "@/workspace/use-workspace-archive";
import { isWorkspaceListed, type WorkspaceArchiveTarget } from "@/workspace/workspace-archive";

// The redirect compares descriptor ids; the route's id is not guaranteed to equal one (see
// use-global-workspace-pin-action.ts), so resolve it through the session store.
function readActiveDescriptorSelection(
  archived: WorkspaceArchiveStarted,
): RedirectIfArchivingActiveWorkspaceInput["activeWorkspaceSelection"] {
  const selection = getFocusedWorkspaceSelection();
  if (!selection) {
    return null;
  }
  const workspaces = useSessionStore.getState().sessions[selection.serverId]?.workspaces;
  const key = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: selection.workspaceId,
  });
  const descriptor = key ? workspaces?.get(key) : undefined;
  if (descriptor) return { serverId: selection.serverId, workspaceId: descriptor.id };
  if (
    selection.serverId === archived.serverId &&
    selection.workspaceId === archived.routeWorkspaceId
  ) {
    return { serverId: archived.serverId, workspaceId: archived.workspaceId };
  }
  return selection;
}

export interface WorkspaceArchiveAction {
  /** False when no workspace is targeted, or the targeted one is already archiving. */
  canArchive: boolean;
  /** Starts the archive for the targeted workspace. Returns false when nothing was started. */
  archive: () => boolean;
}

/**
 * Archives a specific workspace and redirects if that workspace is currently focused on screen.
 */
export function useWorkspaceArchiveAction(
  workspace: WorkspaceArchiveTarget | null,
): WorkspaceArchiveAction {
  const serverId = workspace?.serverId ?? null;
  const routeWorkspaceId = workspace?.workspaceId ?? null;
  // `id` is the descriptor id, not the route id; see use-global-workspace-pin-action.ts.
  const fields = useWorkspaceFields(serverId, routeWorkspaceId, (descriptor) => ({
    id: descriptor.id,
    workspaceKind: descriptor.workspaceKind,
    workspaceDirectory: descriptor.workspaceDirectory,
    name: descriptor.name,
    archivingAt: descriptor.archivingAt,
    diffStat: descriptor.diffStat,
  }));

  // The archive starts after the host answers and you confirm, by which time the caller that began
  // it may be gone (a resize swaps it, and on native switching workspaces unmounts it), and you may
  // have left workspace routes. So the redirect reads the focused route now, not this render's.
  const redirectAfterArchive = useCallback((archived: WorkspaceArchiveStarted) => {
    redirectIfArchivingActiveWorkspace({
      ...archived,
      activeWorkspaceSelection: readActiveDescriptorSelection(archived),
    });
  }, []);

  const archiveController = useWorkspaceArchive(
    serverId && fields
      ? {
          serverId,
          workspaceId: fields.id,
          routeWorkspaceId: routeWorkspaceId ?? undefined,
          workspaceKind: fields.workspaceKind,
          workspaceDirectory: fields.workspaceDirectory,
          name: fields.name,
          diffStat: fields.diffStat,
          onArchiveStarted: redirectAfterArchive,
        }
      : null,
  );

  const canArchive = fields !== null && fields.archivingAt === null;

  const archive = useCallback(() => {
    if (!canArchive || !serverId) {
      return false;
    }
    // Archiving hides its target immediately. Read the store in case this runs again before
    // React renders that update.
    if (!isWorkspaceListed({ serverId, workspaceId: fields.id })) {
      return false;
    }
    archiveController.archive();
    return true;
  }, [archiveController, canArchive, fields, serverId]);

  return { canArchive, archive };
}
