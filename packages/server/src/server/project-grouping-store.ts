import { promises as fs } from "node:fs";
import { LogicalProjectGroupIdSchema } from "@getpaseo/protocol/logical-project-groups";
import type { Logger } from "pino";
import { z } from "zod";

import { writeJsonFileAtomic } from "./atomic-file.js";

/** Keep receipts bounded without evicting the newest matching operation. */
export const PROJECT_GROUPING_RECEIPT_LIMIT = 64;

export const ProjectGroupingReceiptSchema = z.object({
  operationId: z.string().min(1).max(512),
  mutationId: z.string().min(1).max(1024),
  operationFingerprint: z.string().min(1).max(1024),
  projectId: z.string().min(1).max(512),
  logicalGroupId: LogicalProjectGroupIdSchema.nullable(),
  expectedLogicalGroupId: LogicalProjectGroupIdSchema.nullable().optional(),
  expectedRevision: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  at: z.string(),
});

export type ProjectGroupingReceipt = z.infer<typeof ProjectGroupingReceiptSchema>;

export const ProjectGroupingProjectStateSchema = z.object({
  logicalGroupId: LogicalProjectGroupIdSchema.nullable(),
  revision: z.number().int().nonnegative(),
});

type ProjectGroupingState = z.infer<typeof ProjectGroupingProjectStateSchema>;

/** Public read shape: persisted records never carry these fields. */
export interface ProjectGroupingSnapshot {
  logicalGroupId: string | null;
  logicalGroupRevision: number;
}

export const ProjectGroupingFileSchema = z.object({
  version: z.literal(1),
  projects: z.record(z.string(), ProjectGroupingProjectStateSchema).default({}),
  operations: z.array(ProjectGroupingReceiptSchema).max(PROJECT_GROUPING_RECEIPT_LIMIT).default([]),
});

export type ProjectGroupingFileState = z.infer<typeof ProjectGroupingFileSchema>;

export const ProjectGroupingSetInputSchema = z.object({
  projectId: z.string().min(1).max(512),
  logicalGroupId: LogicalProjectGroupIdSchema.nullable(),
  expectedLogicalGroupId: LogicalProjectGroupIdSchema.nullable().optional(),
  expectedRevision: z.number().int().nonnegative(),
  operationId: z.string().min(1).max(512),
  mutationId: z.string().min(1).max(1024),
  operationFingerprint: z.string().min(1).max(1024),
});

export type ProjectGroupingSetInput = z.infer<typeof ProjectGroupingSetInputSchema>;

export interface ProjectGroupingSetResult {
  status: "applied" | "conflict" | "not_found";
  logicalGroupId: string | null;
  revision: number;
}

export interface ProjectGroupingApplyOutcome {
  result: ProjectGroupingSetResult;
  changed: boolean;
}

interface ProjectGroupingEvaluation {
  result: ProjectGroupingSetResult;
  nextState: ProjectGroupingFileState | null;
  groupingChanged: boolean;
}

/** A caller-shaped request that must be fixed before it reaches the store. */
export class ProjectGroupingInputError extends Error {
  readonly code = "invalid_input" as const;

  constructor(message: string) {
    super(message);
    this.name = "ProjectGroupingInputError";
  }
}

function emptyState(): ProjectGroupingFileState {
  return { version: 1, projects: {}, operations: [] };
}

function applied(snapshot: ProjectGroupingState): ProjectGroupingSetResult {
  return {
    status: "applied",
    logicalGroupId: snapshot.logicalGroupId,
    revision: snapshot.revision,
  };
}

function conflict(snapshot: ProjectGroupingState): ProjectGroupingSetResult {
  return {
    status: "conflict",
    logicalGroupId: snapshot.logicalGroupId,
    revision: snapshot.revision,
  };
}

function notFound(): ProjectGroupingSetResult {
  return { status: "not_found", logicalGroupId: null, revision: 0 };
}

/**
 * The authoritative per-host logical grouping sidecar.
 *
 * Membership, revision and replay receipts live in their own atomic file so
 * project reconciliation and older daemons rewriting projects.json cannot
 * erase them. One mutation queue serializes every host mutation, which makes
 * the one-active-member-per-host rule hold for concurrent link pairs.
 */
export class FileBackedProjectGroupingStore {
  private readonly filePath: string;
  private readonly logger: Logger;
  private readonly writeState: (filePath: string, state: ProjectGroupingFileState) => Promise<void>;
  private state: ProjectGroupingFileState = emptyState();
  private loadPromise: Promise<void> | null = null;
  private damaged = false;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    logger: Logger,
    options?: {
      writeState?: (filePath: string, state: ProjectGroupingFileState) => Promise<void>;
    },
  ) {
    this.filePath = filePath;
    this.logger = logger.child({
      module: "workspace-registry",
      component: "project-groups",
    });
    this.writeState = options?.writeState ?? ((path, state) => writeJsonFileAtomic(path, state));
  }

  async initialize(): Promise<void> {
    await this.load();
  }

  async get(projectId: string): Promise<ProjectGroupingSnapshot | null> {
    await this.load();
    this.assertHealthy();
    const state = this.state.projects[projectId];
    return state
      ? {
          logicalGroupId: state.logicalGroupId,
          logicalGroupRevision: state.revision,
        }
      : null;
  }

  async list(): Promise<ReadonlyMap<string, ProjectGroupingSnapshot>> {
    await this.load();
    this.assertHealthy();
    return new Map(
      Object.entries(this.state.projects).map(([projectId, state]) => [
        projectId,
        {
          logicalGroupId: state.logicalGroupId,
          logicalGroupRevision: state.revision,
        },
      ]),
    );
  }

  /**
   * Applies at most one grouping write. Concurrent calls are serialized, and
   * the file write commits before the in-memory state becomes visible.
   */
  async apply(
    input: ProjectGroupingSetInput,
    activeProjectIds: ReadonlySet<string>,
    timestamp: string,
  ): Promise<ProjectGroupingApplyOutcome> {
    return this.withMutationLock(async () => {
      await this.load();
      this.assertHealthy();
      const outcome = this.evaluate(
        ProjectGroupingSetInputSchema.parse(input),
        activeProjectIds,
        timestamp,
      );
      if (!outcome.nextState) {
        return { result: outcome.result, changed: false };
      }
      await this.writeState(this.filePath, outcome.nextState);
      this.state = outcome.nextState;
      return { result: outcome.result, changed: outcome.groupingChanged };
    });
  }

  private evaluate(
    input: ProjectGroupingSetInput,
    activeProjectIds: ReadonlySet<string>,
    timestamp: string,
  ): ProjectGroupingEvaluation {
    this.assertUnlinkSource(input);
    if (!activeProjectIds.has(input.projectId)) {
      return { result: notFound(), nextState: null, groupingChanged: false };
    }

    const current = this.state.projects[input.projectId] ?? {
      logicalGroupId: null,
      revision: 0,
    };
    const receipt = this.findReceipt(input);
    if (receipt) {
      return this.replayOutcome(input, current, receipt);
    }
    const preflight = this.preflightOutcome(input, current, activeProjectIds);
    if (preflight) return preflight;
    return this.appliedOutcome(input, current, timestamp);
  }

  private assertUnlinkSource(input: ProjectGroupingSetInput): void {
    if (input.logicalGroupId === null && input.expectedLogicalGroupId === undefined) {
      throw new ProjectGroupingInputError("Unlinking a project requires expectedLogicalGroupId");
    }
  }

  private findReceipt(input: ProjectGroupingSetInput): ProjectGroupingReceipt | undefined {
    const mutationReceipt = this.state.operations.find(
      (receipt) => receipt.mutationId === input.mutationId,
    );
    if (mutationReceipt) return mutationReceipt;
    return this.state.operations.find((receipt) => receipt.operationId === input.operationId);
  }

  private replayOutcome(
    input: ProjectGroupingSetInput,
    current: ProjectGroupingState,
    receipt: ProjectGroupingReceipt,
  ): ProjectGroupingEvaluation {
    const sameRequest =
      receipt.operationId === input.operationId &&
      receipt.mutationId === input.mutationId &&
      receipt.operationFingerprint === input.operationFingerprint &&
      receipt.projectId === input.projectId &&
      receipt.logicalGroupId === input.logicalGroupId &&
      receipt.expectedLogicalGroupId === input.expectedLogicalGroupId &&
      receipt.expectedRevision === input.expectedRevision;
    const stateMatches =
      current.logicalGroupId === receipt.logicalGroupId && current.revision === receipt.revision;
    return {
      result: sameRequest && stateMatches ? applied(receipt) : conflict(current),
      nextState: null,
      groupingChanged: false,
    };
  }

  private preflightOutcome(
    input: ProjectGroupingSetInput,
    current: ProjectGroupingState,
    activeProjectIds: ReadonlySet<string>,
  ): ProjectGroupingEvaluation | null {
    const desired = input.logicalGroupId;
    if (desired === null && current.logicalGroupId !== (input.expectedLogicalGroupId ?? null)) {
      return this.conflictOutcome(current);
    }
    const atTarget = current.logicalGroupId === desired;
    if (!atTarget && desired !== null && current.logicalGroupId !== null) {
      // A link never steals a project from another explicit group.
      return this.conflictOutcome(current);
    }
    if (
      !atTarget &&
      desired !== null &&
      this.hasGroupMember(desired, input.projectId, activeProjectIds)
    ) {
      return this.conflictOutcome(current);
    }
    // A no-op still binds its operation to this exact state and revision. An
    // exact receipt replay was handled above, so a stale revision here is not
    // a replay.
    if (input.expectedRevision !== current.revision) {
      return this.conflictOutcome(current);
    }
    return null;
  }

  private hasGroupMember(
    desired: string,
    targetProjectId: string,
    activeProjectIds: ReadonlySet<string>,
  ): boolean {
    for (const [projectId, grouping] of Object.entries(this.state.projects)) {
      if (projectId === targetProjectId || !activeProjectIds.has(projectId)) continue;
      if (grouping.logicalGroupId === desired) return true;
    }
    return false;
  }

  private conflictOutcome(current: ProjectGroupingState): ProjectGroupingEvaluation {
    return { result: conflict(current), nextState: null, groupingChanged: false };
  }

  private appliedOutcome(
    input: ProjectGroupingSetInput,
    current: ProjectGroupingState,
    timestamp: string,
  ): ProjectGroupingEvaluation {
    const desired = input.logicalGroupId;
    const atTarget = current.logicalGroupId === desired;
    const revision = atTarget ? current.revision : current.revision + 1;
    const nextReceipt: ProjectGroupingReceipt = {
      operationId: input.operationId,
      mutationId: input.mutationId,
      operationFingerprint: input.operationFingerprint,
      projectId: input.projectId,
      logicalGroupId: desired,
      ...(input.expectedLogicalGroupId === undefined
        ? {}
        : { expectedLogicalGroupId: input.expectedLogicalGroupId }),
      expectedRevision: input.expectedRevision,
      revision,
      at: timestamp,
    };
    return {
      result: { status: "applied", logicalGroupId: desired, revision },
      nextState: {
        version: 1,
        projects: atTarget
          ? this.state.projects
          : {
              ...this.state.projects,
              [input.projectId]: { logicalGroupId: desired, revision },
            },
        operations: [...this.state.operations, nextReceipt].slice(-PROJECT_GROUPING_RECEIPT_LIMIT),
      },
      groupingChanged: !atTarget,
    };
  }

  private assertHealthy(): void {
    if (this.damaged) {
      throw new Error(
        "Project grouping store is damaged; repair or remove it before reading or mutating grouping",
      );
    }
  }

  private async load(): Promise<void> {
    this.loadPromise ??= this.loadOnce();
    await this.loadPromise;
  }

  private async loadOnce(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      this.state = ProjectGroupingFileSchema.parse(JSON.parse(raw));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        // Keep the original bytes untouched. The next mutation fails closed
        // instead of overwriting the evidence with an empty sidecar.
        this.damaged = true;
        this.logger.error(
          { err: error, filePath: this.filePath },
          "Failed to load project grouping sidecar; reads and mutations are blocked until it is repaired",
        );
      }
      this.state = emptyState();
    }
  }

  private async withMutationLock<TResult>(run: () => Promise<TResult>): Promise<TResult> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }
}
