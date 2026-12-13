/**
 * Cross-host explicit logical project grouping.
 *
 * The daemon owns each project record and its revision. This workflow only
 * orchestrates exact `(serverId, projectId)` members supplied by the caller.
 * It never searches by path or name and never falls back to another host.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { isLogicalProjectGroupId } from "@getpaseo/protocol/logical-project-groups";

export type ProjectGroupingAction = "link" | "unlink";

export interface ProjectGroupingMember {
  serverId: string;
  projectId: string;
  expectedRevision: number;
}

export interface ProjectGroupingInput {
  action: ProjectGroupingAction;
  logicalGroupId: string;
  operationId: string;
  members: ProjectGroupingMember[];
}

export interface ProjectGroupingProject {
  projectId: string;
  logicalGroupId?: string | null;
  logicalGroupRevision?: number;
}

export interface ProjectGroupingListResult {
  supported: boolean;
  projects: ProjectGroupingProject[];
}

export interface ProjectGroupingSetInput {
  projectId: string;
  logicalGroupId: string | null;
  expectedLogicalGroupId?: string | null;
  expectedRevision: number;
  operationId: string;
  mutationId: string;
  operationFingerprint: string;
}

export interface ProjectGroupingMutationResult {
  status: "applied" | "conflict" | "not_found";
  logicalGroupId: string | null;
  revision: number;
}

export interface ProjectGroupingAdapter {
  /**
   * Returns every authorized active project on the host, or throws a typed
   * ProjectGroupingError. `supported:false` means the host lacks the feature.
   */
  listProjects(serverId: string): Promise<ProjectGroupingListResult>;
  setProjectGrouping(
    serverId: string,
    input: ProjectGroupingSetInput,
  ): Promise<ProjectGroupingMutationResult>;
}

export type ProjectGroupingMemberStatus =
  | "confirmed"
  | "conflict"
  | "unsupported"
  | "failed"
  | "unavailable"
  | "uncertain";

export interface ProjectGroupingMemberResult {
  serverId: string;
  projectId: string;
  status: ProjectGroupingMemberStatus;
  detail?: string;
}

export interface ProjectGroupingResult {
  operationId: string;
  logicalGroupId: string;
  results: ProjectGroupingMemberResult[];
}

export type ProjectGroupInspectionStatus =
  | "confirmed"
  | "absent"
  | "unavailable"
  | "unsupported"
  | "failed";

export interface ProjectGroupInspectionHostResult {
  serverId: string;
  status: ProjectGroupInspectionStatus;
  projectId?: string;
  detail?: string;
}

export interface ProjectGroupInspectionResult {
  logicalGroupId: string;
  results: ProjectGroupInspectionHostResult[];
}

/** A typed adapter or input failure. Codes are stable for callers. */
export class ProjectGroupingError extends Error {
  readonly code:
    | "invalid_input"
    | "duplicate_server"
    | "duplicate_project"
    | "invalid_adapter_result"
    | "unavailable"
    | "unsupported"
    | "uncertain"
    | "failed";

  constructor(code: ProjectGroupingError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProjectGroupingError";
    this.code = code;
  }
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ProjectGroupingError("invalid_input", `${field} must be a non-empty string`);
  }
  return value;
}

function groupId(value: unknown, field: string): string {
  const parsed = nonEmpty(value, field);
  if (!isLogicalProjectGroupId(parsed)) {
    throw new ProjectGroupingError(
      "invalid_input",
      `${field} must be a logical group id (lpg_<uuid>)`,
    );
  }
  return parsed;
}

function revision(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectGroupingError("invalid_input", `${field} must be a non-negative integer`);
  }
  return value;
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Stable content fingerprint for server replay receipts. */
function groupingFingerprint(
  input: ProjectGroupingInput,
  members: ProjectGroupingMember[],
): string {
  // Fixed field order keeps fingerprints identical across Node, browsers and native.
  const canonical = JSON.stringify({
    action: input.action,
    logicalGroupId: input.logicalGroupId,
    members: members.map(({ expectedRevision, projectId, serverId }) => ({
      expectedRevision,
      projectId,
      serverId,
    })),
    operationId: input.operationId,
    version: 1,
  });
  return bytesToHex(sha256(utf8ToBytes(canonical)));
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function conflictDetail(currentGroupId: string | null, currentRevision: number): string {
  return `group:${currentGroupId ?? "none"} revision:${currentRevision}`;
}

function mutationStatus(error: unknown): ProjectGroupingMemberStatus {
  if (error instanceof ProjectGroupingError) {
    if (
      error.code === "unavailable" ||
      error.code === "unsupported" ||
      error.code === "uncertain" ||
      error.code === "failed"
    ) {
      return error.code;
    }
  }
  if (
    error instanceof Error &&
    "code" in error &&
    (error as { code?: unknown }).code === "DAEMON_CONNECTION_LOST"
  ) {
    return "unavailable";
  }
  // The mutation may have reached the host; do not claim it failed.
  return "uncertain";
}

function validProjectList(result: unknown): result is ProjectGroupingListResult {
  if (
    !result ||
    typeof result !== "object" ||
    typeof (result as { supported?: unknown }).supported !== "boolean" ||
    !Array.isArray((result as { projects?: unknown }).projects)
  ) {
    return false;
  }
  return (result as { projects: unknown[] }).projects.every((candidate) => {
    if (!candidate || typeof candidate !== "object") return false;
    const project = candidate as {
      projectId?: unknown;
      logicalGroupId?: unknown;
      logicalGroupRevision?: unknown;
    };
    if (typeof project.projectId !== "string" || project.projectId.length === 0) return false;
    if (
      project.logicalGroupId !== undefined &&
      project.logicalGroupId !== null &&
      (typeof project.logicalGroupId !== "string" ||
        !isLogicalProjectGroupId(project.logicalGroupId))
    ) {
      return false;
    }
    if (
      project.logicalGroupRevision !== undefined &&
      (typeof project.logicalGroupRevision !== "number" ||
        !Number.isInteger(project.logicalGroupRevision) ||
        project.logicalGroupRevision < 0)
    ) {
      return false;
    }
    return true;
  });
}

type ListEntry = readonly [string, ProjectGroupingListResult | ProjectGroupingError];

async function listForMembers(
  adapter: ProjectGroupingAdapter,
  serverIds: string[],
): Promise<Map<string, ProjectGroupingListResult | ProjectGroupingError>> {
  const entries = await Promise.all(
    serverIds.map(async (serverId): Promise<ListEntry> => {
      try {
        const result: unknown = await adapter.listProjects(serverId);
        if (!validProjectList(result)) {
          return [
            serverId,
            new ProjectGroupingError(
              "invalid_adapter_result",
              `Invalid project list from ${serverId}`,
            ),
          ];
        }
        return [serverId, result];
      } catch (error) {
        if (error instanceof ProjectGroupingError) return [serverId, error];
        return [
          serverId,
          new ProjectGroupingError("unavailable", `Cannot list projects on ${serverId}`, {
            cause: error,
          }),
        ];
      }
    }),
  );
  return new Map(entries);
}

function memberResult(
  member: { serverId: string; projectId: string },
  status: ProjectGroupingMemberStatus,
  detail?: string,
): ProjectGroupingMemberResult {
  return {
    serverId: member.serverId,
    projectId: member.projectId,
    status,
    ...(detail === undefined ? {} : { detail }),
  };
}

function failureStatus(error: ProjectGroupingError): "unsupported" | "failed" | "unavailable" {
  if (error.code === "unsupported") return "unsupported";
  if (error.code === "invalid_adapter_result" || error.code === "failed") return "failed";
  return "unavailable";
}

function listFailureResult(
  member: ProjectGroupingMember,
  error: ProjectGroupingError,
): ProjectGroupingMemberResult {
  return memberResult(member, failureStatus(error), errorDetail(error.cause ?? error));
}

interface MemberPreflightResult {
  kind: "result";
  result: ProjectGroupingMemberResult;
}

interface MemberPreflightApply {
  kind: "apply";
  member: ProjectGroupingMember;
  expectedLogicalGroupId: string | null;
}

type MemberPreflight = MemberPreflightResult | MemberPreflightApply;

function preflightMember(
  member: ProjectGroupingMember,
  list: ProjectGroupingListResult | ProjectGroupingError | undefined,
  desiredGroupId: string | null,
  logicalGroupId: string,
): MemberPreflight {
  if (!list) {
    return {
      kind: "result",
      result: memberResult(member, "failed", `Missing project list for ${member.serverId}`),
    };
  }
  if (list instanceof ProjectGroupingError) {
    return { kind: "result", result: listFailureResult(member, list) };
  }
  if (!list.supported) {
    return {
      kind: "result",
      result: memberResult(member, "unsupported", "host lacks logicalProjectGroups"),
    };
  }
  const current = list.projects.find((project) => project.projectId === member.projectId);
  if (!current) {
    return { kind: "result", result: memberResult(member, "failed", "project_not_found") };
  }
  const currentGroupId = current.logicalGroupId ?? null;
  const currentRevision = current.logicalGroupRevision ?? 0;
  if (currentGroupId !== desiredGroupId) {
    if (desiredGroupId === null) {
      // Never silently unlink a project that has moved to another group.
      if (currentGroupId !== logicalGroupId) {
        return {
          kind: "result",
          result: memberResult(member, "conflict", conflictDetail(currentGroupId, currentRevision)),
        };
      }
    } else if (currentGroupId !== null) {
      // Never silently move a project out of another explicit group.
      return {
        kind: "result",
        result: memberResult(member, "conflict", conflictDetail(currentGroupId, currentRevision)),
      };
    }
    if (currentRevision !== member.expectedRevision) {
      return {
        kind: "result",
        result: memberResult(member, "conflict", conflictDetail(currentGroupId, currentRevision)),
      };
    }
  }
  return {
    kind: "apply",
    member,
    // Link always names the unlinked source state, so a retry after a lost
    // response carries byte-identical request content; unlink names the
    // requested source group for the same reason.
    expectedLogicalGroupId: desiredGroupId === null ? logicalGroupId : null,
  };
}

function validMutationResult(
  mutation: ProjectGroupingMutationResult | undefined,
): mutation is ProjectGroupingMutationResult {
  if (!mutation) return false;
  if (
    mutation.status !== "applied" &&
    mutation.status !== "conflict" &&
    mutation.status !== "not_found"
  ) {
    return false;
  }
  if (
    mutation.logicalGroupId !== null &&
    (typeof mutation.logicalGroupId !== "string" ||
      !isLogicalProjectGroupId(mutation.logicalGroupId))
  ) {
    return false;
  }
  return (
    typeof mutation.revision === "number" &&
    Number.isInteger(mutation.revision) &&
    mutation.revision >= 0
  );
}

async function applyMember(
  preflight: MemberPreflightApply,
  adapter: ProjectGroupingAdapter,
  desiredGroupId: string | null,
  operationId: string,
  operationFingerprint: string,
): Promise<ProjectGroupingMemberResult> {
  const { member } = preflight;
  try {
    const mutation = await adapter.setProjectGrouping(member.serverId, {
      projectId: member.projectId,
      logicalGroupId: desiredGroupId,
      expectedLogicalGroupId: preflight.expectedLogicalGroupId,
      expectedRevision: member.expectedRevision,
      operationId,
      mutationId: `${operationId}:${member.serverId}:${member.projectId}`,
      operationFingerprint,
    });
    if (!validMutationResult(mutation)) {
      return memberResult(member, "failed", "invalid_adapter_result");
    }
    if (mutation.status === "not_found") {
      return memberResult(member, "failed", "project_not_found");
    }
    if (mutation.status === "conflict") {
      return memberResult(
        member,
        "conflict",
        conflictDetail(mutation.logicalGroupId, mutation.revision),
      );
    }
    if (
      mutation.logicalGroupId !== desiredGroupId ||
      (mutation.revision !== member.expectedRevision &&
        mutation.revision !== member.expectedRevision + 1)
    ) {
      return memberResult(member, "uncertain", "unexpected_mutation_receipt");
    }
    return memberResult(member, "confirmed");
  } catch (error) {
    return memberResult(member, mutationStatus(error), errorDetail(error));
  }
}

/** Links or unlinks explicit existing projects on their owning hosts. */
export async function runProjectGrouping(
  input: ProjectGroupingInput,
  adapter: ProjectGroupingAdapter,
): Promise<ProjectGroupingResult> {
  if (input.action !== "link" && input.action !== "unlink") {
    throw new ProjectGroupingError("invalid_input", "action must be link or unlink");
  }
  const logicalGroupId = groupId(input.logicalGroupId, "logicalGroupId");
  const operationId = nonEmpty(input.operationId, "operationId");
  if (!Array.isArray(input.members) || input.members.length === 0) {
    throw new ProjectGroupingError("invalid_input", "members must not be empty");
  }
  const seenServers = new Set<string>();
  const seenProjects = new Set<string>();
  const members = input.members.map((member, index) => {
    const serverId = nonEmpty(member?.serverId, `members[${index}].serverId`);
    const projectId = nonEmpty(member?.projectId, `members[${index}].projectId`);
    const expectedRevision = revision(
      member?.expectedRevision,
      `members[${index}].expectedRevision`,
    );
    if (seenServers.has(serverId)) {
      throw new ProjectGroupingError(
        "duplicate_server",
        `Only one project per host is supported (${serverId})`,
      );
    }
    seenServers.add(serverId);
    const projectKey = `${serverId}\0${projectId}`;
    if (seenProjects.has(projectKey)) {
      throw new ProjectGroupingError(
        "duplicate_project",
        `Duplicate member ${serverId}/${projectId}`,
      );
    }
    seenProjects.add(projectKey);
    return { serverId, projectId, expectedRevision };
  });

  // The fingerprint binds every member and the caller's operation identity.
  const operationFingerprint = groupingFingerprint(
    { ...input, logicalGroupId, operationId },
    [...members].sort(
      (left, right) =>
        compareText(left.serverId, right.serverId) || compareText(left.projectId, right.projectId),
    ),
  );
  const lists = await listForMembers(adapter, [...seenServers]);
  const desiredGroupId = input.action === "link" ? logicalGroupId : null;

  const results = await Promise.all(
    members.map(async (member): Promise<ProjectGroupingMemberResult> => {
      const preflight = preflightMember(
        member,
        lists.get(member.serverId),
        desiredGroupId,
        logicalGroupId,
      );
      if (preflight.kind === "result") return preflight.result;
      return applyMember(preflight, adapter, desiredGroupId, operationId, operationFingerprint);
    }),
  );

  return { operationId, logicalGroupId, results };
}

/** Reads the explicit group on each host without mutating anything. */
export async function inspectProjectGroup(
  logicalGroupId: string,
  serverIds: string[],
  adapter: ProjectGroupingAdapter,
): Promise<ProjectGroupInspectionResult> {
  const groupIdValue = groupId(logicalGroupId, "logicalGroupId");
  if (!Array.isArray(serverIds) || serverIds.length === 0) {
    throw new ProjectGroupingError("invalid_input", "serverIds must not be empty");
  }
  const uniqueServerIds: string[] = [];
  for (const [index, raw] of serverIds.entries()) {
    const serverId = nonEmpty(raw, `serverIds[${index}]`);
    if (uniqueServerIds.includes(serverId)) {
      throw new ProjectGroupingError("duplicate_server", `Duplicate serverId ${serverId}`);
    }
    uniqueServerIds.push(serverId);
  }

  const lists = await listForMembers(adapter, uniqueServerIds);
  const results = uniqueServerIds.map((serverId): ProjectGroupInspectionHostResult => {
    const list = lists.get(serverId);
    if (!list) {
      return { serverId, status: "failed", detail: `Missing project list for ${serverId}` };
    }
    if (list instanceof ProjectGroupingError) {
      return {
        serverId,
        status: failureStatus(list),
        detail: errorDetail(list.cause ?? list),
      };
    }
    if (!list.supported) {
      return { serverId, status: "unsupported", detail: "host lacks logicalProjectGroups" };
    }
    const matches = list.projects.filter(
      (project) => (project.logicalGroupId ?? null) === groupIdValue,
    );
    if (matches.length === 0) return { serverId, status: "absent" };
    if (matches.length > 1) {
      return {
        serverId,
        status: "failed",
        detail: `multiple_projects_in_group:${matches.map((project) => project.projectId).join(",")}`,
      };
    }
    return {
      serverId,
      status: "confirmed",
      projectId: matches[0]!.projectId,
    };
  });
  return { logicalGroupId: groupIdValue, results };
}
