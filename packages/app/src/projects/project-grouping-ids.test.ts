import { describe, expect, it } from "vitest";
import { createLogicalGroupId, createProjectGroupingOperationId } from "./project-grouping-ids";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("project grouping ids", () => {
  it("uses an lpg_ prefix and a v4 uuid for logical groups", () => {
    expect(createLogicalGroupId()).toMatch(/^lpg_/);
    expect(createLogicalGroupId().slice("lpg_".length)).toMatch(uuidPattern);
  });

  it("uses a pgo_ prefix and a v4 uuid for operations", () => {
    expect(createProjectGroupingOperationId()).toMatch(/^pgo_/);
    expect(createProjectGroupingOperationId().slice("pgo_".length)).toMatch(uuidPattern);
  });

  it("does not reuse ids", () => {
    expect(createLogicalGroupId()).not.toBe(createLogicalGroupId());
    expect(createProjectGroupingOperationId()).not.toBe(createProjectGroupingOperationId());
  });
});
