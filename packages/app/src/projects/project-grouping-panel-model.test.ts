import { describe, expect, it } from "vitest";
import type { ProjectGroupInspectionResult } from "@getpaseo/client/project-grouping";
import {
  buildProjectGroupingPanelModel,
  type GroupingPanelCachedProject,
  type GroupingPanelListRead,
} from "./project-grouping-panel-model";

const GROUP = "lpg_11111111-1111-4111-8111-111111111111";

function inspection(
  results: ProjectGroupInspectionResult["results"],
): ProjectGroupInspectionResult {
  return { logicalGroupId: GROUP, results };
}

function list(
  projects: Array<{
    projectId: string;
    name: string;
    root: string;
    kind?: string;
    groupId?: string | null;
    revision?: number;
  }>,
): GroupingPanelListRead {
  return {
    status: "ready",
    supported: true,
    projects: projects.map((project) => ({
      projectId: project.projectId,
      projectDisplayName: project.name,
      projectCustomName: null,
      projectRootPath: project.root,
      projectKind: project.kind ?? "git",
      logicalGroupId: project.groupId ?? null,
      logicalGroupRevision: project.revision ?? 0,
    })),
  };
}

function cached(input: {
  serverId: string;
  projectId: string;
  hostName: string;
  name: string;
  root: string;
  groupId: string | null;
  revision?: number;
}): GroupingPanelCachedProject {
  return {
    serverId: input.serverId,
    projectId: input.projectId,
    hostName: input.hostName,
    projectName: input.name,
    projectRootPath: input.root,
    projectKind: "non_git",
    logicalGroupId: input.groupId,
    logicalGroupRevision: input.revision ?? 0,
  };
}

function build(input?: {
  selectedServerId?: string;
  selectedProjectId?: string;
  inspectionResult?: ProjectGroupInspectionResult | null;
  lists?: Map<string, GroupingPanelListRead>;
  cachedProjects?: GroupingPanelCachedProject[];
}) {
  return buildProjectGroupingPanelModel({
    groupId: GROUP,
    selectedHost: {
      serverId: input?.selectedServerId ?? "srv-a",
      projectId: input?.selectedProjectId ?? "prj-a",
      hostName: "Host A",
      projectName: "Project A",
      projectRootPath: "/repos/a",
      projectKind: "non_git",
      expectedRevision: 3,
    },
    hosts: [
      { serverId: "srv-a", hostName: "Host A" },
      { serverId: "srv-b", hostName: "Host B" },
      { serverId: "srv-c", hostName: "Host C" },
      { serverId: "srv-d", hostName: "Host D" },
    ],
    inspection: input?.inspectionResult ?? null,
    lists:
      input?.lists ??
      new Map<string, GroupingPanelListRead>([
        [
          "srv-a",
          list([
            {
              projectId: "prj-a",
              name: "Project A",
              root: "/repos/a",
              kind: "non_git",
              groupId: GROUP,
              revision: 3,
            },
            { projectId: "prj-a2", name: "Project A2", root: "/repos/a2" },
          ]),
        ],
        ["srv-b", { status: "unavailable", detail: "offline" }],
        [
          "srv-c",
          list([
            {
              projectId: "prj-c1",
              name: "Project C1",
              root: "/repos/c1",
              kind: "non_git",
            },
            {
              projectId: "prj-c2",
              name: "Project C2",
              root: "/repos/c2",
              kind: "non_git",
            },
          ]),
        ],
        ["srv-d", { status: "unsupported" }],
      ]),
    cachedProjects: input?.cachedProjects ?? [
      cached({
        serverId: "srv-a",
        projectId: "prj-a",
        hostName: "Host A",
        name: "Project A",
        root: "/repos/a",
        groupId: GROUP,
        revision: 2,
      }),
      cached({
        serverId: "srv-b",
        projectId: "prj-b",
        hostName: "Host B",
        name: "Project B",
        root: "/repos/b",
        groupId: GROUP,
        revision: 1,
      }),
      cached({
        serverId: "srv-d",
        projectId: "prj-d",
        hostName: "Host D",
        name: "Project D",
        root: "/repos/d",
        groupId: GROUP,
      }),
    ],
  });
}

const inspectionResult = inspection([
  { serverId: "srv-a", status: "confirmed", projectId: "prj-a" },
  { serverId: "srv-b", status: "unavailable", detail: "offline" },
  { serverId: "srv-c", status: "absent" },
  { serverId: "srv-d", status: "unsupported" },
]);

describe("buildProjectGroupingPanelModel", () => {
  it("confirms only hosts the daemon reports and never a cached offline row", () => {
    const model = build({ inspectionResult });

    expect(model.members).toHaveLength(1);
    expect(model.members[0]).toMatchObject({
      serverId: "srv-a",
      projectId: "prj-a",
      hostName: "Host A",
      projectRootPath: "/repos/a",
      projectKind: "non_git",
      expectedRevision: 3,
    });
    expect(model.members.some((member) => member.serverId === "srv-b")).toBe(false);
  });

  it("distinguishes unavailable and unsupported from absent", () => {
    const model = build({ inspectionResult });

    expect(model.issues).toEqual([
      expect.objectContaining({ serverId: "srv-b", status: "unavailable" }),
      expect.objectContaining({ serverId: "srv-d", status: "unsupported" }),
    ]);
    expect(model.issues.some((issue) => issue.serverId === "srv-c")).toBe(false);
  });

  it("shows an absent selected host without inventing a member", () => {
    const model = build({
      selectedServerId: "srv-c",
      selectedProjectId: "prj-c1",
      inspectionResult: inspection([
        { serverId: "srv-a", status: "confirmed", projectId: "prj-a" },
        { serverId: "srv-b", status: "unavailable" },
        { serverId: "srv-c", status: "absent" },
        { serverId: "srv-d", status: "unsupported" },
      ]),
    });

    expect(model.members.map((member) => member.serverId)).toEqual(["srv-a"]);
    expect(model.issues).toContainEqual(
      expect.objectContaining({ serverId: "srv-c", status: "absent" }),
    );
  });

  it("offers only ungrouped projects on hosts that are not already members", () => {
    const model = build({ inspectionResult });

    expect(model.candidates.map((candidate) => candidate.projectId)).toEqual(["prj-c1", "prj-c2"]);
    expect(model.candidates.map((candidate) => candidate.projectRootPath)).toEqual([
      "/repos/c1",
      "/repos/c2",
    ]);
    expect(model.candidates.every((candidate) => candidate.projectKind === "non_git")).toBe(true);
    expect(model.candidates.every((candidate) => !candidate.disabledReason)).toBe(true);
    expect(model.candidates.some((candidate) => candidate.serverId === "srv-a")).toBe(false);
    expect(model.candidates.some((candidate) => candidate.serverId === "srv-b")).toBe(false);
  });

  it("disables a candidate that already belongs to another logical group", () => {
    const lists = new Map<string, GroupingPanelListRead>([
      ["srv-c", list([{ projectId: "prj-c1", name: "C1", root: "/repos/c1", groupId: "other" }])],
    ]);
    const model = build({ inspectionResult, lists });

    expect(model.candidates).toEqual([
      expect.objectContaining({
        projectId: "prj-c1",
        disabledReason: "other_group",
      }),
    ]);
  });
});
