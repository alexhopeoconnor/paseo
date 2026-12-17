import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, within } from "@testing-library/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import type {
  GroupingPanelCandidate,
  GroupingPanelMember,
  ProjectGroupingPanelModel,
} from "@/projects/project-grouping-panel-model";
import type { PendingProjectGroupingOperation } from "@/stores/project-grouping-store";
import { ProjectGroupingPanel, type ProjectGroupingPanelProps } from "./project-grouping-panel";

void testI18n;

beforeEach(() => vi.stubGlobal("React", React));

const mounted: { root: Root; container: HTMLDivElement }[] = [];
afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

const GROUP = "lpg_11111111-1111-4111-8111-111111111111";

function member(input: {
  serverId: string;
  projectId: string;
  hostName: string;
  projectName: string;
  projectRootPath: string;
}): GroupingPanelMember {
  return {
    key: `${input.serverId}:${input.projectId}`,
    serverId: input.serverId,
    projectId: input.projectId,
    hostName: input.hostName,
    projectName: input.projectName,
    projectRootPath: input.projectRootPath,
    projectKind: "non_git",
    expectedRevision: 2,
  };
}

function candidate(input: {
  serverId: string;
  projectId: string;
  hostName: string;
  projectName: string;
  projectRootPath: string;
  disabledReason?: GroupingPanelCandidate["disabledReason"];
}): GroupingPanelCandidate {
  return {
    key: `${input.serverId}:${input.projectId}`,
    serverId: input.serverId,
    projectId: input.projectId,
    hostName: input.hostName,
    projectName: input.projectName,
    projectRootPath: input.projectRootPath,
    projectKind: "non_git",
    expectedRevision: 1,
    logicalGroupId: null,
    ...(input.disabledReason ? { disabledReason: input.disabledReason } : {}),
  };
}

function model(input?: {
  members?: GroupingPanelMember[];
  candidates?: GroupingPanelCandidate[];
  issues?: ProjectGroupingPanelModel["issues"];
}): ProjectGroupingPanelModel {
  return {
    members: input?.members ?? [
      member({
        serverId: "srv-a",
        projectId: "prj-a",
        hostName: "Host A",
        projectName: "Project A",
        projectRootPath: "/repos/a",
      }),
      member({
        serverId: "srv-b",
        projectId: "prj-b",
        hostName: "Host B",
        projectName: "Project B",
        projectRootPath: "/repos/b",
      }),
    ],
    issues: input?.issues ?? [],
    candidates: input?.candidates ?? [
      candidate({
        serverId: "srv-c",
        projectId: "prj-c1",
        hostName: "Host C",
        projectName: "Project C1",
        projectRootPath: "/repos/c1",
      }),
      candidate({
        serverId: "srv-c",
        projectId: "prj-c2",
        hostName: "Host C",
        projectName: "Project C2",
        projectRootPath: "/repos/c2",
      }),
      candidate({
        serverId: "srv-d",
        projectId: "prj-d",
        hostName: "Host D",
        projectName: "Project D",
        projectRootPath: "/repos/d",
      }),
    ],
  };
}

function mount(overrides?: Partial<ProjectGroupingPanelProps>) {
  const onLink = vi.fn();
  const onUnlink = vi.fn();
  const onRetry = vi.fn();
  const props: ProjectGroupingPanelProps = {
    supported: true,
    loading: false,
    currentGroupId: GROUP,
    canUnlink: true,
    model: model(),
    pending: null,
    result: null,
    busy: false,
    error: null,
    onLink,
    onUnlink,
    onRetry,
    ...overrides,
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<ProjectGroupingPanel {...props} />));
  mounted.push({ root, container });
  return { view: within(container), onLink, onUnlink, onRetry };
}

function click(element: HTMLElement | null) {
  expect(element).not.toBeNull();
  act(() => fireEvent.click(element!));
}

describe("ProjectGroupingPanel", () => {
  it("shows empty and loading separately and targets the chosen host without linking", () => {
    const onNewWorkspace = vi.fn();
    const state = model();
    state.members[0]!.workspaceCount = 0;
    state.members[1]!.workspaceCount = "loading";
    const { view, onLink, onUnlink } = mount({ model: state, onNewWorkspace });
    expect(view.getByTestId("project-grouping-member-srv-a:prj-a").textContent).toContain(
      "0 workspaces",
    );
    expect(view.getByTestId("project-grouping-member-srv-b:prj-b").textContent).toContain(
      "reading host",
    );
    expect(view.queryByTestId("project-grouping-workspace-srv-b:prj-b")).toBeNull();
    click(view.getByTestId("project-grouping-workspace-srv-a:prj-a"));
    expect(onNewWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "srv-a",
        projectId: "prj-a",
        projectRootPath: "/repos/a",
      }),
    );
    expect(onLink).not.toHaveBeenCalled();
    expect(onUnlink).not.toHaveBeenCalled();
  });

  it("filters candidates by host and path without hiding selected changes", () => {
    const { view, onLink } = mount();
    const input = view.getByTestId("project-grouping-search");
    const search = (value: string) =>
      act(() => {
        fireEvent.input(input, { target: { value } });
      });
    search("/repos/c2");
    expect(view.queryByTestId("project-grouping-candidate-srv-c:prj-c1")).toBeNull();
    click(view.getByTestId("project-grouping-candidate-srv-c:prj-c2"));
    search("host d");
    expect(
      view.getByTestId("project-grouping-candidate-srv-c:prj-c2").getAttribute("aria-checked"),
    ).toBe("true");
    expect(view.getByTestId("project-grouping-candidate-srv-d:prj-d")).toBeTruthy();
    expect(onLink).not.toHaveBeenCalled();
    click(view.getByTestId("project-grouping-link"));
    expect(onLink.mock.calls[0]?.[0]).toEqual([expect.objectContaining({ projectId: "prj-c2" })]);
  });

  it("shows two different-root non-Git members and unlinks only the selected target", () => {
    const { view, onUnlink } = mount();

    expect(view.getByTestId("project-grouping-member-srv-a:prj-a").textContent).toContain(
      "/repos/a",
    );
    expect(view.getByTestId("project-grouping-member-srv-b:prj-b").textContent).toContain(
      "/repos/b",
    );

    click(view.getByTestId("project-grouping-member-srv-b:prj-b"));
    click(view.getByTestId("project-grouping-unlink"));

    expect(onUnlink).toHaveBeenCalledTimes(1);
    expect(onUnlink.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ serverId: "srv-b", projectId: "prj-b" }),
    ]);
  });

  it("keeps candidate selection to one project per host", () => {
    const { view, onLink } = mount();

    const c1 = view.getByTestId("project-grouping-candidate-srv-c:prj-c1");
    const c2 = view.getByTestId("project-grouping-candidate-srv-c:prj-c2");
    click(c1);

    expect(c1.textContent).toContain("Selected");
    expect(c2.getAttribute("aria-disabled")).toBe("true");
    click(c2);
    expect(c2.textContent).not.toContain("Selected");

    click(view.getByTestId("project-grouping-candidate-srv-d:prj-d"));
    click(view.getByTestId("project-grouping-link"));

    expect(onLink).toHaveBeenCalledTimes(1);
    expect(onLink.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ serverId: "srv-c", projectId: "prj-c1" }),
      expect.objectContaining({ serverId: "srv-d", projectId: "prj-d" }),
    ]);
  });

  it("shows unavailable and unsupported hosts as status rows, not members", () => {
    const { view } = mount({
      model: model({
        members: [],
        candidates: [],
        issues: [
          { key: "srv-b", serverId: "srv-b", hostName: "Host B", status: "unavailable" },
          { key: "srv-d", serverId: "srv-d", hostName: "Host D", status: "unsupported" },
        ],
      }),
    });

    expect(view.getByTestId("project-grouping-host-srv-b").textContent).toContain(
      "host unavailable",
    );
    expect(view.getByTestId("project-grouping-host-srv-d").textContent).toContain(
      "host does not support grouping",
    );
    expect(view.queryByTestId("project-grouping-member-srv-b:prj-b")).toBeNull();
  });

  it("keeps the exact retry after reload even when it has no results yet", () => {
    const pending: PendingProjectGroupingOperation = {
      operationId: "pgo_retry",
      action: "link",
      logicalGroupId: GROUP,
      members: [
        { serverId: "srv-a", projectId: "prj-a", expectedRevision: 2 },
        { serverId: "srv-c", projectId: "prj-c1", expectedRevision: 1 },
      ],
      results: [],
      updatedAt: 1,
    };
    const { view, onRetry } = mount({ pending });

    expect(view.getByTestId("project-grouping-pending")).not.toBeNull();
    click(view.getByTestId("project-grouping-retry"));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("offers no unlink control when the selected host is not in a committed group", () => {
    const { view } = mount({ currentGroupId: null, canUnlink: false });

    expect(view.queryByTestId("project-grouping-unlink")).toBeNull();
    expect(view.getByTestId("project-grouping-link")).not.toBeNull();
  });
});
