import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { DaemonDatabase } from "../../../database/index.js";
import {
  RECIPIENT_CLOSURE_REASONS,
  type RecipientClosureReason,
} from "../../agent-messages/index.js";
import type { AgentSubscriptionStore } from "../store.js";

const legacyIdentifier = z
  .string()
  .min(1)
  .refine(
    (value) => !value.includes("\0") && Buffer.from(value, "utf8").toString("utf8") === value,
    "Legacy identifiers must round-trip through SQLite text without loss",
  );
const legacyRecordSchema = z
  .object({
    id: legacyIdentifier,
    callerAgentId: legacyIdentifier,
    childAgentId: legacyIdentifier,
    serverId: legacyIdentifier.optional(),
    requireParentOwnership: z.boolean().optional(),
    followingSince: z.iso.datetime().optional(),
    messageId: legacyIdentifier.optional(),
    undeliveredReason: z.enum(RECIPIENT_CLOSURE_REASONS).optional(),
  })
  .passthrough();

type LegacyRecord = z.infer<typeof legacyRecordSchema>;

export type LegacyRecoveryState =
  | "subscription"
  | "needs_review"
  | "invalid"
  | "notice_pending"
  | "resolved";

export interface LegacyFinishRecoveryRecord {
  recoveryId: string;
  sourceHash: string;
  recordIndex: number;
  recordFingerprint: string;
  legacyId: string | null;
  /** Original parsed JSON, including fields unknown to this reader. The source also retains exact bytes. */
  record: unknown;
  state: LegacyRecoveryState;
  reason: string;
  subscriptionId: string | null;
  resolution: { outcome: string; evidence: string } | null;
}

export interface LegacyFinishRecoverySource {
  sourceHash: string;
  sourceName: string;
  bytes: Uint8Array;
  error: string | null;
}

export interface LegacyFinishResolution {
  recoveryId: string;
  outcome: "finished" | "failed" | "canceled" | "not_needed";
  /** A receipt, turn identity or operator decision. Resolving never sends a prompt or notification. */
  evidence: string;
}

export interface LegacyFinishRecoveryStore {
  importSource(source: LegacyFinishRecoverySource, serverId: string): Promise<number>;
  list(): Promise<LegacyFinishRecoveryRecord[]>;
  sources(): Promise<LegacyFinishRecoverySource[]>;
  resolve(input: LegacyFinishResolution): Promise<void>;
  acknowledgeNotice(recoveryId: string, outcome: "enqueued" | "caller_inactive"): Promise<void>;
}

export const LEGACY_FINISH_RECOVERY_SCHEMA = `
CREATE TABLE agent_subscriptions_legacy_sources (
  source_hash TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  raw_bytes BLOB NOT NULL,
  parse_error TEXT,
  imported_at TEXT NOT NULL
);
CREATE TABLE agent_subscriptions_legacy_records (
  recovery_id TEXT PRIMARY KEY,
  source_hash TEXT NOT NULL REFERENCES agent_subscriptions_legacy_sources(source_hash),
  record_index INTEGER NOT NULL,
  record_fingerprint TEXT NOT NULL,
  legacy_id TEXT,
  record_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('subscription', 'needs_review', 'invalid', 'notice_pending', 'resolved')),
  reason TEXT NOT NULL,
  subscription_id TEXT,
  resolution_json TEXT,
  UNIQUE (source_hash, record_index)
);
CREATE INDEX agent_subscriptions_legacy_id_idx ON agent_subscriptions_legacy_records(legacy_id);
CREATE INDEX agent_subscriptions_legacy_fingerprint_idx ON agent_subscriptions_legacy_records(record_fingerprint);
`;

interface RecoveryRow {
  recovery_id: string;
  source_hash: string;
  record_index: number;
  record_fingerprint: string;
  legacy_id: string | null;
  record_json: string;
  state: LegacyRecoveryState;
  reason: string;
  subscription_id: string | null;
  resolution_json: string | null;
}

function deserialize(row: RecoveryRow): LegacyFinishRecoveryRecord {
  return {
    recoveryId: row.recovery_id,
    sourceHash: row.source_hash,
    recordIndex: row.record_index,
    recordFingerprint: row.record_fingerprint,
    legacyId: row.legacy_id,
    record: JSON.parse(row.record_json),
    state: row.state,
    reason: row.reason,
    subscriptionId: row.subscription_id,
    resolution: row.resolution_json ? JSON.parse(row.resolution_json) : null,
  };
}

function parseSource(bytes: Uint8Array): { records: unknown[]; error: string | null } {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(parsed)) throw new Error("Expected an array of legacy finish subscriptions");
    return { records: parsed, error: null };
  } catch (error) {
    return { records: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** Formatting, object key order and array position cannot recreate an already imported watch. */
function canonicalRecord(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalRecord).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalRecord(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function legacyTargetServerId(record: LegacyRecord, serverId: string): string | null {
  return record.serverId && record.serverId !== serverId ? record.serverId : null;
}

export function createLegacyFinishRecoveryStore(
  database: DaemonDatabase,
): LegacyFinishRecoveryStore {
  return {
    async importSource(source, serverId) {
      if (createHash("sha256").update(source.bytes).digest("hex") !== source.sourceHash) {
        throw new Error("Legacy recovery source does not match its byte inventory");
      }
      const parsed = parseSource(source.bytes);
      return database.write((sql) => {
        if (
          sql.get(
            "SELECT source_hash FROM agent_subscriptions_legacy_sources WHERE source_hash = ?",
            source.sourceHash,
          )
        )
          return 0;
        const now = new Date().toISOString();
        sql.run(
          "INSERT INTO agent_subscriptions_legacy_sources VALUES (?, ?, ?, ?, ?)",
          source.sourceHash,
          source.sourceName,
          source.bytes,
          parsed.error,
          now,
        );
        let imported = 0;
        for (const [index, raw] of parsed.records.entries()) {
          const checked = legacyRecordSchema.safeParse(raw);
          const record = checked.success ? checked.data : null;
          const fingerprint = createHash("sha256").update(canonicalRecord(raw)).digest("hex");
          const prior = sql.get<RecoveryRow>(
            "SELECT * FROM agent_subscriptions_legacy_records WHERE record_fingerprint = ? LIMIT 1",
            fingerprint,
          );
          let state: LegacyRecoveryState = "invalid";
          let reason = checked.success ? "" : checked.error.message;
          let subscriptionId: string | null = null;
          let resolutionJson: string | null = null;
          if (prior) {
            state = prior.state;
            reason = prior.reason;
            subscriptionId = prior.subscription_id;
            resolutionJson = prior.resolution_json;
          } else if (record?.undeliveredReason) {
            state = "notice_pending";
            reason = record.undeliveredReason;
          } else if (record?.messageId) {
            state = "needs_review";
            reason = "message_turn_not_recorded";
          } else if (record) {
            const targetServerId = legacyTargetServerId(record, serverId);
            const edge = sql.get<{ id: string }>(
              "SELECT id FROM agent_subscriptions WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
              record.callerAgentId,
              record.childAgentId,
              targetServerId ?? "",
            );
            const id = sql.get<{ id: string }>(
              "SELECT id FROM agent_subscriptions WHERE id = ?",
              record.id,
            );
            const importedId = sql.get<{ legacy_id: string }>(
              "SELECT legacy_id FROM agent_subscriptions_legacy_records WHERE legacy_id = ? LIMIT 1",
              record.id,
            );
            if (edge) {
              // A modern edge's progress and ownership must survive migration/re-upgrade.
              subscriptionId = edge.id;
              state = "subscription";
              reason = "existing_edge";
            } else if (id || importedId) {
              state = "needs_review";
              reason = "legacy_id_conflict";
            } else {
              subscriptionId = record.id;
              sql.run(
                "INSERT INTO agent_subscriptions (id, subscriber_agent_id, target_agent_id, target_server_id, bound_to_parent, last_notified_turn_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)",
                record.id,
                record.callerAgentId,
                record.childAgentId,
                targetServerId,
                record.requireParentOwnership === true ? 1 : 0,
                record.followingSince ?? now,
                now,
              );
              state = "subscription";
              reason = "imported";
              imported++;
            }
          }
          sql.run(
            "INSERT INTO agent_subscriptions_legacy_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            `${source.sourceHash}:${index}`,
            source.sourceHash,
            index,
            fingerprint,
            record?.id ?? null,
            JSON.stringify(raw),
            state,
            reason,
            subscriptionId,
            resolutionJson,
          );
        }
        return imported;
      });
    },
    async list() {
      return database.read((sql) =>
        sql
          .all<RecoveryRow>(
            "SELECT * FROM agent_subscriptions_legacy_records ORDER BY source_hash, record_index",
          )
          .map(deserialize),
      );
    },
    async sources() {
      return database.read((sql) =>
        sql
          .all<{
            source_hash: string;
            source_name: string;
            raw_bytes: Uint8Array;
            parse_error: string | null;
          }>("SELECT * FROM agent_subscriptions_legacy_sources ORDER BY source_hash")
          .map((row) => ({
            sourceHash: row.source_hash,
            sourceName: row.source_name,
            bytes: new Uint8Array(row.raw_bytes),
            error: row.parse_error,
          })),
      );
    },
    async resolve(input) {
      if (!input.evidence.trim()) throw new Error("Legacy follow resolution requires evidence");
      database.write((sql) => {
        const row = sql.get<RecoveryRow>(
          "SELECT * FROM agent_subscriptions_legacy_records WHERE recovery_id = ?",
          input.recoveryId,
        );
        if (!row) throw new Error("Legacy follow recovery record not found");
        const resolution = JSON.stringify({ outcome: input.outcome, evidence: input.evidence });
        if (row.state === "resolved" && row.resolution_json === resolution) return;
        if (row.state !== "needs_review")
          throw new Error("Legacy follow is not awaiting resolution");
        sql.run(
          "UPDATE agent_subscriptions_legacy_records SET state = 'resolved', resolution_json = ? WHERE record_fingerprint = ?",
          resolution,
          row.record_fingerprint,
        );
      });
    },
    async acknowledgeNotice(recoveryId, outcome) {
      database.write((sql) => {
        const row = sql.get<RecoveryRow>(
          "SELECT * FROM agent_subscriptions_legacy_records WHERE recovery_id = ?",
          recoveryId,
        );
        if (!row || row.state !== "notice_pending") return;
        sql.run(
          "UPDATE agent_subscriptions_legacy_records SET state = 'resolved', resolution_json = ? WHERE record_fingerprint = ? AND state = 'notice_pending'",
          JSON.stringify({
            outcome,
            evidence: "legacy undelivered outcome retained; notification admission completed",
          }),
          row.record_fingerprint,
        );
      });
    },
  };
}

export interface LegacyUndeliveredNotice {
  legacyId: string;
  notificationId: string;
  callerAgentId: string;
  childAgentId: string;
  serverId: string | null;
  messageId: string | undefined;
  reason: RecipientClosureReason;
}

interface LegacyFinishIntake {
  paseoHome: string;
  serverId: string;
  store: AgentSubscriptionStore;
  logger: Logger;
  onLegacyUndelivered?: (
    notice: LegacyUndeliveredNotice,
  ) => Promise<"enqueued" | "caller_inactive">;
}

/** Import both retained files without starting watches or accessing any message producer. */
export async function importLegacyFinishSources(
  input: Pick<LegacyFinishIntake, "paseoHome" | "serverId" | "store">,
): Promise<number> {
  let imported = 0;
  for (const name of ["finish-subscriptions.json", "finish-subscriptions.json.migrated"]) {
    const file = join(input.paseoHome, name);
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`Cannot read legacy finish subscriptions at ${file}; source preserved`, {
        cause: error,
      });
    }
    const recovery = input.store.legacyRecovery;
    if (!recovery)
      throw new Error(
        "Legacy finish subscriptions require a durable recovery store; source preserved",
      );
    const sourceHash = createHash("sha256").update(bytes).digest("hex");
    imported += await recovery.importSource(
      { sourceHash, sourceName: name, bytes, error: null },
      input.serverId,
    );
  }
  return imported;
}

/** Process only durable notices, including interrupted admissions whose source is no longer present. */
export async function recoverLegacyFinishNotices(
  input: Omit<LegacyFinishIntake, "paseoHome">,
): Promise<void> {
  const recovery = input.store.legacyRecovery;
  if (!recovery) return;
  const processedNotices = new Set<string>();
  for (const entry of await recovery.list()) {
    if (entry.state !== "notice_pending" || !input.onLegacyUndelivered) continue;
    if (processedNotices.has(entry.recordFingerprint)) continue;
    const record: LegacyRecord = legacyRecordSchema.parse(entry.record);
    const outcome = await input.onLegacyUndelivered({
      legacyId: record.id,
      notificationId: record.messageId
        ? `undelivered:${record.childAgentId}:${record.messageId}`
        : `legacy-finish:${record.id}:undelivered:${record.undeliveredReason}`,
      callerAgentId: record.callerAgentId,
      childAgentId: record.childAgentId,
      serverId: legacyTargetServerId(record, input.serverId),
      messageId: record.messageId,
      reason: record.undeliveredReason!,
    });
    if (outcome !== "enqueued" && outcome !== "caller_inactive") {
      throw new Error(
        "Legacy notice receiver did not report an explicit admission outcome; notice remains pending",
      );
    }
    await recovery.acknowledgeNotice(entry.recoveryId, outcome);
    processedNotices.add(entry.recordFingerprint);
  }
  const unresolved = (await recovery.list()).filter(
    (entry) =>
      entry.state === "needs_review" ||
      entry.state === "invalid" ||
      entry.state === "notice_pending",
  );
  const invalidSources = (await recovery.sources()).filter((source) => source.error !== null);
  if (unresolved.length || invalidSources.length)
    input.logger.warn(
      {
        recoveryIds: unresolved.map((entry) => entry.recoveryId),
        invalidSources: invalidSources.map((source) => source.sourceHash),
      },
      "Legacy finish watches preserved for explicit recovery; no tasks resent or one-shots made permanent",
    );
}

/** Compatibility entry point for callers that own both phases. */
export async function migrateLegacyFinishSubscriptions(input: LegacyFinishIntake): Promise<number> {
  const imported = await importLegacyFinishSources(input);
  await recoverLegacyFinishNotices(input);
  return imported;
}
