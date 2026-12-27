import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  createDesiredStateReconciler,
  type DesiredStateReconciler,
} from "@/sync/desired-state-reconciler";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { getClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import { workspaceRef } from "@/workspace/ref";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import {
  isSameWorkspaceSubagent,
  selectOpenTabAgents,
  createOpenAgentTabLabelState,
  observeOpenAgentTabs,
  writeAgentTabLabel,
} from "./open-tab-labels";

export type OpenAgentTabLabelState = "open" | "closed";

export interface OpenAgentTabLabelReconcilerPorts {
  label: string;
  getAgent: (agentId: string) => Agent | null | undefined;
  getClient: () => Pick<DaemonClient, "updateAgent"> | null;
  isConnected: () => boolean;
  serverId?: string;
  canApply?: (agentId: string, desired: OpenAgentTabLabelState) => boolean | Promise<boolean>;
  onApplied?: (agentId: string, desired: OpenAgentTabLabelState) => void;
  onError?: (agentId: string, desired: OpenAgentTabLabelState, error: unknown) => void;
}

export function createOpenAgentTabLabelReconciler(
  ports: OpenAgentTabLabelReconcilerPorts,
): DesiredStateReconciler<OpenAgentTabLabelState> {
  return createDesiredStateReconciler<OpenAgentTabLabelState>({
    getObserved: (agentId) => {
      const agent = ports.getAgent(agentId);
      if (!isSameWorkspaceSubagent(agent, ports.getAgent)) {
        return "closed";
      }
      return agent.labels[ports.label] === "true" ? "open" : "closed";
    },
    shouldHoldOnError: (error) =>
      error instanceof DaemonConnectionError ||
      (error instanceof Error && error.name === "DaemonConnectionError"),
    apply: async (agentId, target) => {
      const client = ports.getClient();
      if (!client || !ports.isConnected()) {
        throw new DaemonConnectionError("Host is disconnected", "DAEMON_CONNECTION_LOST");
      }
      let applied = false;
      await writeAgentTabLabel({
        client,
        label: ports.label,
        serverId: ports.serverId ?? "",
        agentId,
        open: target === "open",
        isCurrent: async () => {
          if (ports.getClient() !== client || !ports.isConnected()) {
            throw new DaemonConnectionError("Host is disconnected", "DAEMON_CONNECTION_LOST");
          }
          applied = ports.canApply ? await ports.canApply(agentId, target) : true;
          return applied;
        },
      });
      if (applied) ports.onApplied?.(agentId, target);
    },
    onError: (agentId, desired, error) => {
      ports.onError?.(agentId, desired, error);
    },
  });
}

function closeAbsentWorkspaceSubagentLabels(input: {
  workspaceId: string | null | undefined;
  agents: ReadonlyMap<string, Agent> | undefined;
  label: string;
  openAgentIds: ReadonlySet<string>;
  lookupAgent: (agentId: string) => Agent | null | undefined;
  reconciler: DesiredStateReconciler<OpenAgentTabLabelState>;
}): void {
  const workspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  if (!workspaceId || !input.agents) return;
  for (const agent of input.agents.values()) {
    if (
      agent.labels[input.label] === "true" &&
      !input.openAgentIds.has(agent.id) &&
      normalizeWorkspaceOpaqueId(agent.workspaceId) === workspaceId &&
      isSameWorkspaceSubagent(agent, input.lookupAgent)
    ) {
      input.reconciler.setDesired(agent.id, "closed");
    }
  }
}

export function useOpenAgentTabLabels(input: {
  client:
    | (Pick<DaemonClient, "updateAgent"> & Partial<Pick<DaemonClient, "clientId" | "fetchAgent">>)
    | null;
  serverId: string;
  workspaceId?: string | null;
  workspaceKey?: string | null;
  tabs: WorkspaceTab[];
  closingTabIds: ReadonlySet<string>;
  enabled: boolean;
  isConnected: boolean;
  getClientId: () => Promise<string>;
}): void {
  const [label, setLabel] = useState<string | null>(null);
  const workspaceKey =
    input.workspaceKey ??
    (input.workspaceId ? workspaceRef(input.serverId, input.workspaceId).key : null);
  const focusRequest = useWorkspaceLayoutStore((state) => state.focusRequest);
  const observationRef = useRef<{
    serverId: string;
    workspaceKey: string | null;
    label: string | null;
    state: ReturnType<typeof createOpenAgentTabLabelState>;
  } | null>(null);
  if (
    observationRef.current?.serverId !== input.serverId ||
    observationRef.current.workspaceKey !== workspaceKey ||
    observationRef.current.label !== label
  ) {
    observationRef.current = {
      serverId: input.serverId,
      workspaceKey,
      label,
      state: createOpenAgentTabLabelState(),
    };
  }
  const observation = observationRef.current.state;
  const tabsRef = useRef(input.tabs);
  tabsRef.current = input.tabs;
  const closingRef = useRef(input.closingTabIds);
  closingRef.current = input.closingTabIds;
  // The close command clears the label before it removes the tab from the layout.
  const tabs = useMemo(
    () => input.tabs.filter((tab) => !input.closingTabIds.has(tab.tabId)),
    [input.tabs, input.closingTabIds],
  );
  const openAgentIds = useMemo(
    () => tabs.flatMap((tab) => (tab.target.kind === "agent" ? [tab.target.agentId] : [])),
    [tabs],
  );
  // Only the agents with open tabs can need a label. Subscribing to the whole agent map would
  // re-render the workspace screen on every update to any agent on the host.
  const openAgents = useSessionStore(
    useShallow((state) =>
      selectOpenTabAgents(state, { serverId: input.serverId, agentIds: openAgentIds }),
    ),
  );

  const clientRef = useRef(input.client);
  clientRef.current = input.client;
  const isConnectedRef = useRef(input.isConnected);
  isConnectedRef.current = input.isConnected;
  const serverIdRef = useRef(input.serverId);
  serverIdRef.current = input.serverId;
  const trackedSubagentIdsRef = useRef(new Set<string>());
  const reconcilerRef = useRef<{
    label: string;
    reconciler: DesiredStateReconciler<OpenAgentTabLabelState>;
  } | null>(null);

  useEffect(() => {
    setLabel(null);
    const getClientId = input.getClientId;
    let cancelled = false;
    void (async () => {
      try {
        const clientId = input.client?.clientId ?? (await getClientId());
        if (!cancelled) {
          setLabel(getOpenAgentTabLabel(clientId));
        }
      } catch (error) {
        console.warn("[OpenAgentTabLabels] Failed to resolve client ID", { error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [input.getClientId, input.client?.clientId]);

  useEffect(() => {
    if (!label) {
      reconcilerRef.current = null;
      trackedSubagentIdsRef.current.clear();
      return;
    }

    const serverId = input.serverId;
    const isTabOpen = (agentId: string) =>
      tabsRef.current.some(
        (tab) =>
          tab.target.kind === "agent" &&
          tab.target.agentId === agentId &&
          !closingRef.current.has(tab.tabId) &&
          !(workspaceKey && getClosingWorkspaceTabIds(workspaceKey).has(tab.tabId)),
      );
    const reconciler = createOpenAgentTabLabelReconciler({
      serverId,
      canApply: async (agentId, desired) => {
        if (serverIdRef.current !== serverId) return false;
        if (desired === "closed") return !isTabOpen(agentId);
        if (!isTabOpen(agentId)) return false;
        if (observation.explicitAgentIds.has(agentId)) return true;
        // Passive hydration must re-read the same client's durable close label
        // while holding the shared write lock; stale page state cannot reopen it.
        const client = clientRef.current;
        const latest = client?.fetchAgent ? await client.fetchAgent(agentId) : null;
        const agent = latest
          ? normalizeAgentSnapshot(latest.agent, serverId)
          : useSessionStore.getState().sessions[serverId]?.agents.get(agentId);
        return Boolean(
          agent?.parentAgentId &&
          !agent.archivedAt &&
          agent.labels?.[label] !== "false" &&
          clientRef.current === client &&
          isTabOpen(agentId),
        );
      },
      onApplied: (agentId, desired) => {
        if (desired === "open") observation.explicitAgentIds.delete(agentId);
      },
      label,
      getAgent: (agentId) => {
        const session = useSessionStore.getState().sessions[serverIdRef.current];
        return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      },
      getClient: () => clientRef.current,
      isConnected: () => isConnectedRef.current,
      onError: (agentId, desired, error) => {
        console.warn("[OpenAgentTabLabels] Failed to sync open subagent tab", {
          error,
          agentId,
          desired,
        });
      },
    });
    const trackedSubagentIds = trackedSubagentIdsRef.current;
    reconcilerRef.current = { label, reconciler };

    return () => {
      reconciler.flush();
      reconciler.dispose();
      if (reconcilerRef.current?.reconciler === reconciler) {
        reconcilerRef.current = null;
      }
      trackedSubagentIds.clear();
    };
  }, [input.serverId, label, observation, workspaceKey]);

  useEffect(() => {
    const active = reconcilerRef.current;
    if (!active || !input.enabled || !label) {
      return;
    }
    const { reconciler } = active;
    const session = useSessionStore.getState().sessions[input.serverId];
    const openById = new Map(openAgentIds.map((agentId, index) => [agentId, openAgents[index]]));
    const lookupAgent = (agentId: string): Agent | null | undefined =>
      openById.get(agentId) ?? session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);

    const publishAgentIds = new Set(
      observeOpenAgentTabs({
        tabs: input.tabs.flatMap((tab) =>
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
        agents: new Map(
          input.tabs.flatMap((tab) =>
            tab.target.kind === "agent"
              ? [[tab.target.agentId, lookupAgent(tab.target.agentId) ?? null] as const]
              : [],
          ),
        ),
        state: observation,
        label,
        reveal: focusRequest?.workspaceKey === workspaceKey ? focusRequest : null,
      }),
    );
    const openSameWorkspaceSubagents = new Set<string>();
    for (const agentId of openAgentIds) {
      reconciler.onObservedChange(agentId);
      const agent = lookupAgent(agentId);
      if (isSameWorkspaceSubagent(agent, lookupAgent)) {
        openSameWorkspaceSubagents.add(agentId);
        trackedSubagentIdsRef.current.add(agentId);
        if (
          publishAgentIds.has(agentId) ||
          observation.explicitAgentIds.has(agentId) ||
          agent.labels[label] === "true"
        ) {
          reconciler.setDesired(agentId, "open");
        }
      } else if (trackedSubagentIdsRef.current.has(agentId)) {
        reconciler.setDesired(agentId, "closed");
        trackedSubagentIdsRef.current.delete(agentId);
      }
    }

    for (const trackedId of Array.from(trackedSubagentIdsRef.current)) {
      if (openSameWorkspaceSubagents.has(trackedId)) continue;
      reconciler.onObservedChange(trackedId);
      reconciler.setDesired(trackedId, "closed");
      if (!reconciler.getEntry(trackedId)) {
        trackedSubagentIdsRef.current.delete(trackedId);
      }
    }

    closeAbsentWorkspaceSubagentLabels({
      workspaceId: input.workspaceId,
      agents: session?.agents,
      label,
      openAgentIds: openSameWorkspaceSubagents,
      lookupAgent,
      reconciler,
    });

    if (input.client && input.isConnected) {
      reconciler.flush();
    }
  }, [
    observation,
    workspaceKey,
    focusRequest,
    input.tabs,
    input.closingTabIds,
    input.client,
    input.enabled,
    input.serverId,
    input.workspaceId,
    input.isConnected,
    label,
    openAgentIds,
    openAgents,
  ]);
}
