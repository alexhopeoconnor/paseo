/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const grouping = vi.hoisted(() => ({
  inspect: vi.fn(),
  list: vi.fn(),
  run: vi.fn(),
}));

const appProjects = vi.hoisted(() => ({ value: [] as unknown[] }));
const hostState = vi.hoisted(() => ({
  feature: true as boolean | null,
  statuses: new Map([
    ["srv-a", "online"],
    ["srv-b", "online"],
  ]),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({
    runtimeStates: Array.from(hostState.statuses, ([serverId, status]) => ({
      serverId,
      isOnline: status === "online",
    })),
    projects: appProjects.value,
    refetch: () => undefined,
  }),
}));

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: () => hostState.feature === true,
  useHostFeatureAvailability: () => hostState.feature,
}));

vi.mock("@/runtime/host-runtime", () => {
  const hosts = [
    { serverId: "srv-a", label: "Host A" },
    { serverId: "srv-b", label: "Host B" },
  ];
  return { useHosts: () => hosts, useHostRuntimeConnectionStatuses: () => hostState.statuses };
});

vi.mock("@/projects/project-grouping", () => ({
  inspectAppProjectGroup: grouping.inspect,
  listAppProjectGroupingProjects: grouping.list,
  runAppProjectGrouping: grouping.run,
}));

vi.mock("@/components/project-grouping-panel", async () => {
  const ReactModule = await import("react");
  return {
    ProjectGroupingPanel: (props: {
      supported: boolean;
      currentGroupId: string | null;
      model: { members: unknown[]; issues: Array<{ status: string }> };
      result: { results: Array<{ status: string }> } | null;
      onLink: (candidates: unknown[]) => void;
    }) =>
      ReactModule.createElement(
        "div",
        { "data-testid": "panel" },
        ReactModule.createElement("span", { "data-testid": "supported" }, String(props.supported)),
        ReactModule.createElement(
          "span",
          { "data-testid": "issues" },
          props.model.issues.map((entry) => entry.status).join(","),
        ),
        ReactModule.createElement("span", { "data-testid": "group" }, String(props.currentGroupId)),
        ReactModule.createElement(
          "span",
          { "data-testid": "results" },
          props.result?.results.map((entry) => entry.status).join(",") ?? "",
        ),
        ReactModule.createElement(
          "span",
          { "data-testid": "members" },
          String(props.model.members.length),
        ),
        ReactModule.createElement(
          "button",
          {
            type: "button",
            "data-testid": "link",
            onClick: () =>
              props.onLink([
                {
                  key: "srv-b:prj-b",
                  serverId: "srv-b",
                  projectId: "prj-b",
                  expectedRevision: 0,
                  logicalGroupId: null,
                  hostName: "Host B",
                  projectName: "Fixture B",
                  projectRootPath: "/scope/projects/beta-nongit",
                  projectKind: "non_git",
                },
              ]),
          },
          "link",
        ),
      ),
  };
});

import type { ProjectHostEntry, ProjectSummary } from "@/utils/projects";
import { useProjectGroupingStore } from "@/stores/project-grouping-store";
import { ProjectGroupingSection } from "./project-grouping-section";

const host = (groupId: string | null): ProjectHostEntry => ({
  serverId: "srv-a",
  projectId: "prj-a",
  projectName: "Fixture A",
  projectCustomName: null,
  serverName: "Host A",
  isOnline: true,
  repoRoot: "/scope/projects/alpha-nongit",
  worktreeSupport: "unsupported",
  workspaceCount: 0,
  workspaces: [],
  logicalGroupId: groupId,
  logicalGroupRevision: groupId ? 1 : 0,
});

const project = (groupId: string | null): ProjectSummary => ({
  viewKey: groupId ? JSON.stringify(["logical", groupId]) : "fixture-a",
  projectName: "Fixture A",
  hosts: [host(groupId)],
  totalWorkspaceCount: 0,
  hostCount: 1,
  onlineHostCount: 1,
});

describe("ProjectGroupingSection reads", () => {
  let holdLists = false;
  const listResult = { supported: true, projects: [] };
  let staleListResolvers: Array<(value: typeof listResult) => void> = [];
  let resolveRun: ((value: unknown) => void) | null = null;
  let runInput: { logicalGroupId?: string } | null = null;

  beforeEach(() => {
    holdLists = false;
    staleListResolvers = [];
    resolveRun = null;
    runInput = null;
    appProjects.value = [];
    hostState.feature = true;
    hostState.statuses = new Map([
      ["srv-a", "online"],
      ["srv-b", "online"],
    ]);
    grouping.inspect.mockReset();
    grouping.list.mockReset();
    grouping.run.mockReset();
    useProjectGroupingStore.setState({ pendingByOperationId: {} });

    grouping.inspect.mockImplementation(async ({ logicalGroupId }: { logicalGroupId: string }) => ({
      logicalGroupId,
      results: [
        { serverId: "srv-a", status: "confirmed", projectId: "prj-a" },
        { serverId: "srv-b", status: "confirmed", projectId: "prj-b" },
      ],
    }));
    grouping.list.mockImplementation(async () => {
      if (!holdLists) return { supported: true, projects: [] };
      return new Promise<typeof listResult>((resolve) => {
        staleListResolvers.push(resolve);
      });
    });
    grouping.run.mockImplementation((input: { logicalGroupId?: string }) => {
      runInput = input;
      return new Promise((resolve) => {
        resolveRun = resolve;
      });
    });
  });

  afterEach(() => {
    cleanup();
    useProjectGroupingStore.setState({ pendingByOperationId: {} });
  });

  it("keeps confirmed members when the pre-link read resolves later", async () => {
    const view = render(
      <ProjectGroupingSection project={project(null)} selectedHost={host(null)} />,
    );
    await waitFor(() => expect(screen.getByTestId("members").textContent).toBe("0"));

    fireEvent.click(screen.getByTestId("link"));
    await waitFor(() => expect(runInput).not.toBeNull());
    const groupId = runInput?.logicalGroupId ?? "";
    expect(groupId).toMatch(/^lpg_/);

    // Deliver the authoritative descriptor for the exact group the UI sent,
    // before the mutation response settles. The old execute closure still
    // points at the pre-link, null-group refresh; that read must not overwrite
    // the confirmed inspection.
    view.rerender(
      <ProjectGroupingSection project={project(groupId)} selectedHost={host(groupId)} />,
    );
    await waitFor(() => expect(screen.getByTestId("members").textContent).toBe("2"));

    holdLists = true;
    await act(async () => {
      resolveRun?.({
        operationId: "pgo_operation",
        logicalGroupId: groupId,
        results: [
          { serverId: "srv-a", projectId: "prj-a", status: "confirmed" },
          { serverId: "srv-b", projectId: "prj-b", status: "confirmed" },
        ],
      });
      await Promise.resolve();
    });

    // The frozen implementation called its captured pre-link refresh here. Its
    // list reads are held until the new confirmed read has already painted.
    await act(async () => {
      for (const resolve of staleListResolvers.splice(0)) resolve(listResult);
      await Promise.resolve();
    });

    // Frozen .1 ends at "0" here after the delayed pre-link read; the corrected
    // effect ordering must leave the two confirmed members at "2".
    expect(screen.getByTestId("members").textContent).toBe("2");
  });

  it("refreshes confirmed members when a descriptor revision changes while open", async () => {
    const groupId = "lpg_00000000-0000-4000-8000-000000000001";
    let memberCount = 1;
    const members = [
      { serverId: "srv-a", status: "confirmed", projectId: "prj-a" },
      { serverId: "srv-b", status: "confirmed", projectId: "prj-b" },
    ];
    grouping.inspect.mockImplementation(async () => ({
      logicalGroupId: groupId,
      results: members.slice(0, memberCount),
    }));

    const view = render(
      <ProjectGroupingSection project={project(groupId)} selectedHost={host(groupId)} />,
    );
    await waitFor(() => expect(screen.getByTestId("members").textContent).toBe("1"));

    memberCount = 2;
    appProjects.value = [project(groupId)];
    view.rerender(
      <ProjectGroupingSection project={project(groupId)} selectedHost={host(groupId)} />,
    );

    await waitFor(() => expect(screen.getByTestId("members").textContent).toBe("2"));
  });

  const originalGroupId = "lpg_00000000-0000-4000-8000-000000000002";
  const otherGroupId = "lpg_00000000-0000-4000-8000-000000000003";

  function rememberUnlink() {
    useProjectGroupingStore.getState().remember({
      operationId: "pgo_uncertain_unlink",
      action: "unlink",
      logicalGroupId: originalGroupId,
      members: [
        { serverId: "srv-a", projectId: "prj-a", expectedRevision: 1 },
        { serverId: "srv-b", projectId: "prj-b", expectedRevision: 1 },
      ],
      results: [],
      updatedAt: 1,
    });
  }

  it.each([null, otherGroupId])(
    "reconciles an uncertain unlink after the selected project moves to %s",
    async (currentGroupId) => {
      rememberUnlink();
      grouping.inspect.mockImplementation(
        async ({ logicalGroupId }: { logicalGroupId: string }) => ({
          logicalGroupId,
          results:
            logicalGroupId === originalGroupId
              ? [
                  { serverId: "srv-a", status: "absent" },
                  { serverId: "srv-b", status: "confirmed", projectId: "prj-other" },
                ]
              : [{ serverId: "srv-a", status: "confirmed", projectId: "prj-a" }],
        }),
      );

      render(
        <ProjectGroupingSection
          project={project(currentGroupId)}
          selectedHost={host(currentGroupId)}
        />,
      );

      await waitFor(() => {
        expect(useProjectGroupingStore.getState().pendingByOperationId).toEqual({});
      });
      expect(grouping.inspect).toHaveBeenCalledWith({
        logicalGroupId: originalGroupId,
        serverIds: ["srv-a", "srv-b"],
      });
      expect(grouping.run).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByTestId("group").textContent).toBe(String(currentGroupId)),
      );
    },
  );

  it.each(["unavailable", "unsupported", "failed", "confirmed"])(
    "keeps an uncertain unlink pending when an exact target is %s",
    async (status) => {
      rememberUnlink();
      grouping.inspect.mockImplementation(
        async ({ logicalGroupId }: { logicalGroupId: string }) => ({
          logicalGroupId,
          results: [
            { serverId: "srv-a", status: "absent" },
            { serverId: "srv-b", status, projectId: "prj-b" },
          ],
        }),
      );
      render(<ProjectGroupingSection project={project(null)} selectedHost={host(null)} />);

      await waitFor(() =>
        expect(grouping.inspect).toHaveBeenCalledWith({
          logicalGroupId: originalGroupId,
          serverIds: ["srv-a", "srv-b"],
        }),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        useProjectGroupingStore.getState().pendingByOperationId.pgo_uncertain_unlink,
      ).toBeDefined();
      expect(grouping.run).not.toHaveBeenCalled();
    },
  );

  it("keeps terminal conflicts visible without persisting a futile retry", async () => {
    grouping.inspect.mockImplementation(async ({ logicalGroupId }: { logicalGroupId: string }) => ({
      logicalGroupId,
      results: [
        { serverId: "srv-a", status: "absent" },
        { serverId: "srv-b", status: "absent" },
      ],
    }));
    render(<ProjectGroupingSection project={project(null)} selectedHost={host(null)} />);
    fireEvent.click(screen.getByTestId("link"));
    await waitFor(() => expect(resolveRun).not.toBeNull());
    await act(async () => {
      resolveRun?.({
        operationId: "pgo_terminal",
        logicalGroupId: runInput?.logicalGroupId,
        results: [
          { serverId: "srv-a", projectId: "prj-a", status: "conflict" },
          { serverId: "srv-b", projectId: "prj-b", status: "failed" },
        ],
      });
    });
    await waitFor(() =>
      expect(useProjectGroupingStore.getState().pendingByOperationId).toEqual({}),
    );
    expect(screen.getByTestId("results").textContent).toBe("conflict,failed");
  });

  it("retires terminal results saved by an older client without issuing another mutation", async () => {
    rememberUnlink();
    const saved = useProjectGroupingStore.getState().pendingByOperationId.pgo_uncertain_unlink;
    useProjectGroupingStore.getState().remember({
      ...saved,
      results: saved.members.map(({ serverId, projectId }) => ({
        serverId,
        projectId,
        status: "conflict",
      })),
    });
    render(<ProjectGroupingSection project={project(null)} selectedHost={host(null)} />);
    await waitFor(() =>
      expect(useProjectGroupingStore.getState().pendingByOperationId).toEqual({}),
    );
    expect(screen.getByTestId("results").textContent).toBe("conflict,conflict");
    expect(grouping.run).not.toHaveBeenCalled();
  });

  it("retains the original request when a mutation returns no member results", async () => {
    grouping.inspect.mockImplementation(async ({ logicalGroupId }: { logicalGroupId: string }) => ({
      logicalGroupId,
      results: [
        { serverId: "srv-a", status: "unavailable" },
        { serverId: "srv-b", status: "unavailable" },
      ],
    }));
    render(<ProjectGroupingSection project={project(null)} selectedHost={host(null)} />);
    fireEvent.click(screen.getByTestId("link"));
    await waitFor(() => expect(resolveRun).not.toBeNull());
    const [before] = Object.values(useProjectGroupingStore.getState().pendingByOperationId);
    expect(before).toBeDefined();
    await act(async () => {
      resolveRun?.({
        operationId: before.operationId,
        logicalGroupId: before.logicalGroupId,
        results: [],
      });
    });
    const [after] = Object.values(useProjectGroupingStore.getState().pendingByOperationId);
    expect(after).toMatchObject({
      operationId: before.operationId,
      members: before.members,
      results: [],
    });
  });

  it.each([
    { feature: null, connection: "online" },
    { feature: false, connection: "offline" },
  ])(
    "reads unavailable hosts without classifying them as legacy: %j",
    async ({ feature, connection }) => {
      hostState.feature = feature;
      hostState.statuses = new Map([
        ["srv-a", connection],
        ["srv-b", "online"],
      ]);
      const { ProjectGroupingError } = await import("@getpaseo/client/project-grouping");
      grouping.list.mockRejectedValue(new ProjectGroupingError("unavailable", "No current hello"));
      render(<ProjectGroupingSection project={project(null)} selectedHost={host(null)} />);
      await waitFor(() =>
        expect(screen.getByTestId("issues").textContent).toContain("unavailable"),
      );
      expect(screen.getByTestId("supported").textContent).toBe("true");
    },
  );

  it("shows the upgrade state only for an online host with a known missing feature", async () => {
    hostState.feature = false;
    render(<ProjectGroupingSection project={project(null)} selectedHost={host(null)} />);
    expect(screen.getByTestId("supported").textContent).toBe("false");
    expect(grouping.list).not.toHaveBeenCalled();
  });
});
