import { describe, expect, test, vi } from "vitest";

import {
  inspectProjectGroup,
  ProjectGroupingError,
  runProjectGrouping,
  type ProjectGroupingAdapter,
  type ProjectGroupingListResult,
  type ProjectGroupingMutationResult,
} from "./index.js";

const GROUP_ONE = "lpg_11111111-1111-4111-8111-111111111111";
const GROUP_TWO = "lpg_22222222-2222-4222-8222-222222222222";

function adapter(options: {
  lists: Record<string, ProjectGroupingListResult | Error>;
  set?: (
    serverId: string,
    input: Parameters<ProjectGroupingAdapter["setProjectGrouping"]>[1],
  ) => ProjectGroupingMutationResult | Error;
}) {
  const listProjects = vi.fn(async (serverId: string) => {
    const value = options.lists[serverId];
    if (value instanceof Error) throw value;
    if (!value) throw new Error(`unexpected server ${serverId}`);
    return value;
  });
  const setProjectGrouping = vi.fn(
    async (
      serverId: string,
      input: Parameters<ProjectGroupingAdapter["setProjectGrouping"]>[1],
    ) => {
      const value = options.set?.(serverId, input);
      if (value instanceof Error) throw value;
      return (
        value ?? {
          status: "applied" as const,
          logicalGroupId: input.logicalGroupId,
          revision: input.expectedRevision + 1,
        }
      );
    },
  );
  return {
    adapter: { listProjects, setProjectGrouping } satisfies ProjectGroupingAdapter,
    listProjects,
    setProjectGrouping,
  };
}

describe("runProjectGrouping", () => {
  test("links exact members on their hosts with content-bound mutation ids", async () => {
    const {
      adapter: fake,
      listProjects,
      setProjectGrouping,
    } = adapter({
      lists: {
        "srv-a": {
          supported: true,
          projects: [{ projectId: "prj-a", logicalGroupId: null, logicalGroupRevision: 0 }],
        },
        "srv-b": {
          supported: true,
          projects: [{ projectId: "prj-b", logicalGroupId: null, logicalGroupRevision: 4 }],
        },
      },
    });

    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-1",
        members: [
          { serverId: "srv-b", projectId: "prj-b", expectedRevision: 4 },
          { serverId: "srv-a", projectId: "prj-a", expectedRevision: 0 },
        ],
      },
      fake,
    );

    expect(result).toMatchObject({
      operationId: "operation-1",
      logicalGroupId: GROUP_ONE,
      results: [
        { serverId: "srv-b", projectId: "prj-b", status: "confirmed" },
        { serverId: "srv-a", projectId: "prj-a", status: "confirmed" },
      ],
    });
    expect(listProjects).toHaveBeenCalledTimes(2);
    expect(setProjectGrouping).toHaveBeenCalledTimes(2);
    const first = setProjectGrouping.mock.calls[0]![1];
    const second = setProjectGrouping.mock.calls[1]![1];
    expect(first).toMatchObject({
      projectId: "prj-b",
      logicalGroupId: GROUP_ONE,
      expectedLogicalGroupId: null,
      expectedRevision: 4,
      operationId: "operation-1",
      mutationId: "operation-1:srv-b:prj-b",
    });
    expect(second.mutationId).toBe("operation-1:srv-a:prj-a");
    expect(first.operationFingerprint).toBe(second.operationFingerprint);
    expect(first.operationFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test("leaves a target uncertain when its reply acknowledges a different group", async () => {
    const { adapter: fake } = adapter({
      lists: { a: { supported: true, projects: [{ projectId: "project" }] } },
      set: () => ({ status: "applied", logicalGroupId: GROUP_TWO, revision: 1 }),
    });
    const result = await runProjectGrouping(
      {
        action: "link",
        operationId: "receipt-check",
        logicalGroupId: GROUP_ONE,
        members: [{ serverId: "a", projectId: "project", expectedRevision: 0 }],
      },
      fake,
    );
    expect(result.results).toEqual([
      {
        serverId: "a",
        projectId: "project",
        status: "uncertain",
        detail: "unexpected_mutation_receipt",
      },
    ]);
  });

  test("routes a matching-state retry through the authority with the original revision", async () => {
    const { adapter: fake, setProjectGrouping } = adapter({
      lists: {
        "srv-a": {
          supported: true,
          projects: [{ projectId: "prj-a", logicalGroupId: GROUP_ONE, logicalGroupRevision: 1 }],
        },
      },
      set: (_serverId, input) => ({
        status: "applied",
        logicalGroupId: input.logicalGroupId,
        revision: 1,
      }),
    });

    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-retry",
        members: [{ serverId: "srv-a", projectId: "prj-a", expectedRevision: 0 }],
      },
      fake,
    );
    expect(result.results).toEqual([
      { serverId: "srv-a", projectId: "prj-a", status: "confirmed" },
    ]);
    expect(setProjectGrouping).toHaveBeenCalledWith(
      "srv-a",
      expect.objectContaining({
        logicalGroupId: GROUP_ONE,
        expectedLogicalGroupId: null,
        expectedRevision: 0,
      }),
    );
  });

  test("lets the authority reject a stale matching-state revision", async () => {
    const { adapter: fake } = adapter({
      lists: {
        "srv-a": {
          supported: true,
          projects: [{ projectId: "prj-a", logicalGroupId: GROUP_ONE, logicalGroupRevision: 5 }],
        },
      },
      set: () => ({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 5 }),
    });
    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-stale-noop",
        members: [{ serverId: "srv-a", projectId: "prj-a", expectedRevision: 4 }],
      },
      fake,
    );
    expect(result.results).toEqual([
      {
        serverId: "srv-a",
        projectId: "prj-a",
        status: "conflict",
        detail: `group:${GROUP_ONE} revision:5`,
      },
    ]);
  });

  test("refuses to move a project from another group or write a stale revision", async () => {
    const { adapter: fake, setProjectGrouping } = adapter({
      lists: {
        moved: {
          supported: true,
          projects: [
            { projectId: "prj-moved", logicalGroupId: GROUP_TWO, logicalGroupRevision: 3 },
          ],
        },
        stale: {
          supported: true,
          projects: [{ projectId: "prj-stale", logicalGroupId: null, logicalGroupRevision: 5 }],
        },
      },
    });

    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-preflight",
        members: [
          { serverId: "moved", projectId: "prj-moved", expectedRevision: 3 },
          { serverId: "stale", projectId: "prj-stale", expectedRevision: 4 },
        ],
      },
      fake,
    );
    expect(result.results).toEqual([
      {
        serverId: "moved",
        projectId: "prj-moved",
        status: "conflict",
        detail: `group:${GROUP_TWO} revision:3`,
      },
      {
        serverId: "stale",
        projectId: "prj-stale",
        status: "conflict",
        detail: "group:none revision:5",
      },
    ]);
    expect(setProjectGrouping).not.toHaveBeenCalled();
  });

  test("unlink sends the source group and never falls back to another project", async () => {
    const { adapter: fake, setProjectGrouping } = adapter({
      lists: {
        "srv-a": {
          supported: true,
          projects: [{ projectId: "prj-a", logicalGroupId: GROUP_ONE, logicalGroupRevision: 7 }],
        },
      },
      set: (_serverId, input) => ({
        status: "applied",
        logicalGroupId: input.logicalGroupId,
        revision: 8,
      }),
    });

    const result = await runProjectGrouping(
      {
        action: "unlink",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-unlink",
        members: [{ serverId: "srv-a", projectId: "prj-a", expectedRevision: 7 }],
      },
      fake,
    );
    expect(result.results).toEqual([
      { serverId: "srv-a", projectId: "prj-a", status: "confirmed" },
    ]);
    expect(setProjectGrouping).toHaveBeenCalledWith(
      "srv-a",
      expect.objectContaining({
        logicalGroupId: null,
        expectedLogicalGroupId: GROUP_ONE,
        mutationId: "operation-unlink:srv-a:prj-a",
      }),
    );
  });

  test.each(["applied", "conflict"] as const)(
    "routes an already unlinked retry through the authority returning %s and refuses a moved source group",
    async (authorityStatus) => {
      const { adapter: fake, setProjectGrouping } = adapter({
        lists: {
          unlinked: {
            supported: true,
            projects: [
              { projectId: "prj-unlinked", logicalGroupId: null, logicalGroupRevision: 4 },
            ],
          },
          moved: {
            supported: true,
            projects: [
              { projectId: "prj-moved", logicalGroupId: GROUP_TWO, logicalGroupRevision: 6 },
            ],
          },
        },
        set: (_serverId, input) => ({
          status: authorityStatus,
          logicalGroupId: input.logicalGroupId,
          revision: 4,
        }),
      });

      const result = await runProjectGrouping(
        {
          action: "unlink",
          logicalGroupId: GROUP_ONE,
          operationId: "operation-unlink-preflight",
          members: [
            { serverId: "unlinked", projectId: "prj-unlinked", expectedRevision: 4 },
            { serverId: "moved", projectId: "prj-moved", expectedRevision: 6 },
          ],
        },
        fake,
      );
      expect(result.results).toEqual([
        authorityStatus === "applied"
          ? { serverId: "unlinked", projectId: "prj-unlinked", status: "confirmed" }
          : {
              serverId: "unlinked",
              projectId: "prj-unlinked",
              status: "conflict",
              detail: "group:none revision:4",
            },
        {
          serverId: "moved",
          projectId: "prj-moved",
          status: "conflict",
          detail: `group:${GROUP_TWO} revision:6`,
        },
      ]);
      expect(setProjectGrouping).toHaveBeenCalledTimes(1);
      expect(setProjectGrouping).toHaveBeenCalledWith(
        "unlinked",
        expect.objectContaining({
          logicalGroupId: null,
          expectedLogicalGroupId: GROUP_ONE,
          expectedRevision: 4,
        }),
      );
    },
  );

  test("reports unsupported, missing, conflict, unavailable and uncertain without blind writes", async () => {
    const listProjects = vi.fn(async (serverId: string): Promise<ProjectGroupingListResult> => {
      switch (serverId) {
        case "srv-unsupported":
          return { supported: false, projects: [] };
        case "srv-missing":
          return { supported: true, projects: [] };
        case "srv-conflict":
          return {
            supported: true,
            projects: [{ projectId: "prj-conflict", logicalGroupRevision: 2 }],
          };
        case "srv-unavailable":
          throw new Error("offline");
        case "srv-uncertain":
          return {
            supported: true,
            projects: [{ projectId: "prj-uncertain", logicalGroupRevision: 0 }],
          };
        default:
          throw new Error(`unexpected server ${serverId}`);
      }
    });
    const setProjectGrouping = vi.fn(
      async (
        serverId: string,
        input: Parameters<ProjectGroupingAdapter["setProjectGrouping"]>[1],
      ): Promise<ProjectGroupingMutationResult> => {
        if (serverId === "srv-conflict") {
          return { status: "conflict", logicalGroupId: GROUP_ONE, revision: 2 };
        }
        if (serverId === "srv-uncertain") {
          throw new ProjectGroupingError("uncertain", "connection lost after send");
        }
        return {
          status: "applied",
          logicalGroupId: input.logicalGroupId,
          revision: input.expectedRevision + 1,
        };
      },
    );
    const fake: ProjectGroupingAdapter = { listProjects, setProjectGrouping };

    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-mixed",
        members: [
          { serverId: "srv-unsupported", projectId: "prj-unsupported", expectedRevision: 0 },
          { serverId: "srv-missing", projectId: "prj-missing", expectedRevision: 0 },
          { serverId: "srv-conflict", projectId: "prj-conflict", expectedRevision: 2 },
          { serverId: "srv-unavailable", projectId: "prj-unavailable", expectedRevision: 0 },
          { serverId: "srv-uncertain", projectId: "prj-uncertain", expectedRevision: 0 },
        ],
      },
      fake,
    );
    expect(result.results.map((entry) => entry.status)).toEqual([
      "unsupported",
      "failed",
      "conflict",
      "unavailable",
      "uncertain",
    ]);
    expect(setProjectGrouping).toHaveBeenCalledTimes(2);
    expect(setProjectGrouping).toHaveBeenCalledWith("srv-conflict", expect.anything());
    expect(setProjectGrouping).toHaveBeenCalledWith("srv-uncertain", expect.anything());
  });

  test("maps a daemon not_found to failed and rejects invalid adapter rows", async () => {
    const { adapter: fake, setProjectGrouping } = adapter({
      lists: {
        gone: {
          supported: true,
          projects: [{ projectId: "prj-gone", logicalGroupRevision: 1 }],
        },
      },
      set: () => ({ status: "not_found", logicalGroupId: null, revision: 0 }),
    });
    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-gone",
        members: [{ serverId: "gone", projectId: "prj-gone", expectedRevision: 1 }],
      },
      fake,
    );
    expect(result.results).toEqual([
      {
        serverId: "gone",
        projectId: "prj-gone",
        status: "failed",
        detail: "project_not_found",
      },
    ]);

    const invalid = adapter({
      lists: {
        bad: {
          supported: true,
          projects: [{ projectId: "prj-bad", logicalGroupId: "group:one" }],
        },
      },
    });
    const invalidResult = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-invalid",
        members: [{ serverId: "bad", projectId: "prj-bad", expectedRevision: 0 }],
      },
      invalid.adapter,
    );
    expect(invalidResult.results[0]).toMatchObject({ status: "failed" });
    expect(invalid.setProjectGrouping).not.toHaveBeenCalled();
    expect(setProjectGrouping).toHaveBeenCalledTimes(1);
  });

  test("preserves a typed list failure instead of downgrading it to unavailable", async () => {
    const listProjects = vi.fn(async () => {
      throw new ProjectGroupingError("failed", "permission_denied: locked to another root");
    });
    const setProjectGrouping = vi.fn();
    const result = await runProjectGrouping(
      {
        action: "link",
        logicalGroupId: GROUP_ONE,
        operationId: "operation-locked",
        members: [{ serverId: "locked", projectId: "prj-locked", expectedRevision: 0 }],
      },
      { listProjects, setProjectGrouping } satisfies ProjectGroupingAdapter,
    );
    expect(result.results).toEqual([
      {
        serverId: "locked",
        projectId: "prj-locked",
        status: "failed",
        detail: "permission_denied: locked to another root",
      },
    ]);
    expect(setProjectGrouping).not.toHaveBeenCalled();
  });

  test("rejects duplicate hosts and invalid group ids before any adapter call", async () => {
    const { adapter: fake, listProjects, setProjectGrouping } = adapter({ lists: {} });
    await expect(
      runProjectGrouping(
        {
          action: "link",
          logicalGroupId: GROUP_ONE,
          operationId: "operation-duplicate",
          members: [
            { serverId: "srv-a", projectId: "prj-a", expectedRevision: 0 },
            { serverId: "srv-a", projectId: "prj-b", expectedRevision: 0 },
          ],
        },
        fake,
      ),
    ).rejects.toMatchObject({ code: "duplicate_server" });
    await expect(
      runProjectGrouping(
        {
          action: "link",
          logicalGroupId: "lpg_one",
          operationId: "operation-invalid-group",
          members: [{ serverId: "srv-a", projectId: "prj-a", expectedRevision: 0 }],
        },
        fake,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(listProjects).not.toHaveBeenCalled();
    expect(setProjectGrouping).not.toHaveBeenCalled();
  });
});

describe("inspectProjectGroup", () => {
  test("reports confirmed, absent, unsupported, unavailable and ambiguous hosts", async () => {
    const { adapter: fake } = adapter({
      lists: {
        confirmed: {
          supported: true,
          projects: [
            { projectId: "prj-one", logicalGroupId: GROUP_ONE, logicalGroupRevision: 1 },
            { projectId: "prj-other", logicalGroupId: null, logicalGroupRevision: 0 },
          ],
        },
        absent: { supported: true, projects: [] },
        unsupported: { supported: false, projects: [] },
        unavailable: new Error("offline"),
        ambiguous: {
          supported: true,
          projects: [
            { projectId: "prj-a", logicalGroupId: GROUP_ONE, logicalGroupRevision: 1 },
            { projectId: "prj-b", logicalGroupId: GROUP_ONE, logicalGroupRevision: 1 },
          ],
        },
      },
    });

    const result = await inspectProjectGroup(
      GROUP_ONE,
      ["confirmed", "absent", "unsupported", "unavailable", "ambiguous"],
      fake,
    );
    expect(result.results).toEqual([
      { serverId: "confirmed", status: "confirmed", projectId: "prj-one" },
      { serverId: "absent", status: "absent" },
      {
        serverId: "unsupported",
        status: "unsupported",
        detail: "host lacks logicalProjectGroups",
      },
      { serverId: "unavailable", status: "unavailable", detail: "offline" },
      {
        serverId: "ambiguous",
        status: "failed",
        detail: "multiple_projects_in_group:prj-a,prj-b",
      },
    ]);
  });

  test("rejects invalid group ids and duplicate hosts without reads", async () => {
    const { adapter: fake, listProjects } = adapter({ lists: {} });
    await expect(inspectProjectGroup("group:one", ["srv-a"], fake)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(inspectProjectGroup(GROUP_ONE, ["srv-a", "srv-a"], fake)).rejects.toMatchObject({
      code: "duplicate_server",
    });
    expect(listProjects).not.toHaveBeenCalled();
  });
});
