import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import { resolveCloseAgentTabPolicy } from "./close-tab-policy";

export function isSameWorkspaceSubagent(
  agent: Agent | null | undefined,
  getAgent: (agentId: string) => Agent | null | undefined,
): agent is Agent {
  if (!agent || agent.archivedAt != null || !agent.parentAgentId) {
    return false;
  }
  const parentAgent = getAgent(agent.parentAgentId) ?? undefined;
  return resolveCloseAgentTabPolicy(agent, parentAgent).kind === "layout-only";
}

/** One agent tab as the observation sees it, including a tab whose close is pending. */
export interface ObservedAgentTab {
  tabId: string;
  agentId: string;
  closing: boolean;
}

/**
 * Per-hook lifetime. The first pass over persisted layout is passive: a stored false label wins,
 * because the tab may have been closed by another page sharing this client identity. A tab
 * instance that appears later is an explicit open and may publish true again.
 */
export interface OpenAgentTabLabelState {
  /** Agents whose current open lifetime has already published or was already marked open. */
  observed: Set<string>;
  /** Tab instances this hook has already accounted for. */
  seenTabIds: Set<string>;
  /** Tab instances that disappeared after being seen; stale layout cannot pass for a reopen. */
  closedTabIds: Set<string>;
  /** Agents explicitly reopened after the first pass, including while a failed write retries. */
  explicitAgentIds: Set<string>;
  initialized: boolean;
}

export function createOpenAgentTabLabelState(): OpenAgentTabLabelState {
  return {
    observed: new Set(),
    seenTabIds: new Set(),
    closedTabIds: new Set(),
    explicitAgentIds: new Set(),
    initialized: false,
  };
}

/**
 * Explicit reveals consumed by this page. A workspace screen can mount after navigation already
 * created the tab, so the first observation must still treat that one tab as an explicit open.
 * Each focus request is consumed once; a later remount sees the same request and stays passive.
 */
const consumedReveals = new WeakSet<object>();

interface ObserveOpenAgentTabsInput {
  tabs: readonly ObservedAgentTab[];
  agents: ReadonlyMap<string, Agent | null>;
  label: string;
  state: OpenAgentTabLabelState;
  reveal?: { tabId: string } | null;
}

function consumeReveal(input: ObserveOpenAgentTabsInput): void {
  const reveal = input.reveal;
  if (!reveal || consumedReveals.has(reveal)) return;
  const tab = input.tabs.find((candidate) => candidate.tabId === reveal.tabId);
  if (!tab || tab.closing) return;
  consumedReveals.add(reveal);
  input.state.explicitAgentIds.add(tab.agentId);
  input.state.observed.delete(tab.agentId);
}

function trackTabInstances(
  input: ObserveOpenAgentTabsInput,
  presentTabIds: ReadonlySet<string>,
): void {
  const { state } = input;
  for (const tab of input.tabs) {
    if (state.seenTabIds.has(tab.tabId) || state.closedTabIds.has(tab.tabId)) continue;
    state.seenTabIds.add(tab.tabId);
    if (!state.initialized) continue;
    state.explicitAgentIds.add(tab.agentId);
    state.observed.delete(tab.agentId);
  }
  for (const tabId of state.seenTabIds) {
    if (presentTabIds.has(tabId)) continue;
    state.seenTabIds.delete(tabId);
    state.closedTabIds.add(tabId);
  }
}

function collectAgentIdsToPublish(
  input: ObserveOpenAgentTabsInput,
  openAgentIds: ReadonlySet<string>,
  tabAgentIds: ReadonlySet<string>,
): string[] {
  const { state } = input;
  const toPublish: string[] = [];
  for (const agentId of tabAgentIds) {
    const agent = input.agents.get(agentId);
    if (!agent || !agent.parentAgentId || agent.archivedAt) {
      state.observed.delete(agentId);
      state.explicitAgentIds.delete(agentId);
      continue;
    }
    if (!openAgentIds.has(agentId) || state.observed.has(agentId)) continue;
    state.observed.add(agentId);

    const value = agent.labels[input.label];
    // An explicit reopen must queue behind a close from another page, even if
    // this page's last snapshot still says the tab is open.
    if (value === "true" && !state.explicitAgentIds.has(agentId)) continue;
    // Passive hydration respects durable close intent. A new tab instance or explicit reveal
    // has already marked the agent explicit, so only that reopen can publish true over a
    // false label.
    if (value === "false" && !state.explicitAgentIds.has(agentId)) continue;
    toPublish.push(agentId);
  }
  return toPublish;
}

function pruneObservationState(
  state: OpenAgentTabLabelState,
  tabAgentIds: ReadonlySet<string>,
): void {
  for (const agentId of state.observed) {
    if (!tabAgentIds.has(agentId)) state.observed.delete(agentId);
  }
  for (const agentId of state.explicitAgentIds) {
    if (!tabAgentIds.has(agentId)) state.explicitAgentIds.delete(agentId);
  }
}

/**
 * Returns the agents whose open label should be written now. An agent is published once per open
 * lifetime, except when a new tab instance or an explicit reveal proves a reopen after a durable
 * close.
 */
export function observeOpenAgentTabs(input: ObserveOpenAgentTabsInput): string[] {
  const { state } = input;
  const presentTabIds = new Set(input.tabs.map((tab) => tab.tabId));
  consumeReveal(input);
  trackTabInstances(input, presentTabIds);

  const openAgentIds = new Set(input.tabs.flatMap((tab) => (tab.closing ? [] : [tab.agentId])));
  const tabAgentIds = new Set(input.tabs.map((tab) => tab.agentId));
  const toPublish = collectAgentIdsToPublish(input, openAgentIds, tabAgentIds);
  pruneObservationState(state, tabAgentIds);
  state.initialized = true;
  return toPublish;
}

const writes = new Map<string, Promise<void>>();

// A close must follow even an unacknowledged open for the same browser and agent.
// An earlier failure does not prevent the next user action from recording its intent.
// Same-origin pages can share a client identity. Hold the Web Lock through the daemon ACK.
// The in-process queue covers native clients and browsers without Web Locks.
export async function writeAgentTabLabel(input: {
  client: Pick<DaemonClient, "updateAgent"> & Partial<Pick<DaemonClient, "clientId">>;
  label?: string;
  serverId: string;
  agentId: string;
  open: boolean;
  isCurrent?: () => boolean | Promise<boolean>;
}): Promise<void> {
  const { client, serverId, agentId, open } = input;
  const label = input.label ?? (client.clientId ? getOpenAgentTabLabel(client.clientId) : null);
  if (!label) return Promise.reject(new Error("Client identity is not available"));
  const key = JSON.stringify([serverId, agentId, label]);
  const write = async () => {
    if (!input.isCurrent || (await input.isCurrent())) {
      await client.updateAgent(agentId, { labels: { [label]: String(open) } });
    }
  };
  if (typeof navigator !== "undefined" && navigator.locks) {
    return await navigator.locks.request(`paseo:open-tab:${key}`, write);
  }
  const previous = writes.get(key);
  const pending = previous ? previous.then(write, write) : write();
  writes.set(key, pending);
  return pending.finally(() => {
    if (writes.get(key) === pending) writes.delete(key);
  });
}

interface OpenTabAgentSource {
  sessions: Record<
    string,
    { agents: ReadonlyMap<string, Agent>; agentDetails: ReadonlyMap<string, Agent> } | undefined
  >;
}

/**
 * The agents behind the given open tabs, in tab order. Compared element by element, this changes
 * only when one of those agents changes, not on updates to other agents on the host.
 */
export function selectOpenTabAgents(
  state: OpenTabAgentSource,
  input: { serverId: string; agentIds: readonly string[] },
): (Agent | null)[] {
  const session = state.sessions[input.serverId];
  return input.agentIds.map(
    (agentId) => session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null,
  );
}
