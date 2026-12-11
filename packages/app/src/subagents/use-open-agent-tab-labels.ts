import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { getClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { observeOpenAgentTabs, selectOpenTabAgents, writeAgentTabLabel } from "./open-tab-labels";

function increment(value: number): number {
  return value + 1;
}

export function useOpenAgentTabLabels(input: {
  client: DaemonClient | null;
  serverId: string;
  tabs: WorkspaceTab[];
  workspaceKey: string | null;
  closingTabIds: ReadonlySet<string>;
  enabled: boolean;
}): void {
  const openAgentIds = useMemo(
    () =>
      input.tabs.flatMap((tab) =>
        tab.target.kind === "agent" && !input.closingTabIds.has(tab.tabId)
          ? [tab.target.agentId]
          : [],
      ),
    [input.tabs, input.closingTabIds],
  );
  // Only the agents with open tabs can need a label. Subscribing to the whole agent map would
  // re-render the workspace screen on every update to any agent on the host.
  const openAgents = useSessionStore(
    useShallow((state) =>
      selectOpenTabAgents(state, { serverId: input.serverId, agentIds: openAgentIds }),
    ),
  );
  const { client, enabled } = input;
  const clientId = client?.clientId;
  const observation = useMemo(
    () => ({
      serverId: input.serverId,
      workspaceKey: input.workspaceKey,
      label: clientId ? getOpenAgentTabLabel(clientId) : null,
      observed: new Set<string>(),
    }),
    [input.serverId, input.workspaceKey, clientId],
  );
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const { label, observed, serverId, workspaceKey } = observation;
    if (!client || !workspaceKey || !label || !enabled) return;
    const agentIds = observeOpenAgentTabs({
      agentIds: openAgentIds,
      agents: openAgents,
      label,
      observed,
    });

    for (const agentId of agentIds) {
      const isCurrent = () => {
        const session = useSessionStore.getState().sessions[serverId];
        const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
        const closing = getClosingWorkspaceTabIds(workspaceKey);
        return Boolean(
          agent?.parentAgentId &&
          !agent.archivedAt &&
          useWorkspaceLayoutStore
            .getState()
            .getWorkspaceTabs(workspaceKey)
            .some(
              (tab) =>
                tab.target.kind === "agent" &&
                tab.target.agentId === agentId &&
                !closing.has(tab.tabId),
            ),
        );
      };
      void writeAgentTabLabel({ client, serverId, agentId, open: true, isCurrent }).catch(
        (error) => {
          observed.delete(agentId);
          if (!mounted.current || !isCurrent()) return;
          console.warn("[OpenAgentTabLabels] Failed to mark open subagent tab", { error, agentId });
          retryTimerRef.current ??= setTimeout(() => {
            retryTimerRef.current = null;
            setRetryVersion(increment);
          }, 2_000);
        },
      );
    }
  }, [client, enabled, openAgentIds, openAgents, observation, retryVersion]);
}
