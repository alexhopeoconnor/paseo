import type { PaneCommands } from "@/panels/pane-context";
import {
  resolveFileOpenSourceForParentTab,
  resolveFileOpenSourceForPreferredTarget,
} from "@/screens/workspace/workspace-file-open-command";
import {
  FOCUSED_PANE_PLACEMENT,
  paneLocalPlacement,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import type { OpenConfirmedWorkspaceFile } from "@/workspace/file-open/hook";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";

export interface PaneCommandsInput {
  model: Pick<WorkspaceScreenModel, "commands" | "dialogs">;
  workspaceKey?: string;
  tabId: string;
  paneId: string | null;
  /** What the tab opens goes to its own pane, which takes focus, rather than the focused one. */
  focusPaneBeforeOpen: boolean;
  canOpenToSide: boolean;
  closeCurrentTab: () => void;
  dispatchConfirmedFile?: OpenConfirmedWorkspaceFile | null;
}

/** Binds the workspace's commands to one pane tab. */
export function createPaneCommands({
  model,
  workspaceKey,
  tabId,
  paneId,
  focusPaneBeforeOpen,
  canOpenToSide,
  closeCurrentTab,
  dispatchConfirmedFile,
}: PaneCommandsInput): PaneCommands {
  const { commands, dialogs } = model;
  return {
    openTab(target) {
      const openedTabId = commands.tabs.open(target, {
        parentTabId: tabId,
        placement: paneLocalPlacement(focusPaneBeforeOpen ? paneId : null),
      });
      if (openedTabId) {
        commands.tabs.reveal(openedTabId);
      }
    },
    openPreferredTarget(target, source) {
      if (dispatchConfirmedFile && target.kind === "file") {
        dispatchConfirmedFile(
          {
            location: target,
            disposition: "preferred",
            source: resolveFileOpenSourceForPreferredTarget(source),
            ...(target.panelId ? { viewer: { kind: "panel", panelId: target.panelId } } : {}),
          },
          (resolved) => commands.tabs.openPreview(resolved, source),
        );
        return;
      }
      commands.tabs.openPreview(target, source);
    },
    openTargetToSide: canOpenToSide
      ? (target) => {
          if (dispatchConfirmedFile && target.kind === "file") {
            dispatchConfirmedFile(
              {
                location: target,
                disposition: "side",
                source: workspaceKey
                  ? resolveFileOpenSourceForParentTab({
                      parentTabId: tabId,
                      tabs: useWorkspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey),
                    })
                  : "plugin",
                ...(target.panelId ? { viewer: { kind: "panel", panelId: target.panelId } } : {}),
              },
              (resolved) => commands.tabs.openBeside(resolved, tabId),
            );
            return;
          }
          commands.tabs.openBeside(target, tabId);
        }
      : undefined,
    closeCurrentTab,
    retargetCurrentTab(target) {
      commands.tabs.replace(tabId, target);
    },
    setCurrentTabState(state) {
      commands.tabs.setState(tabId, state);
    },
    openFileInWorkspace(request) {
      if (dispatchConfirmedFile) {
        const source =
          request.source ??
          (workspaceKey
            ? resolveFileOpenSourceForParentTab({
                parentTabId: tabId,
                tabs: useWorkspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey),
              })
            : "plugin");
        dispatchConfirmedFile({ ...request, source }, (resolved) => {
          if (focusPaneBeforeOpen && paneId) {
            commands.panes.focus(paneId);
          }
          if (request.disposition === "side") {
            commands.tabs.openBeside(resolved, tabId);
          } else if (request.disposition === "preferred") {
            commands.tabs.openPreview(
              resolved,
              source === "explorer" ? "explorerFiles" : "chatFiles",
            );
          } else {
            const openedTabId = commands.tabs.open(resolved, {
              parentTabId: tabId,
              placement: FOCUSED_PANE_PLACEMENT,
            });
            if (openedTabId) {
              commands.tabs.reveal(openedTabId);
            }
          }
        });
        return;
      }
      commands.files.openFromPane({
        request,
        paneId,
        parentTabId: tabId,
        focusPaneBeforeOpen,
      });
    },
    openImportSheet: dialogs.openImportSheet,
  };
}
