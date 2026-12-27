import { describe, expect, it, vi } from "vitest";
import { redirectIfArchivingActiveWorkspace } from "./workspace-archive-redirect";

const snapshot = {
  serverId: "host",
  id: "workspace",
  projectId: null,
  projectDisplayName: null,
  projectRootPath: null,
  workspaceDirectory: "/scratch",
};

describe("confirmed workspace archive redirect", () => {
  it.each([
    null,
    { serverId: "other-host", workspaceId: "workspace" },
    { serverId: "host", workspaceId: "other-workspace" },
  ])("preserves later navigation to %j", (activeWorkspaceSelection) => {
    const navigateToRoute = vi.fn(),
      readWorkspaces = vi.fn(() => []);
    expect(
      redirectIfArchivingActiveWorkspace(
        {
          serverId: "host",
          workspaceId: "workspace",
          activeWorkspaceSelection,
          archivedWorkspaceSnapshot: snapshot,
        },
        { navigateToRoute, readWorkspaces },
      ),
    ).toBe(false);
    expect(navigateToRoute).not.toHaveBeenCalled();
    expect(readWorkspaces).not.toHaveBeenCalled();
  });

  it("uses the captured projectless identity after optimistic removal", () => {
    const navigateToRoute = vi.fn();
    expect(
      redirectIfArchivingActiveWorkspace(
        {
          serverId: "host",
          workspaceId: "workspace",
          activeWorkspaceSelection: { serverId: "host", workspaceId: "workspace" },
          archivedWorkspaceSnapshot: snapshot,
        },
        { navigateToRoute, readWorkspaces: () => [] },
      ),
    ).toBe(true);
    expect(navigateToRoute).toHaveBeenCalledExactlyOnceWith("/new?serverId=host");
  });

  it("rejects an archive snapshot from another host", () => {
    const navigateToRoute = vi.fn();
    redirectIfArchivingActiveWorkspace(
      {
        serverId: "host",
        workspaceId: "workspace",
        activeWorkspaceSelection: { serverId: "host", workspaceId: "workspace" },
        archivedWorkspaceSnapshot: { ...snapshot, serverId: "other-host" },
      },
      { navigateToRoute, readWorkspaces: () => [] },
    );
    expect(navigateToRoute).toHaveBeenCalledExactlyOnceWith("/h/host");
  });
});
