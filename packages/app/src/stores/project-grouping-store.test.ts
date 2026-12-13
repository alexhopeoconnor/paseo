import { describe, expect, it } from "vitest";
import { latestPendingProjectGrouping } from "./project-grouping-store";

describe("latestPendingProjectGrouping", () => {
  it("returns the newest operation touching the exact host project", () => {
    const state = {
      pendingByOperationId: {
        older: {
          operationId: "older",
          action: "link" as const,
          logicalGroupId: "lpg_one",
          members: [{ serverId: "host-a", projectId: "prj_a", expectedRevision: 0 }],
          results: [],
          updatedAt: 1,
        },
        newer: {
          operationId: "newer",
          action: "unlink" as const,
          logicalGroupId: "lpg_one",
          members: [{ serverId: "host-a", projectId: "prj_a", expectedRevision: 2 }],
          results: [{ serverId: "host-a", projectId: "prj_a", status: "unavailable" as const }],
          updatedAt: 2,
        },
        empty: {
          operationId: "empty",
          action: "unlink" as const,
          logicalGroupId: "lpg_one",
          members: [{ serverId: "host-a", projectId: "prj_a", expectedRevision: 2 }],
          results: [],
          updatedAt: 4,
        },
        other: {
          operationId: "other",
          action: "link" as const,
          logicalGroupId: "lpg_two",
          members: [{ serverId: "host-b", projectId: "prj_b", expectedRevision: 0 }],
          results: [],
          updatedAt: 3,
        },
      },
    };

    expect(
      latestPendingProjectGrouping(state, { serverId: "host-a", projectId: "prj_a" })?.operationId,
    ).toBe("empty");
    expect(
      latestPendingProjectGrouping(state, { serverId: "host-a", projectId: "prj_missing" }),
    ).toBeNull();
  });
});
