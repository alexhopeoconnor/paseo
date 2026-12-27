import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { acceptAgentDirectoryUpdate } from "@/utils/agent-directory-update-policy";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export interface ArchiveAgentInput {
  serverId: string;
  agentId: string;
}

const EMPTY_PENDING_ARCHIVE_AGENT_IDS = new Set<string>();

export function toArchiveKey(input: ArchiveAgentInput): string {
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId) {
    return "";
  }
  return `${serverId}:${agentId}`;
}

export function selectPendingArchiveAgentIds(
  pendingKeys: ReadonlySet<string>,
  serverId: string,
): ReadonlySet<string> {
  const normalizedServerId = serverId.trim();
  if (!normalizedServerId) {
    return EMPTY_PENDING_ARCHIVE_AGENT_IDS;
  }

  const prefix = `${normalizedServerId}:`;
  let agentIds: string[] | null = null;
  for (const key of pendingKeys) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const agentId = key.slice(prefix.length);
    if (!agentId) {
      continue;
    }
    agentIds ??= [];
    agentIds.push(agentId);
  }

  if (!agentIds || agentIds.length === 0) {
    return EMPTY_PENDING_ARCHIVE_AGENT_IDS;
  }
  return new Set(agentIds);
}

export function isAgentArchiving(input: ArchiveAgentInput): boolean {
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId) {
    return false;
  }
  return getHostRuntimeStore().isAgentArchiving(serverId, agentId);
}

export function usePendingArchiveAgentKeys(): ReadonlySet<string> {
  const subscribe = useCallback(
    (listener: () => void) => getHostRuntimeStore().subscribeAgentArchive(listener),
    [],
  );
  const getSnapshot = useCallback(() => getHostRuntimeStore().getPendingArchiveAgentKeys(), []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePendingArchiveAgentIds(serverId: string): ReadonlySet<string> {
  const pendingKeys = usePendingArchiveAgentKeys();
  return useMemo(
    () => selectPendingArchiveAgentIds(pendingKeys, serverId),
    [pendingKeys, serverId],
  );
}

// An error without a fresh passive snapshot is not evidence that archive failed.
// Keep the conversation read-only until explicit status refresh settles it.
const uncertain = new Set<string>();
const uncertaintyListeners = new Set<() => void>();
let uncertaintyRevision = 0;
function setUncertain(input: ArchiveAgentInput, value: boolean): void {
  const key = toArchiveKey(input);
  if (!key || uncertain.has(key) === value) return;
  if (value) uncertain.add(key);
  else uncertain.delete(key);
  uncertaintyRevision++;
  for (const listener of uncertaintyListeners) listener();
}
export function isArchiveReconciliationUncertain(input: ArchiveAgentInput): boolean {
  return uncertain.has(toArchiveKey(input));
}
export async function refreshArchiveStatus(input: ArchiveAgentInput): Promise<void> {
  const client = getHostRuntimeStore().getClient(input.serverId);
  if (!client) throw new Error("Host is disconnected");
  const result = await client.fetchAgent({ agentId: input.agentId, timeout: 5_000 });
  if (getHostRuntimeStore().getClient(input.serverId) !== client)
    throw new Error("Host connection changed");
  if (!result) throw new Error(`Agent not found: ${input.agentId}`);
  const incoming = {
    ...normalizeAgentSnapshot(result.agent, input.serverId),
    projectPlacement: result.project,
  };
  const store = useSessionStore.getState();
  store.setAgents(input.serverId, (current) => {
    if (!current.has(input.agentId)) return current;
    return new Map(current).set(
      input.agentId,
      acceptAgentDirectoryUpdate(current.get(input.agentId), incoming),
    );
  });
  store.setAgentDetails(input.serverId, (current) =>
    new Map(current).set(
      input.agentId,
      acceptAgentDirectoryUpdate(current.get(input.agentId), incoming),
    ),
  );
  setUncertain(input, false);
}

/** Confirmed closeItems receipts only; omitted or failed items must never be projected. */
export function applyArchivedAgentCloseResults(input: {
  serverId: string;
  results: readonly { agentId: string; archivedAt: string }[];
  queryClient?: QueryClient;
  invalidateQueries?: boolean;
}): void {
  for (const result of input.results) {
    if (result.agentId && !Number.isNaN(new Date(result.archivedAt).getTime())) {
      getHostRuntimeStore().archiveAgentSnapshot(input.serverId, result.agentId, result.archivedAt);
    }
  }
}

/** Uses native desired-state convergence; settlement errors retain local uncertainty. */
export async function archiveAgent(input: ArchiveAgentInput): Promise<void> {
  const serverId = input.serverId.trim(),
    agentId = input.agentId.trim();
  if (!serverId || !agentId) return;
  const runtime = getHostRuntimeStore();
  let error: unknown;
  let failed = false;
  runtime.setAgentArchiveDesired(serverId, agentId, "archived", {
    immediate: true,
    onError: (caught) => {
      error = caught;
      failed = true;
      setUncertain(input, true);
    },
  });
  await runtime.whenAgentArchiveSettled(serverId, agentId);
  if (failed) throw error;
  setUncertain(input, false);
}

export function useArchiveAgent() {
  const pendingKeys = usePendingArchiveAgentKeys();
  useSyncExternalStore(
    (listener) => {
      uncertaintyListeners.add(listener);
      return () => {
        uncertaintyListeners.delete(listener);
      };
    },
    () => uncertaintyRevision,
    () => uncertaintyRevision,
  );
  const archive = useCallback((input: ArchiveAgentInput): Promise<void> => archiveAgent(input), []);

  const isArchivingAgent = useCallback(
    (input: ArchiveAgentInput): boolean => {
      const key = toArchiveKey(input);
      return key ? pendingKeys.has(key) : false;
    },
    [pendingKeys],
  );

  return {
    archiveAgent: archive,
    isArchivingAgent,
    isArchiveReconciliationUncertain,
    refreshArchiveStatus,
  };
}
