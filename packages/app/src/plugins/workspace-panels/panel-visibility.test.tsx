import { workspaceRef } from "@/workspace/ref";
/**
 * @vitest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { RetainedPanel } from "@/components/retained-panel";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { usePanelTab } from "@/panels/panel-instance-attributes";
import { useWorkspaceLayoutStore, type SheetTab } from "@/stores/workspace-layout-store";
import { usePanelVisibility } from "./visibility";

const pane: PaneContextValue = {
  workspace: workspaceRef("server", "workspace"),
  host: "main",
  tabId: "plugin_tab",
  target: {
    kind: "plugin",
    pluginId: "codium",
    panelId: "editor",
    context: "workspace",
  },
  openTab: () => {},
  openPreferredTarget: () => {},
  closeCurrentTab: () => {},
  retargetCurrentTab: () => {},
  setCurrentTabState: () => {},
  openFileInWorkspace: () => {},
  openImportSheet: () => {},
};

function Probe({
  observed,
  includeUndefined = false,
}: {
  observed: (boolean | undefined)[];
  includeUndefined?: boolean;
}) {
  const tab = usePanelTab({ visible: usePanelVisibility() });
  if (includeUndefined || tab.visible !== undefined) observed.push(tab.visible);
  return null;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("plugin panel visibility", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  it("reports actual retained visibility without using pane focus", () => {
    const observed: (boolean | undefined)[] = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const render = (active: boolean) => {
      root?.render(
        <PaneProvider value={pane}>
          <RetainedPanel active={active}>
            <Probe observed={observed} includeUndefined />
          </RetainedPanel>
        </PaneProvider>,
      );
    };

    act(() => render(true));
    act(() => render(false));
    act(() => render(true));

    expect(observed).toEqual([true, false, true]);
  });

  it("hides a covered plugin sheet and restores visibility when the top sheet closes", () => {
    const workspaceKey = "server:workspace";
    const sheet = (tabId: string): SheetTab => ({
      tab: { tabId, target: pane.target, createdAt: 1 },
      policy: { openAsTab: true },
      parentTabId: null,
    });
    const lower = sheet(pane.tabId);
    const upper = sheet("top_plugin");
    const observed: (boolean | undefined)[] = [];
    act(() => {
      useWorkspaceLayoutStore.setState({ sheetsByWorkspace: { [workspaceKey]: [lower, upper] } });
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() =>
      root?.render(
        <PaneProvider value={pane}>
          <Probe observed={observed} />
        </PaneProvider>,
      ),
    );
    expect(observed.at(-1)).toBe(false);
    act(() => {
      useWorkspaceLayoutStore.setState({ sheetsByWorkspace: { [workspaceKey]: [lower] } });
    });
    expect(observed.at(-1)).toBe(true);
    act(() => {
      useWorkspaceLayoutStore.setState({ sheetsByWorkspace: {} });
    });
    expect(observed.at(-1)).toBe(true);
  });
});
