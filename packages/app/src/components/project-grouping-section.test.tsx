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

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({ projects: appProjects.value, refetch: () => undefined }),
}));

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: () => true,
}));

vi.mock("@/runtime/host-runtime", () => {
  const hosts = [
    { serverId: "srv-a", label: "Host A" },
    { serverId: "srv-b", label: "Host B" },
  ];
  const statuses = new Map(hosts.map(({ serverId }) => [serverId, "online"]));
  return { useHosts: () => hosts, useHostRuntimeConnectionStatuses: () => statuses };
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
      currentGroupId: string | null;
      model: { members: unknown[] };
      onLink: (candidates: unknown[]) => void;
    }) =>
      ReactModule.createElement(
        "div",
        { "data-testid": "panel" },
        ReactModule.createElement("span", { "data-testid": "group" }, String(props.currentGroupId)),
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
    const groupId = "lpg_descriptor_change";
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
});
