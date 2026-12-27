import { z } from "zod";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ComposerAttachment } from "@/attachments/types";
import type { StagedProviderSwitch } from "@/composer/provider-switch";
import { AttachmentMetadataSchema, UserComposerAttachmentSchema } from "@/stores/draft-store/state";
import { ReviewAttachmentSchema, TextAttachmentSchema } from "@getpaseo/protocol/messages";
import { isWeb } from "@/constants/platform";

export const LEGACY_SUBMISSION_RECOVERY_SCHEMA_VERSION = 1;
export const SUBMISSION_RECOVERY_V2_SCHEMA_VERSION = 2;
export const SUBMISSION_RECOVERY_SCHEMA_VERSION = 3;
const DATABASE_NAME = "paseo-composer-submission-recovery";
const DATABASE_VERSION = 4;
const STORE_NAME = "submissions";
const RETAINED_STORE_NAME = "retained";
const QUARANTINE_STORE_NAME = "quarantine";
const SERVER_AGENT_INDEX = "by_server_agent";
const SERVER_AGENT_STATE_INDEX = "by_server_agent_state";
const DRAFT_OCCURRENCE_INDEX = "by_draft_occurrence";
const STATE_INDEX = "by_state";
const QUARANTINE_OWNER_INDEX = "by_owner_scope";
const NATIVE_STORAGE_KEY = "@paseo:composer-submission-recovery:v1";
const RETAINED_PAGE_SIZE = 200;

export class SubmissionRecoveryDatabaseBlockedError extends Error {
  constructor() {
    super("Submission recovery database upgrade is blocked by another open connection.");
    this.name = "SubmissionRecoveryDatabaseBlockedError";
  }
}

export type SubmissionRecoveryState =
  | "queued"
  | "dispatching"
  | "needs_review"
  | "settled"
  | "retired";
export type SubmissionRecoveryKind = "agent_message" | "workspace_create";
export type SubmissionRecoveryRetirementReason =
  | "discard-queued"
  | "discard-inspected"
  | "pre-write";
export type SubmissionRecoveryInspectionState =
  | "queued"
  | "needs_review"
  | "dispatching_unknown"
  | "accepted";

export interface SubmissionRecoveryLease {
  ownerId: string;
  fence: string;
  expiresAt: number;
}

export interface SubmissionRecoveryRecord {
  schemaVersion:
    | typeof LEGACY_SUBMISSION_RECOVERY_SCHEMA_VERSION
    | typeof SUBMISSION_RECOVERY_V2_SCHEMA_VERSION
    | typeof SUBMISSION_RECOVERY_SCHEMA_VERSION;
  id: string;
  clientMessageId: string;
  /**
   * Present on v2 reservations. It identifies a persisted draft occurrence,
   * not merely equal text, and lets IndexedDB arbitrate one cross-tab send.
   */
  draftOccurrenceKey?: string;
  /**
   * Monotonically advances on every durable state transition. An inspector
   * must present the revision it actually observed before it may discard an
   * uncertain checkpoint, so a late ACK cannot be erased by a stale tab.
   */
  revision: number;
  state: SubmissionRecoveryState;
  submission: {
    kind: SubmissionRecoveryKind;
    serverId: string;
    agentId: string | null;
    workspaceId: string | null;
    draftId: string | null;
    cwd: string;
    text: string;
    attachments: ComposerAttachment[];
    /**
     * The exact provider choice this message was staged with. v3 records carry
     * it immutably so an uncertain host-queue attempt can be restored or
     * inspected without consulting the mutable in-memory staging store.
     */
    providerSwitch?: StagedProviderSwitch;
  };
  originalDraft: {
    ownerKey: string;
    text: string;
    attachments: ComposerAttachment[];
    selection: { start: number; end: number };
  };
  lease: SubmissionRecoveryLease | null;
  /**
   * The immutable fence for the most recent dispatch attempt. It survives a
   * stale transition to needs_review so that a late authoritative ACK from
   * that attempt can still settle the record without making it retryable.
   */
  dispatchLease?: SubmissionRecoveryLease | null;
  errorMessage?: string;
  /** The exact authoritative acceptance level observed by a receipt. */
  acceptanceLevel?: "queue-admitted" | "delivery-completed";
  /** A presentation-only dismissal; delivery evidence remains retained. */
  dismissedAt?: number;
  /** A retired record is a compact tombstone, never a retryable checkpoint. */
  retiredAt?: number;
  retirementReason?: SubmissionRecoveryRetirementReason;
  createdAt: number;
  updatedAt: number;
  acceptedAt?: number;
}

export interface SubmissionRecoveryOwnerScope {
  serverId: string;
  agentId: string;
  workspaceId: string | null;
  cwd: string;
}

export interface SubmissionRecoveryUnreadableRecord {
  id: string;
  schemaVersion: number | null;
  reason: "malformed" | "future";
}

export interface SubmissionRecoveryInspection {
  records: SubmissionRecoveryRecord[];
  unreadable: SubmissionRecoveryUnreadableRecord[];
}

export interface SubmissionRecoveryInspectionOptions {
  /** Exact records the composer still owns (for example a settled bound checkpoint). */
  includeIds?: readonly string[];
  /** Exact occurrence whose related attempts should stay inspectable. */
  includeDraftOccurrenceKey?: string;
}

interface QuarantinedRecoveryRecord extends SubmissionRecoveryUnreadableRecord {
  ownerScope?: string;
}

export interface SubmissionRecoveryRetainedPage {
  records: SubmissionRecoveryRecord[];
  nextAfterId: string | null;
}

export type SubmissionRecoveryReceiptSettlement =
  | { status: "settled"; record: SubmissionRecoveryRecord }
  | { status: "missing" }
  | { status: "mismatch"; record: SubmissionRecoveryRecord }
  | { status: "not-dispatched"; record: SubmissionRecoveryRecord };

export type SubmissionRecoveryRetireResult =
  | { status: "retired"; record: SubmissionRecoveryRecord }
  | { status: "missing" }
  | { status: "changed"; record: SubmissionRecoveryRecord };

export type SubmissionRecoveryRetainUnsentResult =
  | { status: "retained"; record: SubmissionRecoveryRecord }
  | { status: "missing" }
  | { status: "changed"; record: SubmissionRecoveryRecord };

interface RetainUnsentSubmissionInput {
  id: string;
  expectedRevision: number;
  expectedClientMessageId: string;
  /** Null only for a review-only queue Edit whose withdrawal was confirmed. */
  lease: SubmissionRecoveryLease | null;
  errorMessage: string;
  now: number;
}

export type SubmissionRecoveryDismissResult =
  | { status: "dismissed"; record: SubmissionRecoveryRecord }
  | { status: "missing" }
  | { status: "changed"; record: SubmissionRecoveryRecord };

const BoundingRectSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
const BrowserElementAttachmentSchema = z.strictObject({
  url: z.string(),
  selector: z.string(),
  tag: z.string(),
  text: z.string(),
  outerHTML: z.string(),
  computedStyles: z.record(z.string(), z.string()),
  boundingRect: BoundingRectSchema,
  reactSource: z
    .strictObject({
      fileName: z.string().nullable(),
      lineNumber: z.number().nullable(),
      columnNumber: z.number().nullable(),
      componentName: z.string().nullable(),
    })
    .nullable(),
  parentChain: z.array(z.string()),
  children: z.array(z.string()),
  comment: z.string().optional(),
  screenshot: AttachmentMetadataSchema.optional(),
  formatted: z.string(),
});
const PullRequestContextFields = {
  id: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  text: z.string(),
  url: z.string().nullable().optional(),
};
const WorkspaceComposerAttachmentSchema = z.union([
  z.strictObject({
    kind: z.literal("browser_element"),
    attachment: BrowserElementAttachmentSchema,
  }),
  z.strictObject({ kind: z.literal("forge.change_request_comment"), ...PullRequestContextFields }),
  z.strictObject({ kind: z.literal("forge.change_request_review"), ...PullRequestContextFields }),
  z.strictObject({ kind: z.literal("forge.change_request_check"), ...PullRequestContextFields }),
  z.strictObject({ kind: z.literal("github.pull_request_comment"), ...PullRequestContextFields }),
  z.strictObject({ kind: z.literal("github.pull_request_review"), ...PullRequestContextFields }),
  z.strictObject({ kind: z.literal("github.pull_request_check"), ...PullRequestContextFields }),
  z.strictObject({
    kind: z.literal("chat_history"),
    id: z.string(),
    // Chat history is intentionally constrained to protocol text context.
    // A broader AgentAttachment union would accept a forge/review/file record
    // that cannot satisfy the Composer chat-history contract on recovery.
    attachment: TextAttachmentSchema,
    source: z.strictObject({
      serverId: z.string(),
      agentId: z.string(),
      boundaryMessageId: z.string().nullable().optional(),
      boundaryCursor: z
        .strictObject({ epoch: z.string(), seq: z.number().int().nonnegative() })
        .nullable()
        .optional(),
      itemCount: z.number().int().nonnegative().optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("review"),
    attachment: ReviewAttachmentSchema,
    reviewDraftKey: z.string(),
    commentCount: z.number().int().nonnegative(),
  }),
]);
const ComposerAttachmentSchema = z.union([
  UserComposerAttachmentSchema,
  WorkspaceComposerAttachmentSchema,
]);
const LeaseSchema = z.strictObject({
  ownerId: z.string(),
  fence: z.string(),
  expiresAt: z.number().finite(),
});
const StagedProviderSwitchSchema = z.strictObject({
  provider: z.string(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  modeId: z.string().nullable(),
  providerOptions: z.record(z.string(), z.unknown()),
});

const SubmissionRecoveryRecordFields = {
  id: z.string(),
  clientMessageId: z.string(),
  // Records written before the discard fence existed are still readable. The
  // first later durable transition writes their explicit initial revision.
  revision: z.number().int().positive().optional().default(1),
  state: z.enum(["queued", "dispatching", "needs_review", "settled", "retired"]),
  submission: z.strictObject({
    kind: z.enum(["agent_message", "workspace_create"]),
    serverId: z.string(),
    agentId: z.string().nullable(),
    workspaceId: z.string().nullable(),
    draftId: z.string().nullable(),
    cwd: z.string(),
    text: z.string(),
    attachments: z.array(ComposerAttachmentSchema),
  }),
  originalDraft: z.strictObject({
    ownerKey: z.string(),
    text: z.string(),
    attachments: z.array(ComposerAttachmentSchema),
    selection: z.strictObject({
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
    }),
  }),
  lease: LeaseSchema.nullable(),
  dispatchLease: LeaseSchema.nullable().optional(),
  errorMessage: z.string().optional(),
  acceptanceLevel: z.enum(["queue-admitted", "delivery-completed"]).optional(),
  dismissedAt: z.number().finite().optional(),
  retiredAt: z.number().finite().optional(),
  retirementReason: z.enum(["discard-queued", "discard-inspected", "pre-write"]).optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  acceptedAt: z.number().finite().optional(),
};

const LegacySubmissionRecoveryRecordSchema = z.strictObject({
  schemaVersion: z.literal(LEGACY_SUBMISSION_RECOVERY_SCHEMA_VERSION),
  ...SubmissionRecoveryRecordFields,
});
const V2SubmissionRecoveryRecordSchema = z.strictObject({
  schemaVersion: z.literal(SUBMISSION_RECOVERY_V2_SCHEMA_VERSION),
  draftOccurrenceKey: z.string(),
  ...SubmissionRecoveryRecordFields,
});
const CurrentSubmissionRecoveryRecordSchema = z.strictObject({
  schemaVersion: z.literal(SUBMISSION_RECOVERY_SCHEMA_VERSION),
  draftOccurrenceKey: z.string(),
  ...SubmissionRecoveryRecordFields,
  submission: z.strictObject({
    ...SubmissionRecoveryRecordFields.submission.shape,
    providerSwitch: StagedProviderSwitchSchema.optional(),
  }),
});
export const SubmissionRecoveryRecordSchema = z.union([
  LegacySubmissionRecoveryRecordSchema,
  V2SubmissionRecoveryRecordSchema,
  CurrentSubmissionRecoveryRecordSchema,
]);

export interface SubmissionRecoveryStore {
  putIfAbsent(record: SubmissionRecoveryRecord): Promise<SubmissionRecoveryRecord>;
  get(id: string): Promise<SubmissionRecoveryRecord | null>;
  list(): Promise<SubmissionRecoveryRecord[]>;
  /**
   * Reads only the records that belong to one composer owner. Malformed or
   * future records stay in storage and are reported separately so one bad
   * record cannot hide the rest of the owner's history.
   */
  inspectOwner(
    scope: SubmissionRecoveryOwnerScope,
    options?: SubmissionRecoveryInspectionOptions,
  ): Promise<SubmissionRecoveryInspection>;
  /** Paged reads of non-settled records, used by attachment reference collection. */
  listRetainedPage(input?: {
    afterId?: string;
    limit?: number;
  }): Promise<SubmissionRecoveryRetainedPage>;
  listUnreadable(): Promise<SubmissionRecoveryUnreadableRecord[]>;
  /**
   * Remove only an immutable record that is still known-unsent. This is used
   * when the in-memory queue is explicitly edited or discarded; it must never
   * erase a dispatching, uncertain, or accepted delivery provenance record.
   */
  discardQueued(input: {
    id: string;
    clientMessageId: string;
    submission: { text: string; attachments: ComposerAttachment[] };
  }): Promise<SubmissionRecoveryDiscardQueuedResult>;
  /**
   * Atomically retire only the exact inspected, user-discardable checkpoint.
   * This is deliberately separate from discardQueued(): an inspection can
   * show uncertain dispatch provenance, but must never erase an active or
   * newly-settled record observed by another tab.
   */
  discardInspected(input: {
    id: string;
    expectedRevision: number;
    expectedClientMessageId: string;
    now: number;
  }): Promise<SubmissionRecoveryDiscardInspectedResult>;
  /**
   * Retire a claimed attempt only when its owner proved that no wire frame was
   * written. The exact revision, client identity and lease are checked, and the
   * dispatch fence is retained on the tombstone. A null lease only permits an
   * exact unleased review-only queue Edit, never uncertain dispatched state.
   */
  retireBeforeWrite(input: {
    id: string;
    expectedRevision: number;
    expectedClientMessageId: string;
    lease: SubmissionRecoveryLease | null;
    now: number;
  }): Promise<SubmissionRecoveryRetireResult>;
  /** Retain proven-unsent bytes for explicit recovery without revoking another attempt/acceptance. */
  retainUnsent(input: RetainUnsentSubmissionInput): Promise<SubmissionRecoveryRetainUnsentResult>;
  /** Hides the reminder without changing delivery state or draft ownership. */
  dismiss(input: {
    id: string;
    expectedRevision: number;
    expectedClientMessageId: string;
    now: number;
  }): Promise<SubmissionRecoveryDismissResult>;
  claimForDispatch(input: {
    id: string;
    ownerId: string;
    now: number;
    leaseMs: number;
  }): Promise<SubmissionRecoveryClaim>;
  markNeedsReview(input: {
    id: string;
    lease: SubmissionRecoveryLease | null;
    errorMessage: string;
    now: number;
  }): Promise<SubmissionRecoveryRecord | null>;
  markSettled(input: {
    id: string;
    lease: SubmissionRecoveryLease | null;
    now: number;
  }): Promise<SubmissionRecoveryRecord | null>;
  /**
   * Settle the exact attempt named by an authoritative late receipt. A local
   * dispatch fence proves only that this attempt was claimed for sending; it is
   * not wire evidence. The supplied daemon receipt is the authority here, and
   * its exact acceptance level is retained. It never changes draft content.
   */
  markSettledFromReceipt(input: {
    id: string;
    clientMessageId: string;
    draftOccurrenceKey?: string;
    acceptanceLevel: "queue-admitted" | "delivery-completed";
    now: number;
  }): Promise<SubmissionRecoveryReceiptSettlement>;
}

export type SubmissionRecoveryClaim =
  | { status: "missing" }
  | { status: "acquired"; record: SubmissionRecoveryRecord; lease: SubmissionRecoveryLease }
  | { status: "busy"; record: SubmissionRecoveryRecord }
  | { status: "needs_review"; record: SubmissionRecoveryRecord }
  | { status: "settled"; record: SubmissionRecoveryRecord }
  | { status: "retired"; record: SubmissionRecoveryRecord };

export type SubmissionRecoveryDiscardQueuedResult =
  | { status: "removed" }
  | { status: "missing" }
  | { status: "not_queued"; record: SubmissionRecoveryRecord }
  | { status: "mismatch"; record: SubmissionRecoveryRecord };

export type SubmissionRecoveryDiscardInspectedResult =
  | { status: "removed" }
  | { status: "missing" }
  | { status: "changed"; record: SubmissionRecoveryRecord };

function parseRecord(value: unknown): SubmissionRecoveryRecord | null {
  const parsed = SubmissionRecoveryRecordSchema.safeParse(value);
  return parsed.success ? (parsed.data as SubmissionRecoveryRecord) : null;
}

function parseStoredRecord(value: unknown, id: string): SubmissionRecoveryRecord | null {
  if (value === undefined || value === null) return null;
  const record = parseRecord(value);
  if (record) return record;
  throw new Error(
    `Submission recovery record ${id} is unreadable or from an unsupported schema. Keep the draft and resolve this record before retrying.`,
  );
}

type ClassifiedStoredRecord =
  | { record: SubmissionRecoveryRecord }
  | { unreadable: SubmissionRecoveryUnreadableRecord };

function classifyStoredRecord(value: unknown, idHint?: string): ClassifiedStoredRecord {
  const record = parseRecord(value);
  if (record) return { record };
  const id =
    typeof (value as { id?: unknown } | null)?.id === "string"
      ? (value as { id: string }).id
      : (idHint ?? "unknown");
  const schemaVersion =
    typeof (value as { schemaVersion?: unknown } | null)?.schemaVersion === "number"
      ? (value as { schemaVersion: number }).schemaVersion
      : null;
  return {
    unreadable: {
      id,
      schemaVersion,
      reason:
        schemaVersion !== null && schemaVersion > SUBMISSION_RECOVERY_SCHEMA_VERSION
          ? "future"
          : "malformed",
    },
  };
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function stableJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key]!)}`)
    .join(",")}}`;
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function createSubmissionRecoveryOwnerKey(input: {
  kind: SubmissionRecoveryKind;
  serverId: string;
  agentId: string | null;
  workspaceId: string | null;
  draftId: string | null;
  cwd: string;
}): string {
  return stableJson(input as unknown as JsonValue);
}

export function createSubmissionRecoveryOwnerScope(input: SubmissionRecoveryOwnerScope): string {
  return stableJson({
    serverId: input.serverId,
    agentId: input.agentId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
  });
}

export function createSubmissionRecoveryReservation(input: {
  ownerKey: string;
  draftOccurrenceKey: string;
}): { id: string; clientMessageId: string } {
  const reservation = stableHash(`${input.ownerKey}\u0000${input.draftOccurrenceKey}`);
  return {
    id: `draft-occurrence:${reservation}`,
    clientMessageId: `draft-message:${reservation}`,
  };
}

/**
 * A settled checkpoint is evidence that this exact local source snapshot was
 * accepted. It must not be presented as a fresh unsent draft merely because a
 * later draft-clear write failed.
 */
export function hasEquivalentOriginalDraftSnapshot(
  record: SubmissionRecoveryRecord,
  draft: { text: string; attachments: readonly ComposerAttachment[] },
): boolean {
  return (
    record.originalDraft.text === draft.text &&
    stableJson(record.originalDraft.attachments as unknown as JsonValue) ===
      stableJson(draft.attachments as unknown as JsonValue)
  );
}

/** Compare a queued/dispatch source to its immutable reserved wire snapshot. */
export function hasEquivalentSubmissionSnapshot(
  record: SubmissionRecoveryRecord,
  submission: { text: string; attachments: readonly ComposerAttachment[] },
): boolean {
  return (
    record.submission.text === submission.text &&
    stableJson(record.submission.attachments as unknown as JsonValue) ===
      stableJson(submission.attachments as unknown as JsonValue)
  );
}

type DiscardQueuedDecision =
  | { status: "retired"; record: SubmissionRecoveryRecord }
  | Exclude<SubmissionRecoveryDiscardQueuedResult, { status: "removed" }>;

function decideDiscardQueued(input: {
  record: SubmissionRecoveryRecord | null;
  clientMessageId: string;
  submission: { text: string; attachments: ComposerAttachment[] };
  now: number;
}): DiscardQueuedDecision {
  const { record, clientMessageId, submission, now } = input;
  if (!record) return { status: "missing" };
  if (record.state !== "queued" || record.lease || record.dispatchLease) {
    return { status: "not_queued", record };
  }
  if (
    record.clientMessageId !== clientMessageId ||
    !hasEquivalentSubmissionSnapshot(record, submission)
  ) {
    return { status: "mismatch", record };
  }
  return { status: "retired", record: retireRecord(record, "discard-queued", now) };
}

function isUserDiscardableInspection(record: SubmissionRecoveryRecord, _now: number): boolean {
  // Once a record has a dispatch fence, a late authoritative ACK may still
  // arrive. Deleting it would turn accepted/uncertain provenance into a
  // missing record, so only a never-dispatched queued checkpoint is erasable.
  return record.state === "queued" && record.lease === null && !record.dispatchLease;
}

type DiscardInspectedDecision =
  | { status: "retired"; record: SubmissionRecoveryRecord }
  | Exclude<SubmissionRecoveryDiscardInspectedResult, { status: "removed" }>;

function decideDiscardInspected(input: {
  record: SubmissionRecoveryRecord | null;
  expectedRevision: number;
  expectedClientMessageId: string;
  now: number;
}): DiscardInspectedDecision {
  const { record, expectedRevision, expectedClientMessageId, now } = input;
  if (!record) return { status: "missing" };
  if (
    record.revision !== expectedRevision ||
    record.clientMessageId !== expectedClientMessageId ||
    !isUserDiscardableInspection(record, now)
  ) {
    return { status: "changed", record };
  }
  return { status: "retired", record: retireRecord(record, "discard-inspected", now) };
}

function retireRecord(
  record: SubmissionRecoveryRecord,
  reason: SubmissionRecoveryRetirementReason,
  now: number,
): SubmissionRecoveryRecord {
  return {
    ...record,
    revision: record.revision + 1,
    state: "retired",
    lease: null,
    dispatchLease: record.dispatchLease ?? record.lease,
    errorMessage: undefined,
    retiredAt: now,
    retirementReason: reason,
    updatedAt: now,
  };
}

/**
 * Hydration only classifies stored records for inspection. It never claims or
 * dispatches them. A current lease is left to the in-session executor; an
 * expired/missing lease is visible as uncertain while retaining its fence for
 * a possible late authoritative ACK.
 */
export function getSubmissionRecoveryInspectionState(
  record: SubmissionRecoveryRecord,
  now = Date.now(),
): SubmissionRecoveryInspectionState | null {
  if (record.state === "queued") return "queued";
  if (record.state === "needs_review") return "needs_review";
  if (record.state === "settled") return "accepted";
  if (record.state === "retired") return null;
  if (!record.lease || record.lease.expiresAt <= now) return "dispatching_unknown";
  return null;
}

/**
 * A client message identity is a reservation for immutable source bytes. A
 * duplicate delivery may reuse it, but a later edit must reserve a new id
 * rather than accidentally claim and dispatch the older checkpoint.
 */
export function hasEquivalentSubmissionPayload(
  existing: SubmissionRecoveryRecord,
  incoming: SubmissionRecoveryRecord,
): boolean {
  return (
    existing.id === incoming.id &&
    existing.clientMessageId === incoming.clientMessageId &&
    existing.draftOccurrenceKey === incoming.draftOccurrenceKey &&
    stableJson({
      draftOccurrenceKey: existing.draftOccurrenceKey ?? null,
      submission: existing.submission as unknown as JsonValue,
      originalDraft: {
        ownerKey: existing.originalDraft.ownerKey,
        text: existing.originalDraft.text,
        attachments: existing.originalDraft.attachments,
      } as unknown as JsonValue,
    }) ===
      stableJson({
        draftOccurrenceKey: incoming.draftOccurrenceKey ?? null,
        submission: incoming.submission as unknown as JsonValue,
        originalDraft: {
          ownerKey: incoming.originalDraft.ownerKey,
          text: incoming.originalDraft.text,
          attachments: incoming.originalDraft.attachments,
        } as unknown as JsonValue,
      })
  );
}

function assertEquivalentSubmissionPayload(
  existing: SubmissionRecoveryRecord,
  incoming: SubmissionRecoveryRecord,
): void {
  if (hasEquivalentSubmissionPayload(existing, incoming)) return;
  throw new Error(
    "This client message ID is already reserved for different draft content. Create a new submission instead.",
  );
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () =>
      reject(request.error ?? new Error("Submission recovery IndexedDB request failed.")),
    );
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () =>
      reject(transaction.error ?? new Error("Submission recovery IndexedDB transaction aborted.")),
    );
    transaction.addEventListener("error", () =>
      reject(transaction.error ?? new Error("Submission recovery IndexedDB transaction failed.")),
    );
  });
}

interface RecoveryTransactionStores {
  submissions: IDBObjectStore;
  retained: IDBObjectStore;
  quarantine: IDBObjectStore;
}

async function runTransaction<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  operation: (stores: RecoveryTransactionStores) => Promise<T>,
): Promise<T> {
  const transaction = database.transaction(
    [STORE_NAME, RETAINED_STORE_NAME, QUARANTINE_STORE_NAME],
    mode,
  );
  const complete = transactionComplete(transaction);
  try {
    const result = await operation({
      submissions: transaction.objectStore(STORE_NAME),
      retained: transaction.objectStore(RETAINED_STORE_NAME),
      quarantine: transaction.objectStore(QUARANTINE_STORE_NAME),
    });
    await complete;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // A failed request can already have aborted the transaction.
    }
    await complete.catch(() => undefined);
    throw error;
  }
}

function createRecoveryStores(transaction: IDBTransaction): void {
  const submissions = transaction.objectStore(STORE_NAME);
  if (!submissions.indexNames.contains(SERVER_AGENT_INDEX)) {
    submissions.createIndex(SERVER_AGENT_INDEX, ["submission.serverId", "submission.agentId"], {
      unique: false,
    });
  }
  if (!submissions.indexNames.contains(SERVER_AGENT_STATE_INDEX)) {
    submissions.createIndex(
      SERVER_AGENT_STATE_INDEX,
      ["submission.serverId", "submission.agentId", "state"],
      { unique: false },
    );
  }
  if (!submissions.indexNames.contains(DRAFT_OCCURRENCE_INDEX)) {
    submissions.createIndex(DRAFT_OCCURRENCE_INDEX, "draftOccurrenceKey", { unique: false });
  }
  if (!submissions.indexNames.contains(STATE_INDEX)) {
    submissions.createIndex(STATE_INDEX, "state", { unique: false });
  }
  const quarantine = transaction.objectStore(QUARANTINE_STORE_NAME);
  if (!quarantine.indexNames.contains(QUARANTINE_OWNER_INDEX)) {
    quarantine.createIndex(QUARANTINE_OWNER_INDEX, "ownerScope", { unique: false });
  }
}

function migrateRecoveryIndexes(transaction: IDBTransaction): void {
  const retained = transaction.objectStore(RETAINED_STORE_NAME);
  const quarantine = transaction.objectStore(QUARANTINE_STORE_NAME);
  const cursorRequest = transaction.objectStore(STORE_NAME).openCursor();
  cursorRequest.addEventListener("success", () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    const value = cursor.value;
    const id =
      typeof (value as { id?: unknown } | null)?.id === "string"
        ? (value as { id: string }).id
        : "unknown";
    const classified = classifyStoredRecord(value, id);
    if ("record" in classified) {
      quarantine.delete(id);
      if (classified.record.state !== "settled") {
        retained.put({ id, createdAt: classified.record.createdAt });
      } else {
        retained.delete(id);
      }
    } else {
      retained.delete(id);
      const scope = extractOwnerScope(value);
      quarantine.put({
        ...classified.unreadable,
        ...(scope ? { ownerScope: createSubmissionRecoveryOwnerScope(scope) } : {}),
      } satisfies QuarantinedRecoveryRecord);
    }
    cursor.continue();
  });
}

function upgradeRecoveryDatabase(transaction: IDBTransaction, oldVersion: number): void {
  if (!transaction.db.objectStoreNames.contains(STORE_NAME)) {
    transaction.db.createObjectStore(STORE_NAME, { keyPath: "id" });
  }
  if (!transaction.db.objectStoreNames.contains(RETAINED_STORE_NAME)) {
    transaction.db.createObjectStore(RETAINED_STORE_NAME, { keyPath: "id" });
  }
  if (!transaction.db.objectStoreNames.contains(QUARANTINE_STORE_NAME)) {
    transaction.db.createObjectStore(QUARANTINE_STORE_NAME, { keyPath: "id" });
  }
  createRecoveryStores(transaction);
  if (oldVersion < 4) {
    migrateRecoveryIndexes(transaction);
  }
}

function staleDispatchRecord(
  record: SubmissionRecoveryRecord,
  now: number,
): SubmissionRecoveryRecord {
  return {
    ...record,
    revision: record.revision + 1,
    state: "needs_review",
    lease: null,
    dispatchLease: record.dispatchLease ?? record.lease,
    errorMessage: "The previous send may have reached the provider. Review it before retrying.",
    updatedAt: now,
  };
}

function hasLease(
  record: SubmissionRecoveryRecord,
  lease: SubmissionRecoveryLease | null,
): boolean {
  return (
    lease !== null && record.lease?.ownerId === lease.ownerId && record.lease.fence === lease.fence
  );
}

function hasDispatchLease(
  record: SubmissionRecoveryRecord,
  lease: SubmissionRecoveryLease | null,
): boolean {
  return (
    lease !== null &&
    record.dispatchLease?.ownerId === lease.ownerId &&
    record.dispatchLease.fence === lease.fence
  );
}

function recordMatchesOwnerScope(
  record: SubmissionRecoveryRecord,
  scope: SubmissionRecoveryOwnerScope,
): boolean {
  return (
    record.submission.serverId === scope.serverId &&
    record.submission.agentId === scope.agentId &&
    record.submission.workspaceId === scope.workspaceId &&
    record.submission.cwd === scope.cwd
  );
}

function extractOwnerScope(value: unknown): SubmissionRecoveryOwnerScope | null {
  const submission = (value as { submission?: unknown } | null)?.submission;
  if (typeof submission !== "object" || submission === null) return null;
  const candidate = submission as {
    serverId?: unknown;
    agentId?: unknown;
    workspaceId?: unknown;
    cwd?: unknown;
  };
  if (
    typeof candidate.serverId !== "string" ||
    typeof candidate.agentId !== "string" ||
    typeof candidate.cwd !== "string"
  ) {
    return null;
  }
  return {
    serverId: candidate.serverId,
    agentId: candidate.agentId,
    workspaceId: typeof candidate.workspaceId === "string" ? candidate.workspaceId : null,
    cwd: candidate.cwd,
  };
}

function classifyOwnerValues(
  values: readonly unknown[],
  scope: SubmissionRecoveryOwnerScope,
): SubmissionRecoveryInspection {
  const records: SubmissionRecoveryRecord[] = [];
  const unreadable: SubmissionRecoveryUnreadableRecord[] = [];
  for (const value of values) {
    const classified = classifyStoredRecord(value);
    if ("record" in classified) {
      if (recordMatchesOwnerScope(classified.record, scope)) {
        records.push(classified.record);
      }
      continue;
    }
    const valueScope = extractOwnerScope(value);
    if (
      valueScope &&
      createSubmissionRecoveryOwnerScope(valueScope) === createSubmissionRecoveryOwnerScope(scope)
    ) {
      unreadable.push(classified.unreadable);
    }
  }
  records.sort((left, right) => left.createdAt - right.createdAt);
  return { records, unreadable };
}

function classifyAllValues(values: readonly unknown[]): SubmissionRecoveryInspection {
  const records: SubmissionRecoveryRecord[] = [];
  const unreadable: SubmissionRecoveryUnreadableRecord[] = [];
  for (const value of values) {
    const classified = classifyStoredRecord(value);
    if ("record" in classified) {
      records.push(classified.record);
    } else {
      unreadable.push(classified.unreadable);
    }
  }
  records.sort((left, right) => left.createdAt - right.createdAt);
  return { records, unreadable };
}

function pageIds(ids: readonly string[], afterId: string | undefined, limit: number): string[] {
  const sorted = [...new Set(ids)].sort();
  const start = afterId === undefined ? 0 : sorted.findIndex((id) => id > afterId);
  if (start < 0) return [];
  return sorted.slice(start, start + limit);
}

function retainedPageLimit(limit: number | undefined): number {
  if (limit === undefined) return RETAINED_PAGE_SIZE;
  return Math.max(1, Math.min(500, Math.trunc(limit)));
}

function collectAttachmentIds(attachments: readonly ComposerAttachment[], ids: Set<string>): void {
  for (const attachment of attachments) {
    if (attachment.kind === "image" || attachment.kind === "pasted_text") {
      ids.add(attachment.metadata.id);
      continue;
    }
    if (attachment.kind === "browser_element" && attachment.attachment.screenshot) {
      ids.add(attachment.attachment.screenshot.id);
    }
  }
}

export function collectRecoveryAttachmentIds(
  records: readonly SubmissionRecoveryRecord[],
): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    // Settled records are accepted provenance, not a retained local draft.
    // Retired tombstones stay pinned until their references are collected.
    if (record.state === "settled") continue;
    collectAttachmentIds(record.submission.attachments, ids);
    collectAttachmentIds(record.originalDraft.attachments, ids);
  }
  return ids;
}

export function createSubmissionRecoveryRecord(input: {
  id: string;
  clientMessageId: string;
  draftOccurrenceKey?: string;
  state?: Extract<SubmissionRecoveryState, "queued">;
  submission: SubmissionRecoveryRecord["submission"];
  originalDraft: SubmissionRecoveryRecord["originalDraft"];
  providerSwitch?: StagedProviderSwitch | null;
  now?: number;
}): SubmissionRecoveryRecord {
  const now = input.now ?? Date.now();
  return {
    schemaVersion: SUBMISSION_RECOVERY_SCHEMA_VERSION,
    id: input.id,
    clientMessageId: input.clientMessageId,
    draftOccurrenceKey: input.draftOccurrenceKey ?? `legacy-recovery-occurrence:${input.id}`,
    revision: 1,
    state: input.state ?? "queued",
    submission: {
      ...input.submission,
      ...(input.providerSwitch ? { providerSwitch: input.providerSwitch } : {}),
    },
    originalDraft: input.originalDraft,
    lease: null,
    dispatchLease: null,
    createdAt: now,
    updatedAt: now,
  };
}

function settleFromReceipt(
  record: SubmissionRecoveryRecord | null,
  input: {
    clientMessageId: string;
    draftOccurrenceKey?: string;
    acceptanceLevel: "queue-admitted" | "delivery-completed";
    now: number;
  },
): SubmissionRecoveryReceiptSettlement {
  if (!record) return { status: "missing" };
  if (
    record.clientMessageId !== input.clientMessageId ||
    (input.draftOccurrenceKey !== undefined &&
      record.draftOccurrenceKey !== input.draftOccurrenceKey)
  ) {
    return { status: "mismatch", record };
  }
  // Two windows can receive queue admission and delivery in either order.
  // Preserve the first acceptance time and keep the strongest observed receipt.
  if (
    record.state === "settled" &&
    (!record.dispatchLease ||
      record.acceptanceLevel === "delivery-completed" ||
      record.acceptanceLevel === input.acceptanceLevel)
  ) {
    return { status: "settled", record };
  }
  if (record.state === "retired" || !record.dispatchLease) {
    return { status: "not-dispatched", record };
  }
  return {
    status: "settled",
    record: {
      ...record,
      revision: record.revision + 1,
      state: "settled",
      lease: null,
      errorMessage: undefined,
      // Only the daemon receipt proves this level. A local dispatch claim never
      // upgrades queued admission into provider completion.
      acceptanceLevel: input.acceptanceLevel,
      acceptedAt: record.acceptedAt ?? input.now,
      updatedAt: Math.max(record.updatedAt, input.now),
    },
  };
}

export function retainUnsentSubmissionDecision(
  record: SubmissionRecoveryRecord | null,
  input: RetainUnsentSubmissionInput,
): SubmissionRecoveryRetainUnsentResult {
  if (!record) return { status: "missing" };
  const ownsUnwrittenAttempt = input.lease
    ? record.state === "dispatching" && hasLease(record, input.lease)
    : record.state === "needs_review" && !record.lease && !record.dispatchLease;
  if (
    record.id !== input.id ||
    record.revision !== input.expectedRevision ||
    record.clientMessageId !== input.expectedClientMessageId ||
    !ownsUnwrittenAttempt
  ) {
    return { status: "changed", record };
  }
  return {
    status: "retained",
    record: {
      ...record,
      revision: record.revision + 1,
      state: "queued",
      lease: null,
      dispatchLease: null,
      errorMessage: input.errorMessage,
      updatedAt: Math.max(record.updatedAt, input.now),
    },
  };
}

function retireBeforeWriteDecision(
  record: SubmissionRecoveryRecord | null,
  input: {
    id: string;
    expectedRevision: number;
    expectedClientMessageId: string;
    lease: SubmissionRecoveryLease | null;
    now: number;
  },
): SubmissionRecoveryRetireResult {
  const decision = retainUnsentSubmissionDecision(record, { ...input, errorMessage: "" });
  if (decision.status !== "retained") return decision;
  if (!record) return { status: "missing" };
  return {
    status: "retired",
    record: retireRecord(record, "pre-write", input.now),
  };
}

function dismissDecision(
  record: SubmissionRecoveryRecord | null,
  input: {
    expectedRevision: number;
    expectedClientMessageId: string;
    now: number;
  },
): SubmissionRecoveryDismissResult {
  if (!record) return { status: "missing" };
  if (
    record.revision !== input.expectedRevision ||
    record.clientMessageId !== input.expectedClientMessageId
  ) {
    return { status: "changed", record };
  }
  return {
    status: "dismissed",
    record: {
      ...record,
      revision: record.revision + 1,
      dismissedAt: input.now,
      updatedAt: input.now,
    },
  };
}

async function putRecoveryRecord(
  stores: RecoveryTransactionStores,
  record: SubmissionRecoveryRecord,
): Promise<void> {
  await requestResult(stores.submissions.put(record));
  if (record.state === "settled") {
    await requestResult(stores.retained.delete(record.id));
  } else {
    await requestResult(stores.retained.put({ id: record.id, createdAt: record.createdAt }));
  }
  await requestResult(stores.quarantine.delete(record.id));
}

async function scanUnreadableRecords(stores: RecoveryTransactionStores): Promise<void> {
  const values = await requestResult<unknown[]>(stores.submissions.getAll());
  for (const value of values) {
    const id =
      typeof (value as { id?: unknown } | null)?.id === "string"
        ? (value as { id: string }).id
        : "unknown";
    const classified = classifyStoredRecord(value, id);
    if ("record" in classified) {
      await requestResult(stores.quarantine.delete(id));
      continue;
    }
    const scope = extractOwnerScope(value);
    const entry: QuarantinedRecoveryRecord = {
      ...classified.unreadable,
      ...(scope ? { ownerScope: createSubmissionRecoveryOwnerScope(scope) } : {}),
    };
    await requestResult(stores.quarantine.put(entry));
  }
}

async function readRetainedPageIds(
  stores: RecoveryTransactionStores,
  afterId: string | undefined,
  limit: number,
): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const ids: string[] = [];
    const range =
      afterId === undefined ? undefined : globalThis.IDBKeyRange.lowerBound(afterId, true);
    const request = stores.retained.openCursor(range);
    request.addEventListener("error", () =>
      reject(request.error ?? new Error("Submission recovery retained cursor failed.")),
    );
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor || ids.length >= limit) {
        resolve(ids);
        return;
      }
      ids.push(String(cursor.primaryKey));
      if (ids.length >= limit) {
        resolve(ids);
        return;
      }
      cursor.continue();
    });
  });
}

/** A new local store wrapper can share an IndexedDB database with another tab. */
export function createIndexedDbSubmissionRecoveryStore(input?: {
  databaseName?: string;
}): SubmissionRecoveryStore {
  const databaseName = input?.databaseName ?? DATABASE_NAME;
  let opening: Promise<IDBDatabase> | null = null;
  const inventories = new WeakMap<IDBDatabase, Promise<void>>();

  async function database(): Promise<IDBDatabase> {
    if (opening) return opening;
    if (!globalThis.indexedDB) throw new Error("IndexedDB is unavailable in this runtime.");
    const request = globalThis.indexedDB.open(databaseName, DATABASE_VERSION);
    opening = new Promise((resolve, reject) => {
      request.addEventListener("upgradeneeded", (event) => {
        if (request.transaction) upgradeRecoveryDatabase(request.transaction, event.oldVersion);
      });
      request.addEventListener("blocked", () => {
        // IndexedDB keeps this request pending. Share its rejection until the native open settles.
        reject(new SubmissionRecoveryDatabaseBlockedError());
      });
      request.addEventListener("error", () => {
        opening = null;
        reject(request.error ?? new Error("Failed to open submission recovery IndexedDB."));
      });
      request.addEventListener("success", () => {
        const db = request.result;
        db.addEventListener("versionchange", () => {
          db.close();
          opening = null;
        });
        opening = Promise.resolve(db);
        resolve(db);
      });
    });
    return opening;
  }

  async function databaseWithUnreadableInventory(): Promise<IDBDatabase> {
    const db = await database();
    let inventory = inventories.get(db);
    if (!inventory) {
      inventory = runTransaction(db, "readwrite", scanUnreadableRecords).catch((error) => {
        inventories.delete(db);
        throw error;
      });
      inventories.set(db, inventory);
    }
    await inventory;
    return db;
  }

  return {
    async putIfAbsent(record) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const existing = parseStoredRecord(
          await requestResult(stores.submissions.get(record.id)),
          record.id,
        );
        if (existing) {
          assertEquivalentSubmissionPayload(existing, record);
          return existing;
        }
        await putRecoveryRecord(stores, record);
        return record;
      });
    },

    async get(id) {
      const db = await database();
      return await runTransaction(db, "readonly", async (stores) =>
        parseStoredRecord(await requestResult(stores.submissions.get(id)), id),
      );
    },

    async list() {
      const db = await database();
      return await runTransaction(db, "readonly", async (stores) => {
        const records = await requestResult<unknown[]>(stores.submissions.getAll());
        return classifyAllValues(records).records;
      });
    },

    async inspectOwner(scope, options) {
      const db = await databaseWithUnreadableInventory();
      return await runTransaction(db, "readonly", async (stores) => {
        const records = new Map<string, SubmissionRecoveryRecord>();
        const stateIndex = stores.submissions.index(SERVER_AGENT_STATE_INDEX);
        for (const state of ["queued", "dispatching", "needs_review"] as const) {
          const values = await requestResult<unknown[]>(
            stateIndex.getAll(globalThis.IDBKeyRange.only([scope.serverId, scope.agentId, state])),
          );
          for (const value of values) {
            const record = parseRecord(value);
            if (record && recordMatchesOwnerScope(record, scope)) {
              records.set(record.id, record);
            }
          }
        }
        if (options?.includeDraftOccurrenceKey) {
          const occurrenceIndex = stores.submissions.index(DRAFT_OCCURRENCE_INDEX);
          const values = await requestResult<unknown[]>(
            occurrenceIndex.getAll(globalThis.IDBKeyRange.only(options.includeDraftOccurrenceKey)),
          );
          for (const value of values) {
            const record = parseRecord(value);
            if (record && recordMatchesOwnerScope(record, scope)) {
              records.set(record.id, record);
            }
          }
        }
        for (const id of options?.includeIds ?? []) {
          const value = await requestResult(stores.submissions.get(id));
          const record = parseRecord(value);
          if (record && recordMatchesOwnerScope(record, scope)) {
            records.set(record.id, record);
          }
        }
        const ownerScope = createSubmissionRecoveryOwnerScope(scope);
        const unreadableRows = await requestResult<QuarantinedRecoveryRecord[]>(
          stores.quarantine
            .index(QUARANTINE_OWNER_INDEX)
            .getAll(globalThis.IDBKeyRange.only(ownerScope)),
        );
        return {
          records: Array.from(records.values()).sort(
            (left, right) => left.createdAt - right.createdAt,
          ),
          unreadable: unreadableRows.map(({ id, schemaVersion, reason }) => ({
            id,
            schemaVersion,
            reason,
          })),
        };
      });
    },

    async listRetainedPage(pageInput) {
      const limit = retainedPageLimit(pageInput?.limit);
      const db = await database();
      return await runTransaction(db, "readonly", async (stores) => {
        const ids = await readRetainedPageIds(stores, pageInput?.afterId, limit);
        const values = await Promise.all(
          ids.map((id) => requestResult(stores.submissions.get(id))),
        );
        const records = values
          .map((value) => parseRecord(value))
          .filter((record): record is SubmissionRecoveryRecord => record !== null)
          .sort((left, right) => left.createdAt - right.createdAt);
        return {
          records,
          nextAfterId: ids.length === limit ? (ids[ids.length - 1] ?? null) : null,
        };
      });
    },

    async listUnreadable() {
      const db = await databaseWithUnreadableInventory();
      return await runTransaction(db, "readonly", async (stores) => {
        const rows = await requestResult<QuarantinedRecoveryRecord[]>(stores.quarantine.getAll());
        return rows.map(({ id, schemaVersion, reason }) => ({ id, schemaVersion, reason }));
      });
    },

    async discardQueued({ id, clientMessageId, submission }) {
      const db = await database();
      return await runTransaction(
        db,
        "readwrite",
        async (stores): Promise<SubmissionRecoveryDiscardQueuedResult> => {
          const record = parseStoredRecord(await requestResult(stores.submissions.get(id)), id);
          const decision = decideDiscardQueued({
            record,
            clientMessageId,
            submission,
            now: Date.now(),
          });
          if (decision.status === "retired") {
            await putRecoveryRecord(stores, decision.record);
            return { status: "removed" };
          }
          return decision;
        },
      );
    },

    async discardInspected({ id, expectedRevision, expectedClientMessageId, now }) {
      const db = await database();
      return await runTransaction(
        db,
        "readwrite",
        async (stores): Promise<SubmissionRecoveryDiscardInspectedResult> => {
          const record = parseStoredRecord(await requestResult(stores.submissions.get(id)), id);
          const decision = decideDiscardInspected({
            record,
            expectedRevision,
            expectedClientMessageId,
            now,
          });
          if (decision.status === "retired") {
            await putRecoveryRecord(stores, decision.record);
            return { status: "removed" };
          }
          return decision;
        },
      );
    },

    async retainUnsent(retainInput) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const record = parseStoredRecord(
          await requestResult(stores.submissions.get(retainInput.id)),
          retainInput.id,
        );
        const decision = retainUnsentSubmissionDecision(record, retainInput);
        if (decision.status === "retained") await putRecoveryRecord(stores, decision.record);
        return decision;
      });
    },

    async retireBeforeWrite(retireInput) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const record = parseStoredRecord(
          await requestResult(stores.submissions.get(retireInput.id)),
          retireInput.id,
        );
        const decision = retireBeforeWriteDecision(record, retireInput);
        if (decision.status === "retired") {
          await putRecoveryRecord(stores, decision.record);
        }
        return decision;
      });
    },

    async dismiss(dismissInput) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const record = parseStoredRecord(
          await requestResult(stores.submissions.get(dismissInput.id)),
          dismissInput.id,
        );
        const decision = dismissDecision(record, dismissInput);
        if (decision.status === "dismissed") {
          await putRecoveryRecord(stores, decision.record);
        }
        return decision;
      });
    },

    async claimForDispatch({ id, ownerId, now, leaseMs }) {
      const db = await database();
      return await runTransaction(
        db,
        "readwrite",
        async (stores): Promise<SubmissionRecoveryClaim> => {
          const record = parseStoredRecord(await requestResult(stores.submissions.get(id)), id);
          if (!record) return { status: "missing" };
          if (record.state === "settled") return { status: "settled", record };
          if (record.state === "retired") return { status: "retired", record };
          if (record.state === "needs_review") return { status: "needs_review", record };
          if (record.state === "dispatching") {
            if (record.lease && record.lease.expiresAt <= now) {
              const stale = staleDispatchRecord(record, now);
              await putRecoveryRecord(stores, stale);
              return { status: "needs_review", record: stale };
            }
            return { status: "busy", record };
          }
          const lease: SubmissionRecoveryLease = {
            ownerId,
            fence: globalThis.crypto?.randomUUID?.() ?? `${now}:${Math.random()}`,
            expiresAt: now + leaseMs,
          };
          const claimed: SubmissionRecoveryRecord = {
            ...record,
            revision: record.revision + 1,
            state: "dispatching",
            lease,
            dispatchLease: lease,
            errorMessage: undefined,
            updatedAt: now,
          };
          await putRecoveryRecord(stores, claimed);
          return { status: "acquired", record: claimed, lease };
        },
      );
    },

    async markNeedsReview({ id, lease, errorMessage, now }) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const record = parseStoredRecord(await requestResult(stores.submissions.get(id)), id);
        if (
          !record ||
          record.state === "settled" ||
          record.state === "retired" ||
          !hasLease(record, lease)
        ) {
          return record;
        }
        const next: SubmissionRecoveryRecord = {
          ...record,
          revision: record.revision + 1,
          state: "needs_review",
          lease: null,
          dispatchLease: record.dispatchLease ?? record.lease,
          errorMessage,
          updatedAt: now,
        };
        await putRecoveryRecord(stores, next);
        return next;
      });
    },

    async markSettled({ id, lease, now }) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const record = parseStoredRecord(await requestResult(stores.submissions.get(id)), id);
        if (!record) return null;
        // Once accepted, no later cleanup or stale-lease path may make the
        // record retryable again.
        if (record.state === "settled" || record.state === "retired") return record;
        // A settlement without the immutable dispatch fence is never
        // authoritative. In particular, an arbitrary reload must not turn a
        // queued or uncertain record into an accepted one.
        if (lease === null || (!hasLease(record, lease) && !hasDispatchLease(record, lease))) {
          return record;
        }
        const next: SubmissionRecoveryRecord = {
          ...record,
          revision: record.revision + 1,
          state: "settled",
          lease: null,
          errorMessage: undefined,
          acceptedAt: now,
          updatedAt: now,
        };
        await putRecoveryRecord(stores, next);
        return next;
      });
    },

    async markSettledFromReceipt(receiptInput) {
      const db = await database();
      return await runTransaction(db, "readwrite", async (stores) => {
        const record = parseStoredRecord(
          await requestResult(stores.submissions.get(receiptInput.id)),
          receiptInput.id,
        );
        const decision = settleFromReceipt(record, receiptInput);
        if (decision.status === "settled" && decision.record !== record) {
          await putRecoveryRecord(stores, decision.record);
        }
        return decision;
      });
    },
  };
}

interface AsyncKeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys?(): Promise<readonly string[]>;
}

interface NativeRecoveryKeys {
  legacy: string;
  recordPrefix: string;
  all: string;
  unresolved: string;
  unreadable: string;
  ownerPrefix: string;
  ownerMetaPrefix: string;
  occurrencePrefix: string;
  quarantinePrefix: string;
  indexReady: string;
}

function nativeRecoveryKeys(storageKey: string): NativeRecoveryKeys {
  return {
    legacy: storageKey,
    recordPrefix: `${storageKey}:record:`,
    all: `${storageKey}:index:all`,
    unresolved: `${storageKey}:index:unresolved`,
    unreadable: `${storageKey}:index:unreadable`,
    ownerPrefix: `${storageKey}:index:owner:`,
    ownerMetaPrefix: `${storageKey}:index:owner-meta:`,
    occurrencePrefix: `${storageKey}:index:occurrence:`,
    quarantinePrefix: `${storageKey}:quarantine:`,
    indexReady: `${storageKey}:index:ready`,
  };
}

function recordStorageKey(keys: NativeRecoveryKeys, id: string): string {
  return `${keys.recordPrefix}${encodeURIComponent(id)}`;
}

function ownerIndexKey(keys: NativeRecoveryKeys, scope: string): string {
  return `${keys.ownerPrefix}${encodeURIComponent(scope)}`;
}

function ownerMetaKey(keys: NativeRecoveryKeys, scope: string): string {
  return `${keys.ownerMetaPrefix}${encodeURIComponent(scope)}`;
}

function occurrenceIndexKey(keys: NativeRecoveryKeys, occurrenceKey: string): string {
  return `${keys.occurrencePrefix}${encodeURIComponent(occurrenceKey)}`;
}

type NativeOwnerRecordMeta = Record<string, SubmissionRecoveryState | "unreadable">;

async function readOwnerRecordMeta(
  storage: AsyncKeyValueStorage,
  key: string,
): Promise<NativeOwnerRecordMeta> {
  const raw = await storage.getItem(key);
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const meta: NativeOwnerRecordMeta = {};
  for (const [id, state] of Object.entries(parsed)) {
    if (
      state === "queued" ||
      state === "dispatching" ||
      state === "needs_review" ||
      state === "settled" ||
      state === "retired" ||
      state === "unreadable"
    ) {
      meta[id] = state;
    }
  }
  return meta;
}

async function updateOwnerRecordMeta(input: {
  storage: AsyncKeyValueStorage;
  key: string;
  id: string;
  state: SubmissionRecoveryState | "unreadable";
}): Promise<void> {
  const meta = await readOwnerRecordMeta(input.storage, input.key);
  if (meta[input.id] === input.state) return;
  meta[input.id] = input.state;
  await input.storage.setItem(input.key, JSON.stringify(meta));
}

async function readStringArray(storage: AsyncKeyValueStorage, key: string): Promise<string[]> {
  const raw = await storage.getItem(key);
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === "string");
}

async function writeStringArray(
  storage: AsyncKeyValueStorage,
  key: string,
  values: readonly string[],
): Promise<void> {
  if (values.length === 0) {
    await storage.removeItem(key);
    return;
  }
  await storage.setItem(key, JSON.stringify(values));
}

async function updateStringArrayIndex(input: {
  storage: AsyncKeyValueStorage;
  key: string;
  id: string;
  present: boolean;
}): Promise<void> {
  const ids = await readStringArray(input.storage, input.key);
  const isPresent = ids.includes(input.id);
  if (isPresent === input.present) return;
  const next = input.present ? [...ids, input.id].sort() : ids.filter((id) => id !== input.id);
  await writeStringArray(input.storage, input.key, next);
}

async function indexNativeRecord(input: {
  storage: AsyncKeyValueStorage;
  keys: NativeRecoveryKeys;
  id: string;
  raw: string;
}): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.raw);
  } catch {
    parsed = null;
  }
  const classified = classifyStoredRecord(parsed, input.id);
  const scope = extractOwnerScope(parsed);
  const ownerScope = scope ? createSubmissionRecoveryOwnerScope(scope) : null;
  await updateStringArrayIndex({
    storage: input.storage,
    key: input.keys.all,
    id: input.id,
    present: true,
  });
  if (ownerScope) {
    await updateStringArrayIndex({
      storage: input.storage,
      key: ownerIndexKey(input.keys, ownerScope),
      id: input.id,
      present: true,
    });
  }
  if ("record" in classified) {
    await updateStringArrayIndex({
      storage: input.storage,
      key: input.keys.unresolved,
      id: input.id,
      present: classified.record.state !== "settled",
    });
    await updateStringArrayIndex({
      storage: input.storage,
      key: input.keys.unreadable,
      id: input.id,
      present: false,
    });
    if (ownerScope) {
      await updateOwnerRecordMeta({
        storage: input.storage,
        key: ownerMetaKey(input.keys, ownerScope),
        id: input.id,
        state: classified.record.state,
      });
    }
    if (classified.record.draftOccurrenceKey) {
      await updateStringArrayIndex({
        storage: input.storage,
        key: occurrenceIndexKey(input.keys, classified.record.draftOccurrenceKey),
        id: input.id,
        present: true,
      });
    }
    return;
  }
  await updateStringArrayIndex({
    storage: input.storage,
    key: input.keys.unresolved,
    id: input.id,
    present: false,
  });
  await updateStringArrayIndex({
    storage: input.storage,
    key: input.keys.unreadable,
    id: input.id,
    present: true,
  });
  if (ownerScope) {
    await updateOwnerRecordMeta({
      storage: input.storage,
      key: ownerMetaKey(input.keys, ownerScope),
      id: input.id,
      state: "unreadable",
    });
  }
}

async function writeNativeRecord(input: {
  storage: AsyncKeyValueStorage;
  keys: NativeRecoveryKeys;
  id: string;
  record: SubmissionRecoveryRecord;
}): Promise<void> {
  const raw = JSON.stringify(input.record);
  await input.storage.setItem(recordStorageKey(input.keys, input.id), raw);
  await indexNativeRecord({ ...input, raw });
}

async function migrateNativeLegacyDocument(input: {
  storage: AsyncKeyValueStorage;
  keys: NativeRecoveryKeys;
}): Promise<void> {
  const raw = await input.storage.getItem(input.keys.legacy);
  if (raw === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await input.storage.setItem(`${input.keys.quarantinePrefix}legacy`, raw);
    await input.storage.removeItem(input.keys.legacy);
    return;
  }
  const records =
    typeof parsed === "object" &&
    parsed !== null &&
    Array.isArray((parsed as { records?: unknown }).records)
      ? ((parsed as { records: unknown[] }).records as unknown[])
      : null;
  if (!records) {
    await input.storage.setItem(`${input.keys.quarantinePrefix}legacy`, raw);
    await input.storage.removeItem(input.keys.legacy);
    return;
  }
  for (const [index, value] of records.entries()) {
    const id =
      typeof (value as { id?: unknown } | null)?.id === "string"
        ? (value as { id: string }).id
        : `legacy-unidentified:${stableHash(JSON.stringify(value) ?? "undefined")}:${index}`;
    const recordRaw = JSON.stringify(value);
    await input.storage.setItem(recordStorageKey(input.keys, id), recordRaw);
    await indexNativeRecord({ ...input, id, raw: recordRaw });
  }
  await input.storage.removeItem(input.keys.legacy);
}

/**
 * Index writes are not one AsyncStorage transaction. Repair them from the
 * per-record keys when the runtime can enumerate keys, so a crash between the
 * record write and its index update cannot hide a draft forever.
 */
async function reconcileNativeRecordIndexes(input: {
  storage: AsyncKeyValueStorage;
  keys: NativeRecoveryKeys;
}): Promise<void> {
  if (!input.storage.getAllKeys) return;
  const storageKeys = await input.storage.getAllKeys();
  for (const storageKey of storageKeys) {
    if (!storageKey.startsWith(input.keys.recordPrefix)) continue;
    const id = decodeURIComponent(storageKey.slice(input.keys.recordPrefix.length));
    const raw = await input.storage.getItem(storageKey);
    if (raw === null) continue;
    await indexNativeRecord({ ...input, id, raw });
  }
}

// A remounted owner may reopen the same storage while the previous instance
// still finishes a write. Serialize their CAS operations together in this JS runtime.
const nativeRecoveryWrites = new WeakMap<AsyncKeyValueStorage, Map<string, Promise<void>>>();

export function createNativeAsyncStorageSubmissionRecoveryStore(input?: {
  storage?: AsyncKeyValueStorage;
  storageKey?: string;
}): SubmissionRecoveryStore {
  const storage = input?.storage ?? AsyncStorage;
  const storageKey = input?.storageKey ?? NATIVE_STORAGE_KEY;
  const keys = nativeRecoveryKeys(storageKey);
  let writes = nativeRecoveryWrites.get(storage);
  if (!writes) {
    writes = new Map();
    nativeRecoveryWrites.set(storage, writes);
  }
  const sharedWrites = writes;
  let migration: Promise<void> | null = null;

  const ensureMigrated = (): Promise<void> => {
    migration ??= (async () => {
      await migrateNativeLegacyDocument({ storage, keys });
      if ((await storage.getItem(keys.indexReady)) !== "1") {
        await reconcileNativeRecordIndexes({ storage, keys });
        await storage.setItem(keys.indexReady, "1");
      }
    })().catch((error: unknown) => {
      migration = null;
      throw error;
    });
    return migration;
  };

  const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = (sharedWrites.get(storageKey) ?? Promise.resolve()).then(
      async () => {
        await ensureMigrated();
        return operation();
      },
      async () => {
        await ensureMigrated();
        return operation();
      },
    );
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    sharedWrites.set(storageKey, tail);
    void tail.then(() => {
      if (sharedWrites.get(storageKey) === tail) sharedWrites.delete(storageKey);
      return undefined;
    });
    return result;
  };

  const readRawRecord = async (id: string): Promise<string | null> =>
    storage.getItem(recordStorageKey(keys, id));

  const readRecords = async (ids: readonly string[]): Promise<unknown[]> => {
    const values: unknown[] = [];
    for (const id of ids) {
      const raw = await readRawRecord(id);
      if (raw === null) continue;
      try {
        values.push(JSON.parse(raw));
      } catch {
        values.push({ id });
      }
    }
    return values;
  };

  const readRecord = async (id: string): Promise<SubmissionRecoveryRecord | null> => {
    const raw = await readRawRecord(id);
    if (raw === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(
        `Submission recovery record ${id} is unreadable or from an unsupported schema. Keep the draft and resolve this record before retrying.`,
      );
    }
    return parseStoredRecord(value, id);
  };

  const listRecords = (values: readonly unknown[]) => classifyAllValues(values);

  return {
    putIfAbsent: (record) =>
      runExclusive(async () => {
        const existing = await readRecord(record.id);
        if (existing) {
          assertEquivalentSubmissionPayload(existing, record);
          await indexNativeRecord({
            storage,
            keys,
            id: record.id,
            raw: JSON.stringify(existing),
          });
          return existing;
        }
        await writeNativeRecord({ storage, keys, id: record.id, record });
        return record;
      }),
    get: (id) => runExclusive(() => readRecord(id)),
    list: () =>
      runExclusive(async () => {
        const ids = await readStringArray(storage, keys.all);
        return listRecords(await readRecords(ids)).records;
      }),
    inspectOwner: (scope, options) =>
      runExclusive(async () => {
        const ownerScope = createSubmissionRecoveryOwnerScope(scope);
        const meta = await readOwnerRecordMeta(storage, ownerMetaKey(keys, ownerScope));
        const ids = new Set(
          Object.entries(meta)
            .filter(
              ([, state]) =>
                state === "queued" ||
                state === "dispatching" ||
                state === "needs_review" ||
                state === "unreadable",
            )
            .map(([id]) => id),
        );
        for (const id of options?.includeIds ?? []) {
          if (meta[id] !== undefined) ids.add(id);
        }
        if (options?.includeDraftOccurrenceKey) {
          const occurrenceIds = await readStringArray(
            storage,
            occurrenceIndexKey(keys, options.includeDraftOccurrenceKey),
          );
          for (const id of occurrenceIds) {
            if (meta[id] !== undefined) ids.add(id);
          }
        }
        if (ids.size === 0 && Object.keys(meta).length === 0) {
          // Legacy layout written before the owner metadata index.
          for (const id of await readStringArray(storage, ownerIndexKey(keys, ownerScope))) {
            ids.add(id);
          }
        }
        return classifyOwnerValues(await readRecords([...ids]), scope);
      }),
    listRetainedPage: (pageInput) =>
      runExclusive(async () => {
        const limit = retainedPageLimit(pageInput?.limit);
        const ids = await readStringArray(storage, keys.unresolved);
        const page = pageIds(ids, pageInput?.afterId, limit);
        const records = (await readRecords(page)).filter(
          (record): record is SubmissionRecoveryRecord => parseRecord(record) !== null,
        );
        records.sort((left, right) => left.createdAt - right.createdAt);
        return {
          records,
          nextAfterId: page.length === limit ? (page[page.length - 1] ?? null) : null,
        };
      }),
    listUnreadable: () =>
      runExclusive(async () => {
        const ids = await readStringArray(storage, keys.unreadable);
        if (ids.length === 0) return [];
        const values = await readRecords(ids);
        return classifyAllValues(values).unreadable;
      }),
    discardQueued: ({ id, clientMessageId, submission }) =>
      runExclusive(async (): Promise<SubmissionRecoveryDiscardQueuedResult> => {
        const record = await readRecord(id);
        const decision = decideDiscardQueued({
          record,
          clientMessageId,
          submission,
          now: Date.now(),
        });
        if (decision.status === "retired") {
          await writeNativeRecord({ storage, keys, id, record: decision.record });
          return { status: "removed" };
        }
        return decision;
      }),
    discardInspected: ({ id, expectedRevision, expectedClientMessageId, now }) =>
      runExclusive(async (): Promise<SubmissionRecoveryDiscardInspectedResult> => {
        const record = await readRecord(id);
        const decision = decideDiscardInspected({
          record,
          expectedRevision,
          expectedClientMessageId,
          now,
        });
        if (decision.status === "retired") {
          await writeNativeRecord({ storage, keys, id, record: decision.record });
          return { status: "removed" };
        }
        return decision;
      }),
    retainUnsent: (retainInput) =>
      runExclusive(async () => {
        const decision = retainUnsentSubmissionDecision(
          await readRecord(retainInput.id),
          retainInput,
        );
        if (decision.status === "retained") {
          await writeNativeRecord({ storage, keys, id: retainInput.id, record: decision.record });
        }
        return decision;
      }),
    retireBeforeWrite: (retireInput) =>
      runExclusive(async () => {
        const record = await readRecord(retireInput.id);
        const decision = retireBeforeWriteDecision(record, retireInput);
        if (decision.status === "retired") {
          await writeNativeRecord({
            storage,
            keys,
            id: retireInput.id,
            record: decision.record,
          });
        }
        return decision;
      }),
    dismiss: (dismissInput) =>
      runExclusive(async () => {
        const record = await readRecord(dismissInput.id);
        const decision = dismissDecision(record, dismissInput);
        if (decision.status === "dismissed") {
          await writeNativeRecord({
            storage,
            keys,
            id: dismissInput.id,
            record: decision.record,
          });
        }
        return decision;
      }),
    claimForDispatch: ({ id, ownerId, now, leaseMs }) =>
      runExclusive(async (): Promise<SubmissionRecoveryClaim> => {
        const record = await readRecord(id);
        if (!record) return { status: "missing" };
        if (record.state === "settled") return { status: "settled", record };
        if (record.state === "retired") return { status: "retired", record };
        if (record.state === "needs_review") return { status: "needs_review", record };
        if (record.state === "dispatching") {
          if (record.lease && record.lease.expiresAt <= now) {
            const stale = staleDispatchRecord(record, now);
            await writeNativeRecord({ storage, keys, id, record: stale });
            return { status: "needs_review", record: stale };
          }
          return { status: "busy", record };
        }
        const lease: SubmissionRecoveryLease = {
          ownerId,
          fence: globalThis.crypto?.randomUUID?.() ?? `${now}:${Math.random()}`,
          expiresAt: now + leaseMs,
        };
        const claimed: SubmissionRecoveryRecord = {
          ...record,
          revision: record.revision + 1,
          state: "dispatching",
          lease,
          dispatchLease: lease,
          errorMessage: undefined,
          updatedAt: now,
        };
        await writeNativeRecord({ storage, keys, id, record: claimed });
        return { status: "acquired", record: claimed, lease };
      }),
    markNeedsReview: ({ id, lease, errorMessage, now }) =>
      runExclusive(async () => {
        const record = await readRecord(id);
        if (
          !record ||
          record.state === "settled" ||
          record.state === "retired" ||
          !hasLease(record, lease)
        ) {
          return record;
        }
        const next: SubmissionRecoveryRecord = {
          ...record,
          revision: record.revision + 1,
          state: "needs_review",
          lease: null,
          dispatchLease: record.dispatchLease ?? record.lease,
          errorMessage,
          updatedAt: now,
        };
        await writeNativeRecord({ storage, keys, id, record: next });
        return next;
      }),
    markSettled: ({ id, lease, now }) =>
      runExclusive(async () => {
        const record = await readRecord(id);
        if (
          !record ||
          record.state === "settled" ||
          record.state === "retired" ||
          lease === null ||
          (!hasLease(record, lease) && !hasDispatchLease(record, lease))
        ) {
          return record;
        }
        const next: SubmissionRecoveryRecord = {
          ...record,
          revision: record.revision + 1,
          state: "settled",
          lease: null,
          errorMessage: undefined,
          acceptedAt: now,
          updatedAt: now,
        };
        await writeNativeRecord({ storage, keys, id, record: next });
        return next;
      }),
    markSettledFromReceipt: (receipt) =>
      runExclusive(async () => {
        const record = await readRecord(receipt.id);
        const decision = settleFromReceipt(record, receipt);
        if (decision.status === "settled" && decision.record !== record) {
          await writeNativeRecord({
            storage,
            keys,
            id: receipt.id,
            record: decision.record,
          });
        }
        return decision;
      }),
  };
}

/** Browser storage failure must stop before draft clearing; never emulate it in memory. */
export function createUnavailableSubmissionRecoveryStore(): SubmissionRecoveryStore {
  const unavailable = async (): Promise<never> => {
    throw new Error(
      "Submission recovery storage is unavailable in this browser. The draft was kept unchanged.",
    );
  };
  return {
    putIfAbsent: unavailable,
    get: unavailable,
    list: unavailable,
    inspectOwner: unavailable,
    listRetainedPage: unavailable,
    listUnreadable: unavailable,
    discardQueued: unavailable,
    discardInspected: unavailable,
    retainUnsent: unavailable,
    retireBeforeWrite: unavailable,
    dismiss: unavailable,
    claimForDispatch: unavailable,
    markNeedsReview: unavailable,
    markSettled: unavailable,
    markSettledFromReceipt: unavailable,
  };
}

let defaultStore: SubmissionRecoveryStore | null = null;

export function getSubmissionRecoveryStore(): SubmissionRecoveryStore {
  if (!defaultStore) {
    if (!isWeb) {
      defaultStore = createNativeAsyncStorageSubmissionRecoveryStore();
    } else if (globalThis.indexedDB) {
      defaultStore = createIndexedDbSubmissionRecoveryStore();
    } else {
      defaultStore = createUnavailableSubmissionRecoveryStore();
    }
  }
  return defaultStore;
}

/** Test seam. */
export function __setSubmissionRecoveryStoreForTests(store: SubmissionRecoveryStore | null): void {
  defaultStore = store;
}
