import type { PluginFileOpenSource } from "@getpaseo/plugin/client";
import { resolveFileOpenSourceForParentTab } from "@/screens/workspace/workspace-file-open-command";
import {
  collectAllTabs,
  FOCUSED_PANE_PLACEMENT,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import {
  createWorkspaceFileTabTarget,
  normalizeWorkspaceFileLocation,
  type WorkspaceFileLocation,
  type WorkspaceFileOpenRequest,
  type WorkspaceFileTabTarget,
} from "@/workspace/file-open";
import type { OpenConfirmedWorkspaceFile } from "@/workspace/file-open/hook";
import type { WorkspaceCommandContext } from "./host";

export interface WorkspaceFileCommands {
  /** Opens a file in the focused pane and reveals it. */
  open(location: WorkspaceFileLocation, parentTabId?: string | null): void;
  /** Opens a file in the main area or beside it, according to the user's preference. */
  openPreferred(input: { location: WorkspaceFileLocation; parentTabId?: string | null }): void;
  /** Opens a file the user asked for from inside a pane's tab. */
  openFromPane(input: {
    request: WorkspaceFileOpenRequest;
    paneId?: string | null;
    parentTabId: string | null;
    focusPaneBeforeOpen?: boolean;
  }): void;
}

const confirmedFileOpeners = new Map<string, OpenConfirmedWorkspaceFile>();

/**
 * Registers the mounted workspace screen's confirmed file-open dispatcher so direct
 * `model.commands.files.*` calls honor file panel confirmation and Codium retained capabilities.
 */
export function registerWorkspaceConfirmedFileOpener(
  workspaceKey: string,
  open: OpenConfirmedWorkspaceFile,
): () => void {
  confirmedFileOpeners.set(workspaceKey, open);
  return () => {
    if (confirmedFileOpeners.get(workspaceKey) === open) {
      confirmedFileOpeners.delete(workspaceKey);
    }
  };
}

function toFileTarget(location: WorkspaceFileLocation) {
  const normalized = normalizeWorkspaceFileLocation(location);
  return normalized ? createWorkspaceFileTabTarget(normalized) : null;
}

export function createWorkspaceFileCommands(
  context: WorkspaceCommandContext,
): WorkspaceFileCommands {
  const { workspaceKey, host, commands, live } = context;

  function resolveSource(
    parentTabId: string | null | undefined,
    fallback: PluginFileOpenSource,
  ): PluginFileOpenSource {
    if (!parentTabId) {
      return fallback;
    }
    const state = host.layout.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    const tabs = [
      ...(layout ? collectAllTabs(layout.root) : []),
      ...(useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey] ?? []).map(
        (sheet) => sheet.tab,
      ),
    ];
    return resolveFileOpenSourceForParentTab({ parentTabId, tabs });
  }

  function openDirectInFocusedPane(
    target: WorkspaceFileTabTarget,
    parentTabId?: string | null,
  ): void {
    const tabId = commands.tabs.open(target, {
      placement: FOCUSED_PANE_PLACEMENT,
      ...(parentTabId ? { parentTabId } : {}),
    });
    if (tabId) {
      commands.tabs.reveal(tabId);
    }
  }

  function openPreferredTarget(
    target: WorkspaceFileTabTarget,
    source: "chatFiles" | "explorerFiles",
    parentTabId?: string | null,
  ): void {
    const screen = live();
    if (!screen) {
      return;
    }
    host.openTarget.preferred({
      workspaceKey,
      target,
      source,
      preferences: screen.openInSidePane,
      parentTabId,
    });
  }

  const files: WorkspaceFileCommands = {
    open(location, parentTabId) {
      const normalized = normalizeWorkspaceFileLocation(location);
      if (!normalized) {
        return;
      }
      const confirmed = confirmedFileOpeners.get(workspaceKey);
      if (confirmed) {
        void confirmed(
          {
            location: normalized,
            disposition: "main",
            source: resolveSource(parentTabId, "plugin"),
          },
          (resolved) => openDirectInFocusedPane(resolved, parentTabId),
        );
        return;
      }
      openDirectInFocusedPane(createWorkspaceFileTabTarget(normalized), parentTabId);
    },
    openPreferred(input) {
      const normalized = normalizeWorkspaceFileLocation(input.location);
      if (!normalized || !live()) {
        return;
      }
      const confirmed = confirmedFileOpeners.get(workspaceKey);
      if (confirmed) {
        void confirmed(
          {
            location: normalized,
            disposition: "preferred",
            source: resolveSource(input.parentTabId, "chat"),
          },
          (resolved) => openPreferredTarget(resolved, "chatFiles", input.parentTabId),
        );
        return;
      }
      openPreferredTarget(createWorkspaceFileTabTarget(normalized), "chatFiles", input.parentTabId);
    },
    openFromPane({ request, paneId, parentTabId, focusPaneBeforeOpen }) {
      const confirmed = confirmedFileOpeners.get(workspaceKey);
      if (confirmed) {
        const normalized = normalizeWorkspaceFileLocation(request.location);
        if (!normalized) {
          return;
        }
        const source = request.source ?? resolveSource(parentTabId, "plugin");
        void confirmed(
          {
            ...request,
            location: normalized,
            source,
          },
          (resolved) => {
            if (focusPaneBeforeOpen && paneId) {
              commands.panes.focus(paneId);
            }
            if (request.disposition === "side") {
              host.openTarget.beside({ workspaceKey, target: resolved, parentTabId });
              return;
            }
            if (request.disposition === "preferred") {
              openPreferredTarget(
                resolved,
                source === "explorer" ? "explorerFiles" : "chatFiles",
                parentTabId,
              );
              return;
            }
            openDirectInFocusedPane(resolved, parentTabId);
          },
        );
        return;
      }
      if (focusPaneBeforeOpen && paneId) {
        commands.panes.focus(paneId);
      }
      if (request.disposition === "side") {
        const target = toFileTarget(request.location);
        if (!target) {
          return;
        }
        host.openTarget.beside({ workspaceKey, target, parentTabId });
        return;
      }
      if (request.disposition === "preferred") {
        files.openPreferred({ location: request.location, parentTabId });
        return;
      }
      files.open(request.location, parentTabId);
    },
  };
  return files;
}
