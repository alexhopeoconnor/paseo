const logicalGroupPrefix = "lpg_";
const operationPrefix = "pgo_";

// The app installs a crypto polyfill before any screen renders, so randomUUID is
// available on web, native and desktop.
function createUuid(): string {
  return globalThis.crypto.randomUUID();
}

/** A new logical-group identity. The daemon stores it verbatim on every member. */
export function createLogicalGroupId(): string {
  return `${logicalGroupPrefix}${createUuid()}`;
}

/** An operation identity that retries reuse so the daemon can replay receipts. */
export function createProjectGroupingOperationId(): string {
  return `${operationPrefix}${createUuid()}`;
}
