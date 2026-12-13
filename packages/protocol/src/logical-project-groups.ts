import { z } from "zod";

/**
 * Logical project groups cross host boundaries, so their identifiers must be
 * created, validated and persisted in one shape everywhere.
 */
export const LOGICAL_PROJECT_GROUP_ID_PATTERN =
  /^lpg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const LogicalProjectGroupIdSchema = z
  .string()
  .regex(LOGICAL_PROJECT_GROUP_ID_PATTERN, "Expected a logical group id (lpg_<uuid>)");

export function isLogicalProjectGroupId(value: string): boolean {
  return LOGICAL_PROJECT_GROUP_ID_PATTERN.test(value);
}
