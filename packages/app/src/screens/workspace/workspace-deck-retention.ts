import { resolveResourceBudgets } from "../../constants/resource-budget-tables";
import type { WorkspaceRef } from "../../workspace/ref";

// Relative imports: Playwright loads this file in plain Node, without the `@/` alias or react-native.
export const WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES = resolveResourceBudgets({
  isNative: false,
}).workspaceDeckRetentionLimit;
export const WORKSPACE_DECK_INACTIVE_TTL_MS = 10 * 60 * 1000;

export interface RetainedWorkspaceSelection {
  selection: WorkspaceRef;
  inactiveSince: number | null;
}

interface ReconcileRetainedWorkspaceSelectionsInput {
  currentEntries: RetainedWorkspaceSelection[];
  activeSelection: WorkspaceRef | null;
  now: number;
  maxMountedWorkspaces?: number;
  inactiveTtlMs?: number;
  retainedWorkspaceKeys?: ReadonlySet<string>;
}

interface GetNextWorkspaceDeckExpirationDelayInput {
  entries: RetainedWorkspaceSelection[];
  activeSelection: WorkspaceRef | null;
  now: number;
  inactiveTtlMs?: number;
  retainedWorkspaceKeys?: ReadonlySet<string>;
}

interface WorkspaceDeckEntryMountInput {
  isActive: boolean;
  hasHydratedWorkspaces: boolean;
  workspaceExists: boolean;
}

interface ResolveWorkspaceDeckEntriesInput {
  selections: WorkspaceRef[];
  activeSelection: WorkspaceRef | null;
}

export function areWorkspaceSelectionsEqual(
  left: WorkspaceRef | null,
  right: WorkspaceRef | null,
): boolean {
  return left === right;
}

export function areRetainedWorkspaceSelectionListsEqual(
  left: RetainedWorkspaceSelection[],
  right: RetainedWorkspaceSelection[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((entry, index) => {
    const otherEntry = right[index];
    return (
      otherEntry !== undefined &&
      entry.inactiveSince === otherEntry.inactiveSince &&
      areWorkspaceSelectionsEqual(entry.selection, otherEntry.selection)
    );
  });
}

export function reconcileRetainedWorkspaceSelections({
  currentEntries,
  activeSelection,
  now,
  maxMountedWorkspaces = WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES,
  inactiveTtlMs = WORKSPACE_DECK_INACTIVE_TTL_MS,
  retainedWorkspaceKeys = new Set<string>(),
}: ReconcileRetainedWorkspaceSelectionsInput): RetainedWorkspaceSelection[] {
  const maxSelections = activeSelection
    ? Math.max(1, maxMountedWorkspaces)
    : Math.max(0, maxMountedWorkspaces);
  const nextEntries: RetainedWorkspaceSelection[] = [];
  const seenSelectionKeys = new Set<string>();

  function appendEntry(entry: RetainedWorkspaceSelection): void {
    const selectionKey = entry.selection.key;
    const ordinaryCount = nextEntries.filter(
      (candidate) => !retainedWorkspaceKeys.has(candidate.selection.key),
    ).length;
    if (!retainedWorkspaceKeys.has(selectionKey) && ordinaryCount >= maxSelections) return;
    if (seenSelectionKeys.has(selectionKey)) {
      return;
    }
    seenSelectionKeys.add(selectionKey);
    nextEntries.push(entry);
  }

  if (activeSelection) {
    appendEntry({ selection: activeSelection, inactiveSince: null });
  }

  for (const entry of currentEntries) {
    if (areWorkspaceSelectionsEqual(entry.selection, activeSelection)) {
      continue;
    }
    if (retainedWorkspaceKeys.has(entry.selection.key)) {
      appendEntry({ selection: entry.selection, inactiveSince: null });
      continue;
    }
    const inactiveSince = entry.inactiveSince ?? now;
    if (now - inactiveSince >= inactiveTtlMs) {
      continue;
    }
    appendEntry({ selection: entry.selection, inactiveSince });
  }

  if (areRetainedWorkspaceSelectionListsEqual(currentEntries, nextEntries)) {
    return currentEntries;
  }
  return nextEntries;
}

export function getNextWorkspaceDeckExpirationDelay({
  entries,
  activeSelection,
  now,
  inactiveTtlMs = WORKSPACE_DECK_INACTIVE_TTL_MS,
  retainedWorkspaceKeys = new Set<string>(),
}: GetNextWorkspaceDeckExpirationDelayInput): number | null {
  let nextExpirationDelay: number | null = null;

  for (const entry of entries) {
    if (
      areWorkspaceSelectionsEqual(entry.selection, activeSelection) ||
      retainedWorkspaceKeys.has(entry.selection.key) ||
      entry.inactiveSince === null
    ) {
      continue;
    }
    const expirationDelay = Math.max(0, entry.inactiveSince + inactiveTtlMs - now);
    nextExpirationDelay =
      nextExpirationDelay === null
        ? expirationDelay
        : Math.min(nextExpirationDelay, expirationDelay);
  }

  return nextExpirationDelay;
}

export function orderWorkspaceSelectionsForStableRender(
  selections: WorkspaceRef[],
): WorkspaceRef[] {
  return [...selections].sort((left, right) => left.key.localeCompare(right.key));
}

export function resolveWorkspaceDeckEntries({
  selections,
  activeSelection,
}: ResolveWorkspaceDeckEntriesInput): Array<{
  selection: WorkspaceRef;
  active: boolean;
}> {
  return selections.map((selection) => ({
    selection,
    active: areWorkspaceSelectionsEqual(selection, activeSelection),
  }));
}

export function shouldKeepWorkspaceDeckEntryMounted({
  isActive,
  hasHydratedWorkspaces,
  workspaceExists,
}: WorkspaceDeckEntryMountInput): boolean {
  if (isActive) {
    return true;
  }
  if (!hasHydratedWorkspaces) {
    return true;
  }
  return workspaceExists;
}
