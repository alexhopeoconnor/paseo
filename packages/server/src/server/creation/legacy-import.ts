import type { Logger } from "pino";

import { importLegacyFiles, type LegacyImportCounts } from "../receipt-lifecycle.js";
import { CreationReceiptSchema, type CreationReceiptsTable } from "./receipts-table.js";

// COMPAT(creationReceiptJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
// upgrades from a daemon that kept creation receipts in JSON.
/** Imports `<identity>.json` receipts, then the `<hash>.claim` files of those it kept. */
export async function importLegacyCreations(input: {
  directory: string;
  table: CreationReceiptsTable;
  signal: AbortSignal;
  logger: Logger;
}): Promise<LegacyImportCounts> {
  const { directory, table, signal, logger } = input;
  const kept = new Set<string>();
  const counts = await importLegacyFiles({
    directory,
    signal,
    logger,
    suffix: ".json",
    read: ({ name, contents, mtimeMs }) => {
      const receipt = CreationReceiptSchema.parse(JSON.parse(contents));
      kept.add(name);
      return { identity: name, receipt, updatedAtMs: Math.trunc(mtimeMs) };
    },
    insert: (receipts) => table.importReceipts(receipts),
  });
  const claims = await importLegacyFiles({
    directory,
    signal,
    logger,
    suffix: ".claim",
    read: ({ name, contents }) => {
      if (!kept.has(contents)) throw new Error("creation_claim_has_no_receipt");
      return { claimHash: name, identity: contents };
    },
    insert: (rows) => table.importClaims(rows),
  });
  return {
    importedCount: counts.importedCount + claims.importedCount,
    skippedCount: 0,
    prunedOnImportCount: 0,
  };
}
