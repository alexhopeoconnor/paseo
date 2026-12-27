// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { redirectIfArchivingActiveWorkspace } from "@/utils/workspace-archive-redirect";
import type { ArchiveWorkspaceInput } from "./use-workspace-archive";
import { useWorkspaceArchiveAction } from "./use-workspace-archive-action";

const state = vi.hoisted(() => ({
  descriptor: null as WorkspaceDescriptor | null,
  workspaces: new Map<string, WorkspaceDescriptor>(),
  focused: null as { serverId: string; workspaceId: string } | null,
  request: null as ArchiveWorkspaceInput | null,
  navigate: vi.fn(),
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: { getState: () => ({ sessions: { host: { workspaces: state.workspaces } } }) },
}));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspaceFields: (
    _server: unknown,
    _workspace: unknown,
    select: (workspace: WorkspaceDescriptor) => unknown,
  ) => (state.descriptor ? select(state.descriptor) : null),
}));
vi.mock("@/navigation/workspace-route-navigation", () => ({
  getFocusedWorkspaceSelection: () => state.focused,
}));
vi.mock("./use-workspace-archive", () => ({
  useWorkspaceArchive: (request: ArchiveWorkspaceInput | null) => {
    state.request = request;
    return { archive: vi.fn() };
  },
}));
vi.mock("@/workspace/workspace-archive", () => ({ isWorkspaceListed: () => true }));
vi.mock("@/utils/sidebar-workspace-archive-redirect", () => ({
  redirectIfArchivingActiveWorkspace: (
    input: Parameters<typeof redirectIfArchivingActiveWorkspace>[0],
  ) =>
    redirectIfArchivingActiveWorkspace(input, {
      readWorkspaces: () => [],
      navigateToRoute: state.navigate,
    }),
}));
afterEach(() => {
  cleanup();
  state.navigate.mockClear();
});

describe("workspace archive completion ownership", () => {
  it.each([
    { focused: { serverId: "host", workspaceId: "route-alias" }, expected: ["/new?serverId=host"] },
    { focused: { serverId: "host", workspaceId: "elsewhere" }, expected: [] },
    { focused: { serverId: "other-host", workspaceId: "route-alias" }, expected: [] },
    { focused: null, expected: [] },
  ])("uses the current route after hide: $focused", ({ focused, expected }) => {
    state.descriptor = {
      id: "descriptor",
      workspaceKind: "directory",
      workspaceDirectory: "/scratch",
      name: "Scratch",
      projectId: null,
      projectRootPath: null,
      projectDisplayName: null,
      archivingAt: null,
      diffStat: null,
    } as WorkspaceDescriptor;
    state.workspaces = new Map([["route-alias", state.descriptor]]);
    state.focused = { serverId: "host", workspaceId: "route-alias" };
    const { rerender } = renderHook(() =>
      useWorkspaceArchiveAction({ serverId: "host", workspaceId: "route-alias" }),
    );
    const request = state.request!;
    expect(request.routeWorkspaceId).toBe("route-alias");
    expect(request.workspaceId).toBe("descriptor");
    state.descriptor = null;
    state.workspaces = new Map();
    rerender();
    state.focused = focused;
    request.onArchiveStarted({
      serverId: "host",
      workspaceId: "descriptor",
      routeWorkspaceId: request.routeWorkspaceId,
      archivedWorkspaceSnapshot: {
        serverId: "host",
        id: "descriptor",
        projectId: null,
        projectRootPath: null,
        projectDisplayName: null,
        workspaceDirectory: "/scratch",
      },
    });
    expect(state.navigate.mock.calls).toEqual(expected.map((route) => [route]));
  });
});
