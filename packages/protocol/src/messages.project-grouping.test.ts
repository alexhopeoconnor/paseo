import { describe, expect, test } from "vitest";

import { isLogicalProjectGroupId } from "./logical-project-groups.js";
import {
  ProjectGroupingSetRequestSchema,
  ProjectGroupingSetResponseSchema,
  ServerInfoStatusPayloadSchema,
  WorkspaceProjectDescriptorPayloadSchema,
} from "./messages.js";

const GROUP_ONE = "lpg_11111111-1111-4111-8111-111111111111";

describe("logical project grouping protocol", () => {
  test("project descriptors keep logical grouping optional for older daemons", () => {
    const legacy = WorkspaceProjectDescriptorPayloadSchema.parse({
      projectId: "prj_1",
      projectDisplayName: "one",
      projectRootPath: "/tmp/one",
      projectKind: "non_git",
    });
    expect(legacy.logicalGroupId).toBeUndefined();
    expect(legacy.logicalGroupRevision).toBeUndefined();

    const grouped = WorkspaceProjectDescriptorPayloadSchema.parse({
      projectId: "prj_2",
      projectDisplayName: "two",
      projectRootPath: "/tmp/two",
      projectKind: "non_git",
      logicalGroupId: GROUP_ONE,
      logicalGroupRevision: 3,
    });
    expect(grouped.logicalGroupId).toBe(GROUP_ONE);
    expect(grouped.logicalGroupRevision).toBe(3);
  });

  test("parses the exact grouping request and response", () => {
    expect(
      ProjectGroupingSetRequestSchema.parse({
        type: "project.grouping.set.request",
        requestId: "request-1",
        projectId: "prj_1",
        logicalGroupId: GROUP_ONE,
        expectedLogicalGroupId: null,
        expectedRevision: 2,
        operationId: "operation-1",
        mutationId: "operation-1:server:prj_1",
        operationFingerprint: "fingerprint",
      }),
    ).toMatchObject({ expectedRevision: 2, logicalGroupId: GROUP_ONE });

    expect(
      ProjectGroupingSetResponseSchema.parse({
        type: "project.grouping.set.response",
        payload: {
          requestId: "request-1",
          status: "conflict",
          logicalGroupId: GROUP_ONE,
          revision: 2,
        },
      }),
    ).toMatchObject({ payload: { status: "conflict", revision: 2 } });
  });

  test("rejects group ids that do not use the lpg_<uuid> shape", () => {
    expect(isLogicalProjectGroupId(GROUP_ONE)).toBe(true);
    expect(isLogicalProjectGroupId("group:one")).toBe(false);
    expect(isLogicalProjectGroupId("lpg_one")).toBe(false);
    expect(() =>
      ProjectGroupingSetRequestSchema.parse({
        type: "project.grouping.set.request",
        requestId: "request-1",
        projectId: "prj_1",
        logicalGroupId: "lpg_one",
        expectedRevision: 0,
        operationId: "operation-1",
        mutationId: "operation-1:server:prj_1",
        operationFingerprint: "fingerprint",
      }),
    ).toThrow();
  });

  test("advertises logicalProjectGroups without making it mandatory", () => {
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "srv_1",
        features: {},
      }).features?.logicalProjectGroups,
    ).toBeUndefined();
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "srv_1",
        features: { logicalProjectGroups: true },
      }).features?.logicalProjectGroups,
    ).toBe(true);
  });
});
