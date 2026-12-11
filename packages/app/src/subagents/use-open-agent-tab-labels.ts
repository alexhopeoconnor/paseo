import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel, isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { getClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  createOpenAgentTabLabelState,
  observeOpenAgentTabs,
  selectOpenTabAgents,
  writeAgentTabLabel,
  type ObservedAgentTab,
} from "./open-tab-labels";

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
  const observedTabs = useMemo(
    () =>
      input.tabs.flatMap((tab): ObservedAgentTab[] =>
        tab.target.kind === "agent"
          ? [
              {
                tabId: tab.tabId,
                agentId: tab.target.agentId,
                closing: input.closingTabIds.has(tab.tabId),
              },
            ]
          : [],
      ),
    [input.tabs, input.closingTabIds],
  );
  const agentIds = useMemo(
    () => [...new Set(observedTabs.map((tab) => tab.agentId))],
    [observedTabs],
  );
  // Only the agents with open tabs can need a label. Subscribing to the whole agent map would
  // re-render the workspace screen on every update to any agent on the host.
  const tabAgents = useSessionStore(
    useShallow((state) => selectOpenTabAgents(state, { serverId: input.serverId, agentIds })),
  );
  const agentsById = useMemo(
    () =>
      new Map<string, Agent | null>(
        agentIds.map((agentId, index): [string, Agent | null] => [
          agentId,
          tabAgents[index] ?? null,
        ]),
      ),
    [agentIds, tabAgents],
  );
  const { client, enabled } = input;
  const clientId = client?.clientId;
  const focusRequest = useWorkspaceLayoutStore((state) => state.focusRequest);
  const observation = useMemo(
    () => ({
      serverId: input.serverId,
      workspaceKey: input.workspaceKey,
      label: clientId ? getOpenAgentTabLabel(clientId) : null,
      state: createOpenAgentTabLabelState(),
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
    const { label, serverId, state, workspaceKey } = observation;
    if (!client || !workspaceKey || !label || !enabled) return;
    const publishAgentIds = observeOpenAgentTabs({
      tabs: observedTabs,
      agents: agentsById,
      label,
      state,
      reveal: focusRequest?.workspaceKey === workspaceKey ? focusRequest : null,
    });

    for (const agentId of publishAgentIds) {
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
      const explicit = state.explicitAgentIds.has(agentId);
      void writeAgentTabLabel({
        client,
        serverId,
        agentId,
        open: true,
        isCurrent: explicit
          ? isCurrent
          : async () => {
              if (!isCurrent()) return false;
              // A different page may have closed the child while this layout still showed it open.
              const latest = await client.fetchAgent(agentId);
              return Boolean(
                latest &&
                isDelegatedAgent(latest.agent) &&
                !latest.agent.archivedAt &&
                latest.agent.labels?.[label] === undefined &&
                isCurrent(),
              );
            },
      })
        .then(() => state.explicitAgentIds.delete(agentId))
        .catch((error) => {
          state.observed.delete(agentId);
          if (!mounted.current || !isCurrent()) return;
          console.warn("[OpenAgentTabLabels] Failed to mark open subagent tab", { error, agentId });
          retryTimerRef.current ??= setTimeout(() => {
            retryTimerRef.current = null;
            setRetryVersion(increment);
          }, 2_000);
        });
    }
  }, [client, enabled, focusRequest, observedTabs, agentsById, observation, retryVersion]);
}
