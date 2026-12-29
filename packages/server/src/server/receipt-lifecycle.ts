import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { exists, findBackups, moveToBackup } from "./file-backup.js";

const IMPORT_CHUNK_FILES = 2000;
const IMPORT_READ_CONCURRENCY = 32;
const LEGACY_IMPORT_KEY = "legacy_json_import_v1";
const LegacyImportSchema = z.object({
  importedCount: z.number(),
  skippedCount: z.number(),
  prunedOnImportCount: z.number(),
  legacyDir: z.enum(["pending", "retired"]),
});
type LegacyImport = z.infer<typeof LegacyImportSchema>;
export type LegacyImportCounts = Omit<LegacyImport, "legacyDir">;

export interface ReceiptStoreMeta {
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}
export interface ReceiptLifecycleOptions {
  meta: ReceiptStoreMeta;
  legacyDirectory: string;
  /** Repeatable intake. A malformed or unreadable identity must refuse startup, not disappear. */
  importLegacy: (signal: AbortSignal) => Promise<LegacyImportCounts>;
  logger: Logger;
}

/** Imports durable dedupe evidence. Age alone never permits replay of a completed occurrence. */
export class ReceiptLifecycle {
  private starting: Promise<void> | null = null;
  private readonly closing = new AbortController();
  constructor(private readonly options: ReceiptLifecycleOptions) {}

  ready(): Promise<void> {
    this.starting ??= this.start().catch((error) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  close(): void {
    this.closing.abort();
  }

  private async start(): Promise<void> {
    this.closing.signal.throwIfAborted();
    const value = this.options.meta.getMeta(LEGACY_IMPORT_KEY);
    let imported =
      value === null ? await this.importOnce() : LegacyImportSchema.parse(JSON.parse(value));
    if (imported.skippedCount !== 0 || imported.prunedOnImportCount !== 0) {
      throw new Error(
        "Receipt migration omitted durable identities; restore complete receipt evidence before accepting requests",
      );
    }
    if (imported.legacyDir === "pending") {
      // A crash can leave the original directory writable before its rename. Intake again
      // compares every existing identity and includes any later files before retiring it.
      if (value !== null && (await exists(this.options.legacyDirectory))) {
        const counts = await this.options.importLegacy(this.closing.signal);
        this.closing.signal.throwIfAborted();
        if (counts.skippedCount || counts.prunedOnImportCount)
          throw new Error("Receipt intake omitted durable identities");
        imported = { ...counts, legacyDir: "pending" };
        this.writeLegacyImport(imported);
      }
      await this.retireLegacyDirectory(imported);
    } else if (await exists(this.options.legacyDirectory)) {
      throw new Error(
        "Legacy receipts reappeared after migration; restore a coherent whole-state backup before accepting requests",
      );
    }
    this.closing.signal.throwIfAborted();
  }

  private async importOnce(): Promise<LegacyImport> {
    const { legacyDirectory, importLegacy, logger } = this.options;
    const { signal } = this.closing;
    const present = await exists(legacyDirectory);
    signal.throwIfAborted();
    if (!present) {
      if ((await findBackups(legacyDirectory)).latest !== null) {
        throw new Error(
          "Receipt backup exists without its database import marker; restore the matching database before accepting requests",
        );
      }
      const nothing: LegacyImport = {
        importedCount: 0,
        skippedCount: 0,
        prunedOnImportCount: 0,
        legacyDir: "retired",
      };
      this.writeLegacyImport(nothing);
      return nothing;
    }
    const counts = await importLegacy(signal);
    signal.throwIfAborted();
    if (counts.skippedCount || counts.prunedOnImportCount) {
      throw new Error("Receipt intake omitted durable identities");
    }
    const marker: LegacyImport = { ...counts, legacyDir: "pending" };
    this.writeLegacyImport(marker);
    logger.info({ ...counts, legacyDirectory }, "Imported all receipt identities into paseo.db");
    return marker;
  }

  private async retireLegacyDirectory(imported: LegacyImport): Promise<void> {
    const { legacyDirectory, logger } = this.options;
    try {
      await moveToBackup(legacyDirectory);
      this.closing.signal.throwIfAborted();
      this.writeLegacyImport({ ...imported, legacyDir: "retired" });
    } catch (err) {
      logger.warn(
        { err, legacyDirectory },
        "Failed to retire imported receipts; retrying on next start",
      );
      throw err;
    }
  }

  private writeLegacyImport(marker: LegacyImport): void {
    this.options.meta.setMeta(LEGACY_IMPORT_KEY, JSON.stringify(marker));
  }
}

export interface LegacyFile {
  name: string;
  contents: string;
  mtimeMs: number;
}

/** Bounded, repeatable import. A failed read/parse leaves source files and the import marker intact. */
export async function importLegacyFiles<Row>(input: {
  directory: string;
  suffix: ".json" | ".claim";
  read: (file: LegacyFile) => Row;
  insert: (rows: Row[]) => void;
  signal: AbortSignal;
  logger: Logger;
}): Promise<LegacyImportCounts> {
  const { directory, suffix, read, insert, signal, logger } = input;
  const names = (await readdir(directory))
    .filter((name) => name.endsWith(suffix) && !name.startsWith("."))
    .sort();
  const counts = { importedCount: 0, skippedCount: 0, prunedOnImportCount: 0 };
  for (let start = 0; start < names.length; start += IMPORT_CHUNK_FILES) {
    const chunk = names.slice(start, start + IMPORT_CHUNK_FILES);
    const rows: Row[] = [];
    for (let offset = 0; offset < chunk.length; offset += IMPORT_READ_CONCURRENCY) {
      signal.throwIfAborted();
      const batch = await Promise.all(
        chunk.slice(offset, offset + IMPORT_READ_CONCURRENCY).map(async (name) => {
          const file = join(directory, name);
          try {
            const [contents, { mtimeMs }] = await Promise.all([readFile(file, "utf8"), stat(file)]);
            return read({ name: name.slice(0, -suffix.length), contents, mtimeMs });
          } catch (cause) {
            logger.error(
              { err: cause, file },
              "Receipt intake refused; original evidence retained",
            );
            throw new Error(`Cannot import durable receipt ${file}`, { cause });
          }
        }),
      );
      rows.push(...batch);
    }
    signal.throwIfAborted();
    if (rows.length) insert(rows);
    counts.importedCount += rows.length;
  }
  return counts;
}
