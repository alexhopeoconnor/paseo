/**
 * @vitest-environment jsdom
 */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceArchiveStarted } from "@/workspace/use-workspace-archive";
import { useGlobalWorkspaceArchiveAction } from "./use-global-workspace-archive-action";

const state = vi.hoisted(() => ({
  descriptor: null as WorkspaceDescriptor | null,
  workspaces: new Map<string, WorkspaceDescriptor>(),
  routeActiveWorkspace: null as { serverId: string; workspaceId: string } | null,
  focused: null as { serverId: string; workspaceId: string } | null,
  launched: null as
    | Parameters<typeof import("@/workspace/use-workspace-archive").launchWorkspaceArchive>[0]
    | null,
  handler: null as (() => unknown) | null,
  enabled: false,
  redirect: vi.fn(),
}));

vi.mock("@/actions", () => ({
  useActionHandler: (id: string, handle: () => unknown, options: { enabled: () => boolean }) => {
    if (id === "paseo.workspace.archive") {
      state.handler = handle;
      state.enabled = options.enabled();
    }
  },
}));

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: vi.fn(), copied: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/navigation/route-location", () => ({
  useGetCurrentRouteLocation: () => () => ({ activeWorkspace: state.routeActiveWorkspace }),
}));

vi.mock("@/navigation/workspace-route-navigation", () => ({
  getFocusedWorkspaceSelection: () => state.focused,
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: { getState: () => ({ sessions: { host: { workspaces: state.workspaces } } }) },
}));

vi.mock("@/stores/session-store-hooks/selectors", () => ({
  selectWorkspace: () => state.descriptor,
}));

vi.mock("@/workspace/workspace-archive", () => ({
  isWorkspaceListed: () => state.descriptor !== null,
}));

vi.mock("@/workspace/use-workspace-archive", () => ({
  launchWorkspaceArchive: (input: NonNullable<typeof state.launched>) => {
    state.launched = input;
  },
}));

vi.mock("@/utils/sidebar-workspace-archive-redirect", () => ({
  redirectIfArchivingActiveWorkspace: state.redirect,
}));

afterEach(() => {
  cleanup();
  state.descriptor = null;
  state.workspaces = new Map();
  state.routeActiveWorkspace = null;
  state.focused = null;
  state.launched = null;
  state.handler = null;
  state.enabled = false;
  state.redirect.mockReset();
});

describe("useGlobalWorkspaceArchiveAction", () => {
  it("propagates routeWorkspaceId and resolves the route alias after optimistic removal", () => {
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
    state.routeActiveWorkspace = { serverId: "host", workspaceId: "route-alias" };
    state.focused = { serverId: "host", workspaceId: "route-alias" };

    renderHook(() => useGlobalWorkspaceArchiveAction());

    expect(state.enabled).toBe(true);
    state.handler?.();
    expect(state.launched).toMatchObject({
      serverId: "host",
      workspaceId: "descriptor",
      routeWorkspaceId: "route-alias",
    });

    // Simulate optimistic store removal before archive completion callback runs.
    state.descriptor = null;
    state.workspaces = new Map();

    const started: WorkspaceArchiveStarted = {
      serverId: "host",
      workspaceId: "descriptor",
      routeWorkspaceId: state.launched!.routeWorkspaceId,
      archivedWorkspaceSnapshot: {
        serverId: "host",
        id: "descriptor",
        projectId: null,
        projectRootPath: null,
        projectDisplayName: null,
        workspaceDirectory: "/scratch",
      },
    };
    state.launched!.onArchiveStarted(started);

    expect(state.redirect).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "host",
        workspaceId: "descriptor",
        routeWorkspaceId: "route-alias",
        activeWorkspaceSelection: { serverId: "host", workspaceId: "descriptor" },
      }),
    );
  });
});
