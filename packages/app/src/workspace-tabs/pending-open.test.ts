import { beforeEach, describe, expect, it } from "vitest";
import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";

const key = "pending-host:cached-workspace";
beforeEach(() => {
  useWorkspaceLayoutStore.setState({
    layoutMode: "split-panes",
    layoutByWorkspace: {},
    sheetsByWorkspace: {},
    pendingOpenByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
  });
});
function activeTab() {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[key];
  return layout ? findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId : null;
}

describe("cached workspace pending opens", () => {
  it("opens a link once on cached state and preserves a later tab choice when the host confirms", () => {
    const store = useWorkspaceLayoutStore.getState();
    store.deferOpenTab({
      intent: "reveal",
      workspaceKey: key,
      target: { kind: "agent", agentId: "linked" },
    });
    const linked = store.consumePendingOpen(key, { workspaceConfirmed: false });
    expect(linked).toBeTruthy();
    expect(activeTab()).toBe(linked);
    expect(useWorkspaceLayoutStore.getState().pendingOpenByWorkspace[key]).toMatchObject({
      opened: true,
      target: { kind: "agent", agentId: "linked" },
    });
    const picked = store.openTab({
      workspaceKey: key,
      target: { kind: "file", path: "picked.ts" },
      intent: "reveal",
    });
    expect(activeTab()).toBe(picked);
    expect(store.consumePendingOpen(key, { workspaceConfirmed: false })).toBeNull();
    expect(store.consumePendingOpen(key, { workspaceConfirmed: true })).toBeNull();
    expect(activeTab()).toBe(picked);
    expect(useWorkspaceLayoutStore.getState().pendingOpenByWorkspace[key]).toBeUndefined();
  });

  it("claims a confirmed-file route once while retaining its target for archived recovery", () => {
    const store = useWorkspaceLayoutStore.getState();
    store.deferOpenTab({
      intent: "reveal",
      workspaceKey: key,
      target: { kind: "file", path: "linked.ts" },
      fileDisposition: "side",
      fileSource: "chat",
    });
    expect(store.takePendingOpen(key, { workspaceConfirmed: false })).toMatchObject({
      target: { kind: "file", path: "linked.ts" },
      fileDisposition: "side",
      fileSource: "chat",
    });
    expect(store.takePendingOpen(key, { workspaceConfirmed: false })).toBeNull();
    expect(useWorkspaceLayoutStore.getState().pendingOpenByWorkspace[key]?.target).toEqual({
      kind: "file",
      path: "linked.ts",
    });
    expect(store.takePendingOpen(key, { workspaceConfirmed: true })).toBeNull();
    expect(useWorkspaceLayoutStore.getState().pendingOpenByWorkspace[key]).toBeUndefined();
  });

  it("keeps a replacement intent and another host independent of an already consumed link", () => {
    const store = useWorkspaceLayoutStore.getState();
    store.deferOpenTab({
      intent: "reveal",
      workspaceKey: key,
      target: { kind: "agent", agentId: "first" },
    });
    store.consumePendingOpen(key, { workspaceConfirmed: false });
    store.deferOpenTab({
      intent: "reveal",
      workspaceKey: key,
      target: { kind: "agent", agentId: "second" },
    });
    const other = "other-host:cached-workspace";
    store.deferOpenTab({
      intent: "reveal",
      workspaceKey: other,
      target: { kind: "agent", agentId: "other" },
    });
    expect(store.consumePendingOpen(key, { workspaceConfirmed: true })).toBeTruthy();
    expect(useWorkspaceLayoutStore.getState().pendingOpenByWorkspace[other]?.target).toEqual({
      kind: "agent",
      agentId: "other",
    });
  });
});
