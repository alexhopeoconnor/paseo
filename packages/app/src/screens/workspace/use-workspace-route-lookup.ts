import { useCallback, useEffect, useState } from "react";
import { getHostRuntimeStore, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { WorkspaceRouteLookupOutcome } from "@/runtime/directory-sync";
import { useSessionStore } from "@/stores/session-store";
import { canRetryWorkspaceLookup } from "./workspace-route-state";

export function useWorkspaceRouteLookup(serverId: string, workspaceId: string, missing: boolean) {
  const restored = useSessionStore((state) => state.sessions[serverId]?.hasRestoredCachedDirectory);
  const connection = useHostRuntimeSnapshot(serverId);
  const [attempt, setAttempt] = useState(0);
  const [completed, setCompleted] = useState<{
    request: string;
    outcome: WorkspaceRouteLookupOutcome;
  } | null>(null);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const request =
    missing && restored && serverId && workspaceId && connection?.connectionStatus === "online"
      ? JSON.stringify([
          serverId,
          workspaceId,
          connection.clientGeneration,
          connection.connectionEpoch,
          attempt,
        ])
      : null;

  useEffect(() => {
    if (request === null) {
      setCompleted(null);
      return;
    }
    let cancelled = false;
    async function lookup(requestId: string): Promise<void> {
      try {
        for (let retries = 0; ; retries++) {
          if (cancelled) return;
          const outcome = await getHostRuntimeStore().prepareWorkspaceRoute(serverId, workspaceId);
          if (cancelled) return;
          if (outcome.kind !== "stale") {
            setCompleted({ request: requestId, outcome });
            return;
          }
          if (!canRetryWorkspaceLookup(retries)) {
            throw new Error("The workspace changed repeatedly during lookup. Try again.");
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 250));
        }
      } catch (error) {
        if (!cancelled) {
          setCompleted({
            request: requestId,
            outcome: {
              kind: "error",
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
    }
    void lookup(request);
    return () => {
      cancelled = true;
    };
  }, [request, serverId, workspaceId]);

  const outcome = completed?.request === request ? completed?.outcome : undefined;
  return {
    isLookingUpWorkspace: request !== null && !outcome,
    workspaceLookupError: outcome?.kind === "error" ? outcome.error : null,
    workspaceLookupUnsupported: outcome?.kind === "unsupported",
    workspaceLookupMissing: outcome?.kind === "missing",
    retry,
  };
}
