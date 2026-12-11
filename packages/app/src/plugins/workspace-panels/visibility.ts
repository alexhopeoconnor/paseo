import { useRetainedPanelActive } from "@/components/retained-panel";
import { usePaneContext } from "@/panels/pane-context";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

/**
 * Whether the current panel is actually on screen: its retained pane is active and, in a
 * compact sheet, its tab is the top sheet. Focus alone is not visibility.
 */
export function usePanelVisibility(): boolean {
  const { serverId, workspaceId, tabId } = usePaneContext();
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const retainedVisible = useRetainedPanelActive();
  const isTopSheet = useWorkspaceLayoutStore((store) => {
    if (!workspaceKey) return true;
    const sheets = store.sheetsByWorkspace[workspaceKey] ?? [];
    const containing = sheets.findIndex((sheet) => sheet.tab.tabId === tabId);
    return containing === -1 || containing === sheets.length - 1;
  });
  return retainedVisible && isTopSheet;
}
