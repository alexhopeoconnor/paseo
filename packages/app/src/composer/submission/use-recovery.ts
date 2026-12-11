import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftSubmissionSnapshot } from "@/stores/draft-store";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  getSubmissionRecoveryStore,
  type SubmissionRecoveryOwnerScope,
  type SubmissionRecoveryRecord,
} from "@/stores/workspace-draft-submission-recovery";

export type RecoveryInspectionState = "loading" | "ready" | "error";

export interface UseSubmissionRecoveryInput extends SubmissionRecoveryOwnerScope {
  /** Exact durable checkpoint still owned by the composer, even when settled. */
  boundCheckpointId?: string | null;
  /** Exact draft occurrence whose attempts must stay inspectable. */
  boundDraftOccurrenceKey?: string | null;
}

export function useSubmissionRecovery({
  serverId,
  agentId,
  workspaceId,
  cwd,
  boundCheckpointId,
  boundDraftOccurrenceKey,
}: UseSubmissionRecoveryInput) {
  const [records, setRecords] = useState<SubmissionRecoveryRecord[]>([]);
  const [state, setState] = useState<RecoveryInspectionState>("loading");
  const epoch = useRef(0);
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const canInspect = useHostFeature(serverId, "submissionReceiptInspection");
  const visible = useAppVisible();
  const invalidateInspection = useCallback(() => {
    epoch.current += 1;
  }, []);
  const read = useCallback(
    (checkpointId?: string | null, occurrenceKey?: string | null) =>
      getSubmissionRecoveryStore().inspectOwner(
        { serverId, agentId, workspaceId, cwd },
        {
          ...(checkpointId ? { includeIds: [checkpointId] } : {}),
          ...(occurrenceKey ? { includeDraftOccurrenceKey: occurrenceKey } : {}),
        },
      ),
    [agentId, cwd, serverId, workspaceId],
  );
  // A new occurrence can reach the submit handler before its display query
  // finishes. Resolve the explicit gesture against that exact draft.
  const inspectPendingDraft = useCallback(
    (snapshot: DraftSubmissionSnapshot | null) => {
      if (!snapshot) return null;
      if (
        state !== "loading" &&
        (boundCheckpointId ?? null) === (snapshot.submissionCheckpointId ?? null) &&
        boundDraftOccurrenceKey === snapshot.draftOccurrenceKey
      )
        return null;
      return read(snapshot.submissionCheckpointId, snapshot.draftOccurrenceKey).catch(() => null);
    },
    [boundCheckpointId, boundDraftOccurrenceKey, read, state],
  );
  const refresh = useCallback(async () => {
    const reading = ++epoch.current;
    try {
      const result = await read(boundCheckpointId, boundDraftOccurrenceKey);
      if (epoch.current !== reading) return;
      setRecords(result.records);
      setState("ready");
    } catch (error) {
      if (epoch.current !== reading) return;
      console.warn("[Composer] Could not read saved submissions", error);
      setState("error");
    }
  }, [boundCheckpointId, boundDraftOccurrenceKey, read]);

  useEffect(() => {
    setRecords([]);
    setState("loading");
    void refresh();
    return invalidateInspection;
  }, [invalidateInspection, refresh]);

  // Local recovery is readable offline, but a reconnect may expose records
  // another client created while this composer was disconnected.
  useEffect(() => {
    if (!visible || !connected) return;
    void refresh();
  }, [connected, refresh, visible]);

  useEffect(() => {
    const now = Date.now();
    const expiries = records.flatMap((record) => {
      const expiry = record.state === "dispatching" ? record.lease?.expiresAt : undefined;
      return expiry !== undefined && expiry > now ? [expiry] : [];
    });
    if (!expiries.length) return;
    const timer = setTimeout(refresh, Math.min(...expiries) - now + 1);
    return () => clearTimeout(timer);
  }, [records, refresh]);

  useEffect(() => {
    if (!visible || !connected || !canInspect || !client) return;
    const unknown = records.filter(
      (record) =>
        record.submission.kind === "agent_message" &&
        record.submission.serverId === serverId &&
        record.submission.agentId === agentId &&
        (record.state === "needs_review" || record.state === "dispatching") &&
        record.dispatchLease,
    );
    if (!unknown.length) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const inspect = async () => {
      let settled = false;
      try {
        for (const record of unknown) {
          if (!active) return;
          const outcome = await client.inspectSubmission(agentId, record.clientMessageId);
          if (!active) return;
          if (outcome === "unknown") continue;
          const result = await getSubmissionRecoveryStore().markSettledFromReceipt({
            id: record.id,
            clientMessageId: record.clientMessageId,
            draftOccurrenceKey: record.draftOccurrenceKey,
            acceptanceLevel: outcome,
            now: Date.now(),
          });
          settled ||= result.status === "settled";
        }
      } catch {
        // A lost reply carries no evidence. Keep the original attempt for the next observation.
      }
      if (!active) return;
      if (settled) await refresh();
      else timer = setTimeout(inspect, 30_000);
    };
    void inspect();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [agentId, canInspect, client, connected, records, refresh, serverId, visible]);

  // A submit can finish after this composer has advanced to a different
  // occurrence. Its completion must inspect the currently displayed binding.
  const currentRefresh = useRef(refresh);
  useLayoutEffect(() => {
    currentRefresh.current = refresh;
  }, [refresh]);
  const refreshCurrent = useCallback(() => currentRefresh.current(), []);
  return { records, state, refresh: refreshCurrent, inspectPendingDraft };
}
