import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";

// Observe one open per tab lifetime. An update from another page using this browser's
// client ID may close the label while this page still has the old tab on screen.
export function observeOpenAgentTabs(input: {
  agentIds: readonly string[];
  agents: readonly (Agent | null)[];
  label: string;
  observed: Set<string>;
}): string[] {
  const present = new Set(input.agentIds);
  const toPublish: string[] = [];
  for (const agent of input.agents) {
    if (!agent) continue;
    if (!agent.parentAgentId || agent.archivedAt) {
      input.observed.delete(agent.id);
      continue;
    }
    if (input.observed.has(agent.id)) continue;
    input.observed.add(agent.id);
    if (agent.labels[input.label] !== "true") toPublish.push(agent.id);
  }
  for (const agentId of input.observed) {
    if (!present.has(agentId)) input.observed.delete(agentId);
  }
  return toPublish;
}

const writes = new Map<string, Promise<void>>();

// A close must follow even an unacknowledged open for the same browser and agent.
// An earlier failure does not prevent the next user action from recording its intent.
export function writeAgentTabLabel(input: {
  client: Pick<DaemonClient, "updateAgent" | "clientId">;
  serverId: string;
  agentId: string;
  open: boolean;
  isCurrent?: () => boolean;
}): Promise<void> {
  const { client, serverId, agentId, open } = input;
  const label = getOpenAgentTabLabel(client.clientId);
  const key = JSON.stringify([serverId, agentId, label]);
  const write = async () => {
    if (!input.isCurrent || input.isCurrent()) {
      await client.updateAgent(agentId, { labels: { [label]: String(open) } });
    }
  };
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
