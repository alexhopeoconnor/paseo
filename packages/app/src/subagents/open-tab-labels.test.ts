import { describe, expect, it, vi } from "vitest";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import { shallow } from "zustand/shallow";
import { observeOpenAgentTabs, selectOpenTabAgents, writeAgentTabLabel } from "./open-tab-labels";

const label = getOpenAgentTabLabel("client-1");

function agent(input: { id: string; parentAgentId?: string | null; open?: boolean }): Agent {
  return {
    id: input.id,
    parentAgentId: input.parentAgentId ?? null,
    labels: input.open !== undefined ? { [label]: String(input.open) } : {},
  } as Agent;
}

describe("open agent tab labels", () => {
  it("publishes each open once and respects a close on another page until manually reopened", () => {
    const observed = new Set<string>();
    const child = agent({ id: "child", parentAgentId: "parent" });
    const marked = agent({ id: "marked", parentAgentId: "parent", open: true });
    const root = agent({ id: "root" });
    const archived = { ...child, id: "archived", archivedAt: new Date() };
    const observe = (agents: Agent[]) =>
      observeOpenAgentTabs({ agentIds: agents.map((entry) => entry.id), agents, label, observed });
    expect(observe([root, child, marked, archived])).toEqual(["child"]);
    expect(
      observeOpenAgentTabs({
        agentIds: ["child", "marked"],
        agents: [null, null],
        label,
        observed,
      }),
    ).toEqual([]);
    const closed = { ...child, labels: { [label]: "false" } };
    expect(observe([closed, { ...marked, labels: {} }])).toEqual([]);
    expect(observe([])).toEqual([]);
    expect(observe([closed])).toEqual(["child"]);
  });

  it("orders close after an outstanding open and rechecks queued opens before sending", async () => {
    let finishOpen!: () => void;
    const client = {
      clientId: "client-1",
      updateAgent: vi
        .fn(async () => {})
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishOpen = resolve;
            }),
        ),
    };
    const target = { client, agentId: "child", serverId: "server" };
    const opening = writeAgentTabLabel({ ...target, open: true });
    const closing = writeAgentTabLabel({ ...target, open: false });
    let stillOpen = true;
    const stale = writeAgentTabLabel({ ...target, open: true, isCurrent: () => stillOpen });
    expect(client.updateAgent.mock.calls).toEqual([["child", { labels: { [label]: "true" } }]]);
    stillOpen = false;
    finishOpen();
    await Promise.all([opening, closing, stale]);
    expect(client.updateAgent.mock.calls).toEqual([
      ["child", { labels: { [label]: "true" } }],
      ["child", { labels: { [label]: "false" } }],
    ]);
  });

  it("keeps distinct browser labels independent and can close after a failed open", async () => {
    let failOpen!: (error: Error) => void;
    const client = {
      clientId: "client-1",
      updateAgent: vi
        .fn(async () => {})
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              failOpen = reject;
            }),
        ),
    };
    const other = { clientId: "client-2", updateAgent: vi.fn(async () => {}) };
    const target = { agentId: "child", serverId: "server" };
    const failed = writeAgentTabLabel({ ...target, client, open: true });
    const close = writeAgentTabLabel({ ...target, client, open: false });
    await writeAgentTabLabel({ ...target, client: other, open: true });
    expect(other.updateAgent).toHaveBeenCalledWith("child", {
      labels: { [getOpenAgentTabLabel("client-2")]: "true" },
    });
    failOpen(new Error("disconnected"));
    await expect(failed).rejects.toThrow("disconnected");
    await close;
    expect(client.updateAgent).toHaveBeenLastCalledWith("child", { labels: { [label]: "false" } });
  });
});

describe("selectOpenTabAgents", () => {
  function stateWith(agents: Agent[]) {
    return {
      sessions: {
        srv: { agents: new Map(agents.map((entry) => [entry.id, entry])), agentDetails: new Map() },
      },
    };
  }

  it("stays equal when only an agent without an open tab changes", () => {
    const open = agent({ id: "open" });
    const before = selectOpenTabAgents(stateWith([open, agent({ id: "elsewhere" })]), {
      serverId: "srv",
      agentIds: ["open"],
    });
    const after = selectOpenTabAgents(stateWith([open, agent({ id: "elsewhere" })]), {
      serverId: "srv",
      agentIds: ["open"],
    });

    expect(shallow(before, after)).toBe(true);
  });

  it("changes when an agent with an open tab changes", () => {
    const elsewhere = agent({ id: "elsewhere" });
    const before = selectOpenTabAgents(stateWith([agent({ id: "open" }), elsewhere]), {
      serverId: "srv",
      agentIds: ["open"],
    });
    const after = selectOpenTabAgents(stateWith([agent({ id: "open" }), elsewhere]), {
      serverId: "srv",
      agentIds: ["open"],
    });

    expect(shallow(before, after)).toBe(false);
  });

  it("falls back to agent details and returns null for unknown agents", () => {
    const detail = agent({ id: "detail" });
    const state = {
      sessions: {
        srv: { agents: new Map<string, Agent>(), agentDetails: new Map([["detail", detail]]) },
      },
    };

    expect(
      selectOpenTabAgents(state, { serverId: "srv", agentIds: ["detail", "missing"] }),
    ).toEqual([detail, null]);
  });
});
