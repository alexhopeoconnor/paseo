import { ARCHIVE_STOP_PENDING_METADATA_KEY } from "./persistence-metadata.js";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import { z } from "zod";
import type { Logger } from "pino";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

import { DatabaseClosedError, type DaemonDatabase } from "../database/index.js";
import { exists, findBackups, moveToBackup } from "../file-backup.js";
import {
  AgentFeatureSchema,
  AgentMetricSchema,
  AgentOptionControlSchema,
  AgentStatusSchema,
} from "../messages.js";
import { toStoredAgentRecord } from "./agent-projections.js";
import { importLegacyAgentRecords } from "./agent-storage-legacy.js";
import {
  AgentStorageTable,
  agentStorageSchema,
  encodeAgentRecord,
  isMidTurn,
  type ImportHoldings,
  providerSessionHandles,
  type AgentHead,
  type AgentOrderBatch,
  type AgentOrderQuery,
} from "./agent-storage-table.js";
import type { ManagedAgent } from "./agent-manager.js";
import {
  type AgentMetric,
  type AgentOptionControl,
  type AgentPersistenceHandle,
  type AgentRuntimeInfo,
  type AgentCapabilityFlags,
  type AgentMode,
  type AgentSessionConfig,
  type AgentSlashCommand,
} from "./agent-sdk-types.js";
import { AGENT_MODE_OBJECT_SCHEMA } from "./provider-catalog-cache.js";
import { AgentOwnerSchema, type AgentOwner, type DaemonAgentOwner } from "./agent-owner.js";
import { controlsFromFeatures } from "@getpaseo/protocol/option-controls";
import { foldFeatureValues } from "./option-controls.js";

export const ARCHIVE_STOP_INTENT_RECORD_KEY = "paseoArchiveStopIntent" as const;

export interface ArchiveStopIntent {
  version: 1;
  operation: "archive" | "terminate";
  requestedAt: string;
}

interface AgentStorageUpsertOptions {
  /** Only the verified archive/terminate terminal paths may remove this guard. */
  clearArchiveStopIntent?: boolean;
  /** Only the archive/terminate transition may introduce a new record-level intent. */
  createArchiveStopIntent?: boolean;
  /** Only the verified archive/terminate terminal paths may remove this guard. */
  clearArchiveStopPending?: boolean;
  /** Only the archive/terminate transition may introduce a new native-stop guard. */
  createArchiveStopPending?: boolean;
  /** Only the verified native-restore path may reopen an archived record. */
  allowUnarchive?: boolean;
}

const SERIALIZABLE_CONFIG_SCHEMA = z
  .object({
    modeId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read-only; folded on parse.
    featureValues: z.record(z.string(), z.unknown()).nullable().optional(),
    providerOptions: z.record(z.string(), z.unknown()).nullable().optional(),
    toolPolicy: z
      .object({
        preapproved: z.array(
          z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("mcp"), server: z.string(), tool: z.string() }).strict(),
            z.object({ kind: z.literal("tool"), name: z.string() }).strict(),
          ]),
        ),
        unmatched: z.enum(["ask", "deny"]).optional(),
        denyMessage: z.string().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    systemPrompt: z.string().nullable().optional(),
    mcpServers: z.record(z.string(), z.any()).nullable().optional(),
  })
  .passthrough()
  .nullable()
  .optional();

const PERSISTENCE_HANDLE_OBJECT_SCHEMA = z
  .object({
    provider: z.string(),
    sessionId: z.string(),
    nativeHandle: z.any().optional(),
    metadata: z.record(z.string(), z.any()).optional(),
  })
  .passthrough();

const STORED_CAPABILITY_FLAGS_SCHEMA: z.ZodType<AgentCapabilityFlags> = z
  .object({
    supportsStreaming: z.boolean(),
    supportsSessionPersistence: z.boolean(),
    supportsSessionListing: z.boolean().optional(),
    supportsDynamicModes: z.boolean(),
    supportsMcpServers: z.boolean(),
    supportsHttpMcpServers: z.boolean().optional(),
    supportsNativePaseoTools: z.boolean().optional(),
    supportsAppendSystemPrompt: z.boolean().optional(),
    supportsReasoningStream: z.boolean(),
    supportsToolInvocations: z.boolean(),
    supportsRewindConversation: z.boolean().optional(),
    supportsRewindFiles: z.boolean().optional(),
    supportsRewindBoth: z.boolean().optional(),
  })
  .catchall(z.boolean().optional());

const STORED_AGENT_MODE_SCHEMA: z.ZodType<AgentMode> = AGENT_MODE_OBJECT_SCHEMA;

const STORED_AGENT_SLASH_COMMAND_SCHEMA: z.ZodType<AgentSlashCommand> = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string(),
  kind: z.enum(["command", "skill"]).optional().catch("command"),
});

const PERSISTENCE_HANDLE_SCHEMA = PERSISTENCE_HANDLE_OBJECT_SCHEMA.nullable().optional();

const RAW_STORED_AGENT_SCHEMA = z
  .object({
    id: z.string(),
    provider: z.string(),
    cwd: z.string(),
    workspaceId: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastActivityAt: z.string().optional(),
    lastUserMessageAt: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    labels: z.record(z.string(), z.string()).default({}),
    metadata: z.record(z.string(), z.custom<JsonValue>()).default({}),
    lastStatus: AgentStatusSchema.default("closed"),
    resumeOnStartup: z.boolean().optional(),
    lastModeId: z.string().nullable().optional(),
    config: SERIALIZABLE_CONFIG_SCHEMA,
    launchEnv: z.record(z.string(), z.string()).optional(),
    runtimeInfo: z
      .object({
        provider: z.string(),
        sessionId: z.string().nullable(),
        model: z.string().nullable().optional(),
        thinkingOptionId: z.string().nullable().optional(),
        modeId: z.string().nullable().optional(),
        extra: z.record(z.string(), z.unknown()).optional(),
      })
      .passthrough()
      .optional(),
    controls: z.array(AgentOptionControlSchema).optional(),
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read-only; becomes controls.
    features: z.array(AgentFeatureSchema).optional(),
    lastCapabilities: STORED_CAPABILITY_FLAGS_SCHEMA.optional().catch(undefined),
    lastAvailableModes: z.array(STORED_AGENT_MODE_SCHEMA).optional().catch(undefined),
    lastCommands: z.array(STORED_AGENT_SLASH_COMMAND_SCHEMA).nullable().optional().catch(undefined),
    persistence: PERSISTENCE_HANDLE_SCHEMA,
    previousSessions: z.array(PERSISTENCE_HANDLE_OBJECT_SCHEMA).optional(),
    sessionMetrics: z.array(AgentMetricSchema).optional(),
    lastError: z.string().nullable().optional(),
    lastSettledTurnId: z.string().nullable().optional(),
    requiresAttention: z.boolean().optional(),
    attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
    attentionTimestamp: z.string().nullable().optional(),
    internal: z.boolean().optional(),
    background: z.boolean().optional(),
    archivedAt: z.string().nullable().optional(),
    /** Queued message IDs cleared by an archive whose durable store removal is not yet confirmed. */
    archivedQueueIds: z.array(z.string().min(1)).optional(),
    // This private guard records only that an archive/terminate transition began
    // before its provider supplied a resumable identity. It is intentionally
    // opaque here so malformed-present data stays fail-closed in the manager.
    [ARCHIVE_STOP_INTENT_RECORD_KEY]: z.unknown().optional(),
    owner: AgentOwnerSchema.optional(),
    // Loading must not compact a record produced by a newer daemon.  The
    // projection path preserves these opaque fields on later writes.
  })
  .passthrough();

export type SerializableAgentConfig = Pick<
  AgentSessionConfig,
  | "modeId"
  | "model"
  | "thinkingOptionId"
  | "providerOptions"
  | "toolPolicy"
  | "systemPrompt"
  | "mcpServers"
>;

/**
 * Zod's passthrough output carries an index signature. Do not derive this
 * public storage type with Omit from that output: TypeScript then loses every
 * known property behind `unknown`. Keep the normalized known surface explicit
 * and intersect it with opaque future fields only at the boundary.
 */
type OpaqueStoredFields = Record<string, unknown>;
// Keep the public normalized surface structural. Intersecting an SDK
// interface with a string index signature makes ordinary SDK values fail
// assignability even though their runtime bytes are valid. Opaque fields stay
// on the parsed object and are preserved by the write-boundary helpers below.
type StoredAgentConfig = SerializableAgentConfig;
type RawStoredAgentConfig = StoredAgentConfig &
  OpaqueStoredFields & {
    featureValues?: Record<string, unknown> | null;
  };
type StoredPersistenceHandle = AgentPersistenceHandle;
type StoredRuntimeInfo = AgentRuntimeInfo;

interface KnownStoredAgentRecord {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
  lastUserMessageAt?: string | null;
  title?: string | null;
  labels: Record<string, string>;
  metadata: Record<string, JsonValue>;
  lastStatus: AgentLifecycleStatus;
  resumeOnStartup?: boolean;
  lastModeId?: string | null;
  config?: StoredAgentConfig | null;
  launchEnv?: Record<string, string>;
  runtimeInfo?: StoredRuntimeInfo;
  controls?: AgentOptionControl[];
  lastCapabilities?: AgentCapabilityFlags;
  lastAvailableModes?: AgentMode[];
  lastCommands?: AgentSlashCommand[] | null;
  persistence?: StoredPersistenceHandle | null;
  /** Provider-switch handoff targets retain their prior resumable identities. */
  previousSessions?: StoredPersistenceHandle[];
  sessionMetrics?: AgentMetric[];
  lastError?: string | null;
  lastSettledTurnId?: string | null;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  attentionTimestamp?: string | null;
  internal?: boolean;
  background?: boolean;
  archivedAt?: string | null;
  /** Queued message IDs cleared by an archive whose durable store removal is not yet confirmed. */
  archivedQueueIds?: string[];
  [ARCHIVE_STOP_INTENT_RECORD_KEY]?: unknown;
  owner?: AgentOwner;
}

/** Records carry `providerOptions` and `controls` only; legacy fields are folded when read. */
export type StoredAgentRecord = KnownStoredAgentRecord;

type RawStoredAgentRecord = Omit<KnownStoredAgentRecord, "config" | "controls"> &
  OpaqueStoredFields & {
    config?: RawStoredAgentConfig | null;
    controls?: AgentOptionControl[];
    features?: z.infer<typeof AgentFeatureSchema>[];
  };

// COMPAT(daemonOwnedToolPolicy): added in v0.21.0, remove after 2027-06-08.
// A daemon-owned agent stored without `unmatched` was refused everything it had not been granted.
function foldDaemonOwnedToolPolicy(record: RawStoredAgentRecord): RawStoredAgentRecord["config"] {
  const { config, owner } = record;
  if (owner?.kind !== "daemon" || config?.toolPolicy?.unmatched) return config;
  return {
    ...config,
    toolPolicy: { preapproved: [], ...config?.toolPolicy, unmatched: "deny" },
  };
}

// COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
function foldLegacyRecordFields(record: RawStoredAgentRecord): StoredAgentRecord {
  const { features, config: _config, controls, ...rest } = record;
  const config = foldDaemonOwnedToolPolicy(record);
  return {
    ...rest,
    ...(config ? { config: foldFeatureValues(config) as StoredAgentConfig } : { config }),
    ...((controls ?? features) ? { controls: controls ?? controlsFromFeatures(features) } : {}),
  } as StoredAgentRecord;
}

const STORED_RECORD_KEYS = new Set([
  "id",
  "provider",
  "cwd",
  "workspaceId",
  "createdAt",
  "updatedAt",
  "lastActivityAt",
  "lastUserMessageAt",
  "title",
  "labels",
  "metadata",
  "lastStatus",
  "resumeOnStartup",
  "lastModeId",
  "lastCapabilities",
  "lastAvailableModes",
  "lastCommands",
  "lastSettledTurnId",
  "config",
  "launchEnv",
  "runtimeInfo",
  "controls",
  "features",
  "persistence",
  "previousSessions",
  "sessionMetrics",
  "lastError",
  "requiresAttention",
  "attentionReason",
  "attentionTimestamp",
  "internal",
  "background",
  "archivedAt",
  "archivedQueueIds",
  ARCHIVE_STOP_INTENT_RECORD_KEY,
  "owner",
]);

const STORED_CONFIG_KEYS = new Set([
  "modeId",
  "model",
  "thinkingOptionId",
  "featureValues",
  "providerOptions",
  "toolPolicy",
  "systemPrompt",
  "mcpServers",
]);

const PERSISTENCE_HANDLE_KEYS = new Set(["provider", "sessionId", "nativeHandle", "metadata"]);
const RUNTIME_INFO_KEYS = new Set([
  "provider",
  "sessionId",
  "model",
  "thinkingOptionId",
  "modeId",
  "extra",
]);

function opaqueFields(value: object, known: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)));
}

function preserveOpaqueObjectFields<T extends object>(
  previous: T | null | undefined,
  next: T | null | undefined,
  known: ReadonlySet<string>,
): T | null | undefined {
  if (!previous || !next) return next;
  return { ...opaqueFields(previous, known), ...next } as T;
}

/**
 * Preserve data written by a newer daemon without letting known legacy fields
 * reappear after their explicit read transform.  This is deliberately a
 * write-time merge: loading remains read-only and never rewrites/compacts a
 * record just because this version does not recognize every field.
 */
function preserveOpaqueRecordFields(
  previous: StoredAgentRecord | null,
  next: StoredAgentRecord,
): StoredAgentRecord {
  const merged = {
    ...(previous ? opaqueFields(previous, STORED_RECORD_KEYS) : {}),
    ...next,
  } as StoredAgentRecord;
  merged.config = preserveOpaqueObjectFields(
    previous?.config,
    next.config,
    STORED_CONFIG_KEYS,
  ) as StoredAgentRecord["config"];
  merged.persistence = preserveOpaqueObjectFields(
    previous?.persistence,
    next.persistence,
    PERSISTENCE_HANDLE_KEYS,
  ) as StoredAgentRecord["persistence"];
  merged.runtimeInfo = preserveOpaqueObjectFields(
    previous?.runtimeInfo,
    next.runtimeInfo,
    RUNTIME_INFO_KEYS,
  ) as StoredAgentRecord["runtimeInfo"];
  return merged;
}

export function hasArchiveStopPending(record: StoredAgentRecord | null | undefined): boolean {
  return Boolean(
    record?.persistence?.metadata &&
    Object.prototype.hasOwnProperty.call(
      record.persistence.metadata,
      ARCHIVE_STOP_PENDING_METADATA_KEY,
    ),
  );
}

function withoutArchiveStopPending(record: StoredAgentRecord): StoredAgentRecord {
  if (!record.persistence?.metadata) return record;
  const metadata = { ...record.persistence.metadata };
  delete metadata[ARCHIVE_STOP_PENDING_METADATA_KEY];
  return { ...record, persistence: { ...record.persistence, metadata } };
}

function preserveArchiveStopPending(
  existing: StoredAgentRecord | null,
  next: StoredAgentRecord,
  options: AgentStorageUpsertOptions | undefined,
): StoredAgentRecord {
  if (options?.clearArchiveStopPending) {
    return withoutArchiveStopPending(next);
  }
  if (existing && hasArchiveStopPending(existing)) {
    // The receipt is exact ownership evidence for the whole persistence
    // handle, not metadata that may be carried onto a newer provider session.
    // In particular, merging its marker into `next.persistence` would bind
    // receipt A to outer handle B after a stale write. Retain the complete raw
    // guarded handle (including unknown/newer fields and malformed-present
    // data) until an explicitly authorized terminal clear replaces it.
    const previousPersistence = existing.persistence!;
    return {
      ...next,
      persistence: previousPersistence,
    };
  }
  return options?.createArchiveStopPending ? next : withoutArchiveStopPending(next);
}

const STORED_AGENT_SCHEMA = RAW_STORED_AGENT_SCHEMA.transform(
  (record): StoredAgentRecord => foldLegacyRecordFields(record as unknown as RawStoredAgentRecord),
);

export function parseStoredAgentRecord(value: unknown): StoredAgentRecord {
  return STORED_AGENT_SCHEMA.parse(value);
}

export function hasArchiveStopIntent(record: StoredAgentRecord | null | undefined): boolean {
  return Boolean(
    record && Object.prototype.hasOwnProperty.call(record, ARCHIVE_STOP_INTENT_RECORD_KEY),
  );
}

export function readArchiveStopIntent(
  record: StoredAgentRecord | null | undefined,
): ArchiveStopIntent | null {
  const candidate = record?.[ARCHIVE_STOP_INTENT_RECORD_KEY];
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
  const value = candidate as Record<string, unknown>;
  if (
    value.version !== 1 ||
    (value.operation !== "archive" && value.operation !== "terminate") ||
    typeof value.requestedAt !== "string"
  ) {
    return null;
  }
  return value as unknown as ArchiveStopIntent;
}

export function withArchiveStopIntent(
  record: StoredAgentRecord,
  intent: ArchiveStopIntent,
): StoredAgentRecord {
  return { ...record, [ARCHIVE_STOP_INTENT_RECORD_KEY]: intent };
}

export function withoutArchiveStopIntent(record: StoredAgentRecord): StoredAgentRecord {
  const next = { ...record };
  delete next[ARCHIVE_STOP_INTENT_RECORD_KEY];
  return next;
}

export { agentStorageSchema, isMidTurn, providerSessionHandles };
export type {
  AgentHead,
  AgentListRow,
  AgentOrderKey,
  AgentOrderPosition,
  AgentOrderQuery,
} from "./agent-storage-table.js";

/** Appends a prior persistence handle to `previousSessions`, deduplicating by provider + id. */
export function appendUniquePreviousSession(
  previousSessions: readonly StoredPersistenceHandle[] | undefined,
  handle: StoredPersistenceHandle | null | undefined,
): StoredPersistenceHandle[] | undefined {
  const existing = previousSessions ? [...previousSessions] : [];
  if (!handle) return existing.length > 0 ? existing : undefined;
  const alreadyPresent = existing.some(
    (entry) =>
      entry.provider === handle.provider &&
      entry.sessionId === handle.sessionId &&
      entry.nativeHandle === handle.nativeHandle,
  );
  if (!alreadyPresent) existing.push(handle);
  return existing;
}

function resolveSnapshotFields(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null | undefined,
  overrides: {
    hasTitleOverride: boolean;
    hasInternalOverride: boolean;
    options?: { title?: string | null; internal?: boolean };
  },
) {
  const title = overrides.hasTitleOverride
    ? (overrides.options?.title ?? null)
    : (existing?.title ?? null);
  const internal = overrides.hasInternalOverride
    ? overrides.options?.internal
    : (agent.internal ?? existing?.internal);
  return { title, createdAt: existing?.createdAt, internal };
}

/** Drops persisted session truth (`lastCapabilities`, `lastAvailableModes`, `lastCommands`). */
export function clearPersistedSessionTruth(record: StoredAgentRecord): StoredAgentRecord {
  const {
    lastCapabilities: _lastCapabilities,
    lastAvailableModes: _lastAvailableModes,
    lastCommands: _lastCommands,
    ...rest
  } = record;
  return rest;
}

function preserveSameProviderSessionTruth(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null | undefined,
): void {
  if (!existing || existing.provider !== record.provider) return;
  if (record.lastCapabilities === undefined && existing.lastCapabilities !== undefined) {
    record.lastCapabilities = existing.lastCapabilities;
  }
  if (record.lastAvailableModes === undefined && existing.lastAvailableModes !== undefined) {
    record.lastAvailableModes = existing.lastAvailableModes;
  }
  if (record.lastCommands === undefined && existing.lastCommands !== undefined) {
    record.lastCommands = existing.lastCommands;
  }
}

function preserveStoredLifecycleFields(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null | undefined,
): void {
  if (!existing) return;
  if (hasArchiveStopIntent(existing)) {
    record[ARCHIVE_STOP_INTENT_RECORD_KEY] = existing[ARCHIVE_STOP_INTENT_RECORD_KEY];
  }
  if (existing.archivedAt !== undefined) record.archivedAt = existing.archivedAt;
  if (existing.archivedQueueIds?.length) record.archivedQueueIds = [...existing.archivedQueueIds];
  if (existing.background) record.background = true;
  if (!record.lastSettledTurnId && existing.lastSettledTurnId)
    record.lastSettledTurnId = existing.lastSettledTurnId;
}

function mergeStoredAgentSnapshot(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null | undefined,
  overrides: {
    hasTitleOverride: boolean;
    hasInternalOverride: boolean;
    hasPreviousSessionsOverride: boolean;
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: StoredPersistenceHandle[];
      createArchiveStopPending?: boolean;
    };
  },
): StoredAgentRecord {
  let record = toStoredAgentRecord(agent, resolveSnapshotFields(agent, existing, overrides));
  // Preserve the fork's fail-closed archive guards and any opaque fields written
  // by a newer daemon before applying the upstream provider-switch snapshot.
  record = preserveOpaqueRecordFields(existing ?? null, record);
  record = preserveArchiveStopPending(existing ?? null, record, overrides.options);
  preserveStoredLifecycleFields(record, existing);
  preserveSameProviderSessionTruth(record, existing);
  const previousSessions = overrides.hasPreviousSessionsOverride
    ? overrides.options?.previousSessions
    : existing?.previousSessions;
  if (previousSessions && previousSessions.length > 0) {
    record.previousSessions = previousSessions;
  }
  record.resumeOnStartup =
    hasArchiveStopIntent(existing) || hasArchiveStopPending(existing)
      ? Boolean(existing?.resumeOnStartup)
      : stillOwesResume(existing, agent.lifecycle);
  return record;
}

/** A turn that ends owes no resume. Opening a stored agent also reaches idle, without a turn. */
function stillOwesResume(
  existing: StoredAgentRecord | null | undefined,
  lifecycle: ManagedAgent["lifecycle"],
): boolean {
  const turnEnded =
    existing?.lastStatus === "running" && (lifecycle === "idle" || lifecycle === "error");
  return Boolean(existing?.resumeOnStartup) && !turnEnded;
}

export interface AgentRecordChange {
  /** Null when the record is new. */
  previous: StoredAgentRecord | null;
  /** Null when the record was removed. */
  next: StoredAgentRecord | null;
}

export type AgentRecordChangeListener = (change: AgentRecordChange) => void;

export interface AgentStorageOptions {
  /** Opened with `agentStorageSchema`. The caller closes it. */
  database: DaemonDatabase;
}

/**
 * Agent records in SQLite. Only unarchived records are held in memory; archived ones are read when
 * asked for, so memory and boot time do not grow with the history.
 */
export class AgentStorage {
  private readonly recordChangeListeners = new Set<AgentRecordChangeListener>();
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly deleting = new Set<string>();
  /** Unarchived records. */
  private readonly active = new Map<string, StoredAgentRecord>();
  private readonly activeIdsByWorkspace = new Map<string, Set<string>>();
  private readonly database: DaemonDatabase;
  private table: AgentStorageTable | null = null;
  private loadPromise: Promise<AgentStorageTable> | null = null;
  private readonly logger: Logger;

  /** `baseDir` holds the JSON records that are imported on the first start with SQLite. */
  constructor(
    private readonly baseDir: string,
    logger: Logger,
    options: AgentStorageOptions,
  ) {
    this.logger = logger.child({ module: "agent", component: "agent-storage" });
    this.database = options.database;
  }

  async initialize(): Promise<void> {
    await this.load();
  }

  /**
   * Called after a record is stored or removed, once the cache holds the change. Runs on every
   * write, including each snapshot of a streaming agent, so a listener must stay cheap. A
   * listener that throws is logged and does not fail the write.
   */
  onRecordChange(listener: AgentRecordChangeListener): () => void {
    this.recordChangeListeners.add(listener);
    return () => {
      this.recordChangeListeners.delete(listener);
    };
  }

  private emitRecordChange(change: AgentRecordChange): void {
    for (const listener of Array.from(this.recordChangeListeners)) {
      try {
        listener(change);
      } catch (error) {
        const agentId = change.next?.id ?? change.previous?.id;
        this.logger.error({ err: error, agentId }, "Agent record change listener failed");
      }
    }
  }

  /** Reads every archived record. Prefer a narrower query. */
  async listAll(): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(table.readAll());
  }

  async listActive(options?: { includeArchived?: boolean }): Promise<StoredAgentRecord[]> {
    if (options?.includeArchived) return this.listAll();
    await this.load();
    return Array.from(this.active.values());
  }

  /** A batch of agents in order, without reading their records. `get` reads one. */
  async listOrdered(query: AgentOrderQuery): Promise<AgentOrderBatch> {
    const table = await this.load();
    return table.readOrdered(query);
  }

  /** Archived records that still say a turn was under way, for startup to close. */
  async listArchivedMidTurn(): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(table.readArchivedMidTurn());
  }

  async countAll(): Promise<number> {
    const table = await this.load();
    return table.count();
  }

  async listByWorkspaces(
    workspaceIds: Iterable<string>,
    options?: { includeArchived?: boolean },
  ): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    const selected = Array.from(new Set(workspaceIds));
    if (options?.includeArchived) return this.preferCached(table.readByWorkspaces(selected));
    return selected.flatMap((workspaceId) =>
      Array.from(this.activeIdsByWorkspace.get(workspaceId) ?? [], (id) => this.active.get(id)!),
    );
  }

  /** The agents of `workspaceIds`, archived too, without reading their records. */
  async listHeadsByWorkspaces(workspaceIds: Iterable<string>): Promise<AgentHead[]> {
    const table = await this.load();
    return table.readHeadsByWorkspaces(Array.from(new Set(workspaceIds)));
  }

  async listByWorkspace(workspaceId: string): Promise<StoredAgentRecord[]> {
    return this.listByWorkspaces([workspaceId], { includeArchived: true });
  }

  /** Includes archived records, to give them a workspace. */
  async listWithoutWorkspaceId(): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(table.readWithoutWorkspaceId());
  }

  async lastUserMessageAtByWorkspace(
    workspaceIds?: Iterable<string>,
    options?: { excludeAgentIds?: Iterable<string> },
  ): Promise<ReadonlyMap<string, string>> {
    const table = await this.load();
    return table.readLastUserMessageTimes({
      workspaceIds: workspaceIds && Array.from(workspaceIds),
      excludeAgentIds: Array.from(options?.excludeAgentIds ?? []),
    });
  }

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    const table = await this.load();
    return this.read(table, agentId);
  }

  /** A synchronous read, or undefined when the database is not loaded or has closed. */
  peekSync(agentId: string): StoredAgentRecord | null | undefined {
    if (!this.table) return undefined;
    try {
      return this.read(this.table, agentId);
    } catch (error) {
      if (error instanceof DatabaseClosedError) return undefined;
      throw error;
    }
  }

  async listByProviderSession(
    provider: string | readonly string[],
    providerHandleId: string,
    options?: { includePreviousSessions?: boolean },
  ): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(
      table.readByProviderSession({
        providers: typeof provider === "string" ? [provider] : provider,
        sessionId: providerHandleId,
        includePreviousSessions: options?.includePreviousSessions === true,
      }),
    );
  }

  /**
   * The provider sessions stored agents keep out of the import picker, and which of `agentIds` it
   * offers again.
   */
  async readImportHoldings(agentIds: readonly string[]): Promise<ImportHoldings> {
    const table = await this.load();
    return table.readImportHoldings(agentIds);
  }

  /** Ids of agents that are not internal and start with `prefix`. */
  async listIdsByPrefix(prefix: string, options?: { ignoreCase?: boolean }): Promise<string[]> {
    const table = await this.load();
    return table.readIdsByPrefix(prefix, { ignoreCase: options?.ignoreCase === true });
  }

  /** Ids of agents that are not internal and titled exactly `title`. */
  async listIdsByTitle(title: string): Promise<string[]> {
    const table = await this.load();
    return table.readIdsByTitle(title);
  }

  async findByDaemonExecution(owner: DaemonAgentOwner): Promise<StoredAgentRecord | null> {
    const table = await this.load();
    const record = table.readByDaemonExecution(owner);
    return record && (this.active.get(record.id) ?? record);
  }

  /** Includes archived children, using the persistent parent index. */
  async hasChildren(parentAgentId: string): Promise<boolean> {
    return (await this.load()).hasChildren(parentAgentId);
  }

  async upsert(record: StoredAgentRecord, options?: AgentStorageUpsertOptions): Promise<void> {
    await this.load();
    await this.queueRecordMutation(record.id, (existing) => {
      const preservedRecord = preserveOpaqueRecordFields(existing, record);
      const preserveArchivedAt = Boolean(
        existing?.archivedAt && !preservedRecord.archivedAt && !options?.allowUnarchive,
      );
      let next = preserveArchivedAt
        ? { ...preservedRecord, archivedAt: existing!.archivedAt }
        : preservedRecord;
      // Provider switching appends previous handles. Ordinary snapshots do not
      // carry them, so a normal write must never erase the switch history.
      if (next.previousSessions === undefined && existing?.previousSessions !== undefined) {
        next = { ...next, previousSessions: existing.previousSessions };
      }
      // Archived queue cancellation IDs are only cleared via setArchivedQueueIds.
      // A concurrent upsert from an older read must not erase pending IDs.
      if (existing?.archivedQueueIds?.length) {
        next = {
          ...next,
          archivedQueueIds: Array.from(
            new Set([...existing.archivedQueueIds, ...(next.archivedQueueIds ?? [])]),
          ),
        };
      }
      if (options?.clearArchiveStopIntent) {
        next = withoutArchiveStopIntent(next);
      } else if (existing && hasArchiveStopIntent(existing)) {
        return {
          ...preserveArchiveStopPending(existing, next, options),
          [ARCHIVE_STOP_INTENT_RECORD_KEY]: existing[ARCHIVE_STOP_INTENT_RECORD_KEY],
        };
      } else if (hasArchiveStopIntent(next) && !options?.createArchiveStopIntent) {
        // A terminal write can finish while another caller still holds a
        // pre-terminal guarded record. Ordinary writes never get authority to
        // introduce this private guard, regardless of their timestamp.
        next = withoutArchiveStopIntent(next);
      }
      return preserveArchiveStopPending(existing, next, options);
    });
  }

  /**
   * Consume one startup-resume intent only if the serialized current record is
   * still unguarded. A scheduler may have selected a record before archive or
   * terminate persisted its ownership marker; a stale read/ordinary upsert
   * would preserve that marker yet incorrectly burn the retry intent.
   *
   * Returning the post-consumption record authorizes dispatch. `null` means
   * missing, already consumed, deleting, or guarded (including malformed but
   * present markers), and therefore must never start a provider session.
   */
  async consumeResumeOnStartupIfUnguarded(
    agentId: string,
    options?: { isValid?: () => boolean },
  ): Promise<StoredAgentRecord | null> {
    await this.load();
    let consumed: StoredAgentRecord | null = null;
    await this.queueRecordMutation(agentId, (existing) => {
      if (
        options?.isValid?.() === false ||
        !existing?.resumeOnStartup ||
        hasArchiveStopIntent(existing) ||
        hasArchiveStopPending(existing)
      ) {
        return null;
      }
      consumed = { ...existing, resumeOnStartup: false };
      return consumed;
    });
    return consumed;
  }

  private queueRecordMutation(
    agentId: string,
    mutate: (existing: StoredAgentRecord | null) => StoredAgentRecord | null,
  ): Promise<void> {
    const previous = this.waitForPendingWrite(agentId);
    const next = previous.then(async () => {
      if (this.deleting.has(agentId)) {
        return undefined;
      }

      const table = await this.load();
      const existing = this.read(table, agentId);
      const record = mutate(existing);
      if (record) this.writeRecord(table, record, existing);
      return undefined;
    });

    const tracked = next.finally(() => {
      if (this.pendingWrites.get(agentId) === tracked) {
        this.pendingWrites.delete(agentId);
      }
    });

    this.pendingWrites.set(agentId, tracked);
    return tracked;
  }

  private writeRecord(
    table: AgentStorageTable,
    record: StoredAgentRecord,
    previous: StoredAgentRecord | null,
  ): void {
    // Reject invalid writes before they can make a later lookup appear deleted.
    const next = parseStoredAgentRecord(JSON.parse(encodeAgentRecord(record)));
    if (!table.writeIfChanged(next)) return;
    this.cacheRecord(next);
    this.emitRecordChange({ previous, next });
  }

  beginDelete(agentId: string): void {
    this.deleting.add(agentId);
  }

  /** Ends a delete that did not happen; the agent's record takes writes again. */
  abandonDelete(agentId: string): void {
    this.deleting.delete(agentId);
  }

  async remove(agentId: string): Promise<void> {
    const table = await this.load();
    this.beginDelete(agentId);
    await this.waitForPendingWrite(agentId);
    const removed = this.read(table, agentId);
    table.delete(agentId);
    this.evictRecord(agentId);
    if (removed) this.emitRecordChange({ previous: removed, next: null });
  }

  async applySnapshot(
    agent: ManagedAgent,
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: StoredPersistenceHandle[];
      createArchiveStopPending?: boolean;
    },
  ): Promise<void> {
    await this.load();
    const hasTitleOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "title");
    const hasInternalOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "internal");
    const hasPreviousSessionsOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "previousSessions");
    await this.queueRecordMutation(agent.id, (existing) =>
      mergeStoredAgentSnapshot(agent, existing, {
        hasTitleOverride,
        hasInternalOverride,
        hasPreviousSessionsOverride,
        options,
      }),
    );
  }

  async setArchivedQueueIds(
    agentId: string,
    ids: readonly string[] | undefined,
    options?: { mode?: "replace" | "merge" | "remove" },
  ): Promise<void> {
    await this.load();
    const mode = options?.mode ?? "replace";
    await this.queueRecordMutation(agentId, (existing) => {
      if (!existing) return null;
      const prev = existing.archivedQueueIds ?? [];
      let next: string[];
      if (mode === "merge") {
        next = Array.from(new Set([...prev, ...(ids ?? [])]));
      } else if (mode === "remove") {
        const toRemove = new Set(ids ?? []);
        next = prev.filter((id) => !toRemove.has(id));
      } else {
        next = Array.from(new Set(ids ?? []));
      }
      if (prev.length === next.length && prev.every((id, index) => id === next[index])) {
        return null;
      }
      if (!next.length) {
        const { archivedQueueIds: _removed, ...rest } = existing;
        return rest;
      }
      return { ...existing, archivedQueueIds: next };
    });
  }

  async clearResumeOnStartup(agentId: string): Promise<void> {
    await this.load();
    await this.queueRecordMutation(agentId, (existing) =>
      existing?.resumeOnStartup &&
      !hasArchiveStopIntent(existing) &&
      !hasArchiveStopPending(existing)
        ? { ...existing, resumeOnStartup: false }
        : null,
    );
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    await this.load();
    await this.queueRecordMutation(agentId, (existing) => {
      if (!existing) throw new Error(`Agent ${agentId} not found`);
      return { ...existing, title };
    });
  }

  async flush(): Promise<void> {
    await this.load().catch(() => undefined);
    const writes = Array.from(this.pendingWrites.values());
    await Promise.allSettled(writes);
  }

  private load(): Promise<AgentStorageTable> {
    if (this.table) return Promise.resolve(this.table);
    // A failed load is retried by the next caller.
    this.loadPromise ??= this.doLoad().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async doLoad(): Promise<AgentStorageTable> {
    const table = new AgentStorageTable(this.database, (json, agentId) =>
      this.decodeRecord(json, agentId),
    );
    let imported = table.readLegacyImport();
    const present = await exists(this.baseDir);
    if (!imported && !present && (await findBackups(this.baseDir)).latest !== null) {
      throw new Error(
        "Agent backup exists without its database import marker; restore the matching whole-state backup",
      );
    }
    if (imported?.skippedCount) {
      throw new Error(
        "Agent migration omitted identities; restore complete evidence before starting delivery",
      );
    }
    if (imported?.legacyDir === "retired" && present) {
      throw new Error(
        "Legacy agents reappeared after migration; restore coherent whole-state evidence",
      );
    }
    if (!imported || (imported.legacyDir === "pending" && present)) {
      imported = await importLegacyAgentRecords({
        directory: this.baseDir,
        table,
        parse: parseStoredAgentRecord,
        logger: this.logger,
      });
    }
    if (imported.legacyDir === "pending") {
      // Do not serve producers while an old binary could still mutate the legacy directory.
      await moveToBackup(this.baseDir);
      table.markLegacyImport({ ...imported, legacyDir: "retired" });
    }
    for (const record of table.readActive()) this.cacheRecord(record);
    this.table = table;
    return table;
  }

  private decodeRecord(json: string, agentId: string): StoredAgentRecord | null {
    try {
      return parseStoredAgentRecord(JSON.parse(json));
    } catch (error) {
      throw new Error(`Cannot decode stored agent ${agentId}; delivery remains blocked`, {
        cause: error,
      });
    }
  }

  private read(table: AgentStorageTable, agentId: string): StoredAgentRecord | null {
    return this.active.get(agentId) ?? table.get(agentId);
  }

  private preferCached(records: StoredAgentRecord[]): StoredAgentRecord[] {
    return records.map((record) => this.active.get(record.id) ?? record);
  }

  private cacheRecord(record: StoredAgentRecord): void {
    this.evictRecord(record.id);
    if (record.archivedAt) return;
    this.active.set(record.id, record);
    if (!record.workspaceId) return;
    const ids = this.activeIdsByWorkspace.get(record.workspaceId) ?? new Set<string>();
    ids.add(record.id);
    this.activeIdsByWorkspace.set(record.workspaceId, ids);
  }

  private evictRecord(agentId: string): void {
    const workspaceId = this.active.get(agentId)?.workspaceId;
    this.active.delete(agentId);
    if (!workspaceId) return;
    const ids = this.activeIdsByWorkspace.get(workspaceId);
    ids?.delete(agentId);
    if (ids?.size === 0) this.activeIdsByWorkspace.delete(workspaceId);
  }

  /**
   * The caught tail of the agent's write queue: resolves once every write
   * queued so far has settled, absorbing any rejection so waiting never
   * fails just because an earlier write did. Callers that must observe their
   * own write's outcome await the promise queueRecordMutation returns.
   */
  private waitForPendingWrite(agentId: string): Promise<void> {
    return (this.pendingWrites.get(agentId) ?? Promise.resolve()).catch(() => undefined);
  }
}
