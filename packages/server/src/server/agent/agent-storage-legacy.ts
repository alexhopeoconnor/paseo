import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import pLimit from "p-limit";

import {
  ARCHIVE_STOP_INTENT_RECORD_KEY,
  hasArchiveStopIntent,
  hasArchiveStopPending,
  type StoredAgentRecord,
} from "./agent-storage.js";
import type { AgentLegacyImport, AgentStorageTable } from "./agent-storage-table.js";

const IMPORT_BATCH_SIZE = 2000;
const READ_CONCURRENCY = 32;

/**
 * Select canonical legacy identities before committing any import batch. Malformed/unreadable
 * records refuse startup; they must never turn a retained queue owner into a deleted recipient.
 * All original files stay intact until every winner and the final marker have been persisted.
 */
export async function importLegacyAgentRecords(input: {
  directory: string;
  table: AgentStorageTable;
  parse: (value: unknown) => StoredAgentRecord;
  logger: Logger;
}): Promise<AgentLegacyImport> {
  const { directory, table, parse, logger } = input;
  const files = await listRecordFiles(directory);
  const candidates = new Map<string, LoadedStoredAgentRecord[]>();
  const limit = pLimit(READ_CONCURRENCY);
  for (let start = 0; start < files.length; start += IMPORT_BATCH_SIZE) {
    const batch = await Promise.all(
      files.slice(start, start + IMPORT_BATCH_SIZE).map((filePath) =>
        limit(async () => {
          try {
            const record = parse(JSON.parse(await fs.readFile(filePath, "utf8")));
            return { record, filePath };
          } catch (cause) {
            throw new Error(`Cannot import agent record ${filePath}; original evidence retained`, {
              cause,
            });
          }
        }),
      ),
    );
    for (const item of batch) {
      const copies = candidates.get(item.record.id) ?? [];
      copies.push(item);
      candidates.set(item.record.id, copies);
    }
  }
  const winners = Array.from(
    candidates.values(),
    (copies) => chooseCanonicalStoredRecord(copies).record,
  );
  const marker: AgentLegacyImport = {
    importedCount: winners.length,
    skippedCount: 0,
    legacyDir: files.length ? "pending" : "retired",
  };
  for (let start = 0; start < winners.length; start += IMPORT_BATCH_SIZE) {
    // Intake is repeatable while no producer is allowed to run. A guard-ranked winner must
    // replace an earlier partial import even when that partial record has a newer timestamp.
    table.importLegacy(winners.slice(start, start + IMPORT_BATCH_SIZE));
  }
  table.markLegacyImport(marker);
  logger.info(
    { records: winners.length, duplicateCopies: files.length - winners.length },
    "Imported complete agent identities into paseo.db",
  );
  return marker;
}

interface LoadedStoredAgentRecord {
  record: StoredAgentRecord;
  filePath: string;
}

function archiveGuardRank(record: StoredAgentRecord): number {
  // A native pending marker is more specific than the no-handle intent, but
  // either must win over an ordinary duplicate. A record with both retains
  // both pieces of fail-closed evidence.
  return (hasArchiveStopPending(record) ? 2 : 0) + (hasArchiveStopIntent(record) ? 1 : 0);
}

function compareCanonicalStoredRecord(
  left: LoadedStoredAgentRecord,
  right: LoadedStoredAgentRecord,
): number {
  const guardOrder = archiveGuardRank(right.record) - archiveGuardRank(left.record);
  if (guardOrder !== 0) return guardOrder;

  // Do not let filesystem enumeration order choose between ordinary copies.
  // ISO timestamps compare lexically, and the path is an explicit stable
  // final tie-breaker for malformed/equal timestamps.
  const updatedOrder = right.record.updatedAt.localeCompare(left.record.updatedAt);
  if (updatedOrder !== 0) return updatedOrder;
  const createdOrder = right.record.createdAt.localeCompare(left.record.createdAt);
  if (createdOrder !== 0) return createdOrder;
  return left.filePath.localeCompare(right.filePath);
}

/**
 * An interrupted cwd move may leave more than one file for an agent id. A
 * guarded copy is canonical even when an unguarded copy is newer: copying a
 * pending marker onto another persistence handle would make a different
 * native session appear retryable. Keep the guarded copy's exact raw identity
 * instead. When separate copies carry a record-level intent and a native
 * pending marker, retain both guards so recovery remains fail-closed.
 */
function chooseCanonicalStoredRecord(
  candidates: readonly LoadedStoredAgentRecord[],
): LoadedStoredAgentRecord {
  const ordered = [...candidates].sort(compareCanonicalStoredRecord);
  const canonical = ordered[0];
  if (!canonical) throw new Error("Expected at least one stored agent record");

  if (hasArchiveStopIntent(canonical.record)) return canonical;
  const intentCarrier = ordered.find((candidate) => hasArchiveStopIntent(candidate.record));
  if (!intentCarrier) return canonical;
  return {
    ...canonical,
    record: {
      ...canonical.record,
      [ARCHIVE_STOP_INTENT_RECORD_KEY]: intentCarrier.record[ARCHIVE_STOP_INTENT_RECORD_KEY],
    },
  };
}

/** Sorted, so that of two equally new records for one agent the same one wins every time. */
async function listRecordFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readEntries(directory)) {
    const entryPath = path.join(directory, entry.name);
    if (isRecordFile(entry)) files.push(entryPath);
    if (!entry.isDirectory()) continue;
    for (const child of await readEntries(entryPath)) {
      if (isRecordFile(child)) files.push(path.join(entryPath, child.name));
    }
  }
  return files.sort();
}

function isRecordFile(entry: Dirent): boolean {
  return entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith(".");
}

async function readEntries(directory: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
