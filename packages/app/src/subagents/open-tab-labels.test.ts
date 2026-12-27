import { describe, expect, it, vi } from "vitest";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import { shallow } from "zustand/shallow";
import {
  createOpenAgentTabLabelState,
  observeOpenAgentTabs,
  selectOpenTabAgents,
  writeAgentTabLabel,
  type ObservedAgentTab,
} from "./open-tab-labels";

const label = getOpenAgentTabLabel("client-1");

function agent(input: { id: string; parentAgentId?: string | null; open?: boolean }): Agent {
  return {
    id: input.id,
    parentAgentId: input.parentAgentId ?? null,
    labels: input.open !== undefined ? { [label]: String(input.open) } : {},
  } as Agent;
}

function tab(tabId: string, agentId: string, closing = false): ObservedAgentTab {
  return { tabId, agentId, closing };
}

function agentMap(...agents: Agent[]): ReadonlyMap<string, Agent | null> {
  return new Map(agents.map((entry) => [entry.id, entry]));
}

describe("open agent tab labels", () => {
  it("publishes each open once and ignores roots and archived agents", () => {
    const state = createOpenAgentTabLabelState();
    const child = agent({ id: "child", parentAgentId: "parent" });
    const marked = agent({ id: "marked", parentAgentId: "parent", open: true });
    const root = agent({ id: "root" });
    const archived = { ...child, id: "archived", archivedAt: new Date() };
    const tabs = [
      tab("t1", "child"),
      tab("t2", "root"),
      tab("t3", "marked"),
      tab("t4", "archived"),
    ];
    const agents = agentMap(child, marked, root, archived as Agent);
    const observe = () => observeOpenAgentTabs({ tabs, agents, label, state });

    expect(observe()).toEqual(["child"]);
    expect(observe()).toEqual([]);
  });

  it("does not republish a child closed on another page after a remount", () => {
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const tabs = [tab("agent_child", "child")];
    const agents = agentMap(closed);

    const first = createOpenAgentTabLabelState();
    expect(observeOpenAgentTabs({ tabs, agents, label, state: first })).toEqual([]);

    // A remount starts a new observation; persisted layout must still respect the false label.
    const remounted = createOpenAgentTabLabelState();
    expect(observeOpenAgentTabs({ tabs, agents, label, state: remounted })).toEqual([]);
  });

  it("publishes an unlabelled open after a remount", () => {
    const child = agent({ id: "child", parentAgentId: "parent" });
    const remounted = createOpenAgentTabLabelState();

    expect(
      observeOpenAgentTabs({
        tabs: [tab("agent_child", "child")],
        agents: agentMap(child),
        label,
        state: remounted,
      }),
    ).toEqual(["child"]);
  });

  it("does not republish after another page closes the same client label", () => {
    const state = createOpenAgentTabLabelState();
    const tabs = [tab("agent_child", "child")];
    const observe = (current: Agent) =>
      observeOpenAgentTabs({ tabs, agents: agentMap(current), label, state });

    expect(observe(agent({ id: "child", parentAgentId: "parent" }))).toEqual(["child"]);
    // The write is acknowledged, then another page sharing this client identity closes it.
    expect(observe(agent({ id: "child", parentAgentId: "parent", open: true }))).toEqual([]);
    expect(observe(agent({ id: "child", parentAgentId: "parent", open: false }))).toEqual([]);
  });

  it("two pages sharing a client label do not republish after one closes it", () => {
    const pageA = createOpenAgentTabLabelState();
    const pageB = createOpenAgentTabLabelState();
    const tabs = [tab("agent_child", "child")];
    const open = agent({ id: "child", parentAgentId: "parent" });
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const observe = (state: typeof pageA, current = open) =>
      observeOpenAgentTabs({ tabs, agents: agentMap(current), label, state });

    expect(observe(pageA)).toEqual(["child"]);
    expect(observe(pageB, agent({ id: "child", parentAgentId: "parent", open: true }))).toEqual([]);
    expect(observe(pageB, closed)).toEqual([]);
    expect(observe(pageA, closed)).toEqual([]);

    const remountedA = createOpenAgentTabLabelState();
    expect(observe(remountedA, closed)).toEqual([]);
  });

  it("only a new tab instance reopens a child with a durable close", () => {
    const state = createOpenAgentTabLabelState();
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const observe = (tabs: ObservedAgentTab[], current = closed) =>
      observeOpenAgentTabs({ tabs, agents: agentMap(current), label, state });

    expect(observe([tab("agent_child", "child")])).toEqual([]);
    expect(observe([])).toEqual([]);
    // Stale layout hydration that re-adds the closed instance is still passive.
    expect(observe([tab("agent_child", "child")])).toEqual([]);
    // An explicit reopen creates a new tab instance and owns the transition back to true.
    expect(observe([tab("t2", "child")])).toEqual(["child"]);
    expect(observe([tab("t2", "child")])).toEqual([]);

    // Once marked true, another page's close wins again.
    expect(
      observe([tab("t2", "child")], agent({ id: "child", parentAgentId: "parent", open: true })),
    ).toEqual([]);
    expect(observe([tab("t2", "child")])).toEqual([]);
  });

  it("keeps a cancelled close from republishing over a close sent by another page", () => {
    const state = createOpenAgentTabLabelState();
    const observe = (tabs: ObservedAgentTab[], current: Agent) =>
      observeOpenAgentTabs({ tabs, agents: agentMap(current), label, state });

    expect(
      observe([tab("t1", "child")], agent({ id: "child", parentAgentId: "parent", open: true })),
    ).toEqual([]);
    // Page B writes false while this page's close prompt is open.
    expect(
      observe(
        [tab("t1", "child", true)],
        agent({ id: "child", parentAgentId: "parent", open: false }),
      ),
    ).toEqual([]);
    // The prompt is cancelled; the same tab instance is still open here.
    expect(
      observe([tab("t1", "child")], agent({ id: "child", parentAgentId: "parent", open: false })),
    ).toEqual([]);
  });

  it("retries an explicit reopen after a failed write", () => {
    const state = createOpenAgentTabLabelState();
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const observe = (tabs: ObservedAgentTab[]) =>
      observeOpenAgentTabs({ tabs, agents: agentMap(closed), label, state });

    expect(observe([tab("agent_child", "child")])).toEqual([]);
    expect(observe([])).toEqual([]);
    expect(observe([tab("reopened", "child")])).toEqual(["child"]);
    // The hook clears `observed` on a failed write but keeps the explicit reopen intent.
    state.observed.delete("child");
    expect(observe([tab("reopened", "child")])).toEqual(["child"]);
  });

  it("stops publishing after a successful open write", () => {
    const state = createOpenAgentTabLabelState();
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const observe = (tabs: ObservedAgentTab[]) =>
      observeOpenAgentTabs({ tabs, agents: agentMap(closed), label, state });

    expect(observe([tab("agent_child", "child")])).toEqual([]);
    expect(observe([])).toEqual([]);
    expect(observe([tab("reopened", "child")])).toEqual(["child"]);
    // The hook clears the explicit intent once the write resolves; a later close wins.
    state.explicitAgentIds.delete("child");
    expect(observe([tab("reopened", "child")])).toEqual([]);
  });

  it("treats a navigation-created tab as explicit only on its first observation", () => {
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const agents = agentMap(closed);
    const first = createOpenAgentTabLabelState();
    const reveal = { tabId: "t1" };

    expect(
      observeOpenAgentTabs({
        tabs: [tab("t1", "child")],
        agents,
        label,
        state: first,
        reveal,
      }),
    ).toEqual(["child"]);

    // A remount must not reuse a reveal that was already consumed.
    const remounted = createOpenAgentTabLabelState();
    expect(
      observeOpenAgentTabs({
        tabs: [tab("t1", "child")],
        agents,
        label,
        state: remounted,
        reveal,
      }),
    ).toEqual([]);
    expect(
      observeOpenAgentTabs({
        tabs: [tab("t2", "child")],
        agents,
        label,
        state: remounted,
        reveal: { tabId: "t2" },
      }),
    ).toEqual(["child"]);
  });

  it("reopens a still-visible tab when the user explicitly reveals it", () => {
    const state = createOpenAgentTabLabelState();
    const closed = agent({ id: "child", parentAgentId: "parent", open: false });
    const tabs = [tab("agent_child", "child")];

    expect(observeOpenAgentTabs({ tabs, agents: agentMap(closed), label, state })).toEqual([]);
    expect(
      observeOpenAgentTabs({
        tabs,
        agents: agentMap(closed),
        label,
        state,
        reveal: { tabId: "agent_child" },
      }),
    ).toEqual(["child"]);
  });

  it("publishes an explicit reopen while a prior close has yet to reach the daemon", () => {
    const state = createOpenAgentTabLabelState();
    const agents = agentMap(agent({ id: "child", parentAgentId: "parent", open: true }));
    const input = { state, agents, label, tabs: [tab("agent_child", "child")] };
    expect(observeOpenAgentTabs(input)).toEqual([]);
    const reveal = { tabId: "agent_child" };
    expect(observeOpenAgentTabs({ ...input, reveal })).toEqual(["child"]);
    expect(observeOpenAgentTabs({ ...input, reveal })).toEqual([]);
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

describe("native open-tab label locks", () => {
  it("holds the native lock until acknowledgement and forwards write rejection", async () => {
    const acknowledgement = Promise.withResolvers<void>();
    const client = {
      clientId: "native-lock-client",
      updateAgent: vi.fn(() => acknowledgement.promise),
    };
    const request = vi.fn(async (_name: string, write: () => Promise<void>) => await write());
    vi.stubGlobal("navigator", { locks: { request } });
    try {
      const pending = writeAgentTabLabel({
        client,
        serverId: "host",
        agentId: "child",
        open: false,
      });
      let settled = false;
      void pending.then(
        () => {
          settled = true;
          return true;
        },
        () => {
          settled = true;
          return true;
        },
      );
      await Promise.resolve();
      expect(request).toHaveBeenCalledOnce();
      expect(client.updateAgent).toHaveBeenCalledExactlyOnceWith("child", {
        labels: { [getOpenAgentTabLabel(client.clientId)]: "false" },
      });
      expect(settled).toBe(false);
      const failure = new Error("write was rejected");
      const rejected = expect(pending).rejects.toBe(failure);
      acknowledgement.reject(failure);
      await rejected;
      expect(client.updateAgent).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves native lock failure without dispatching an unlocked fallback", async () => {
    const failure = new Error("lock is unavailable");
    const request = vi.fn().mockRejectedValue(failure);
    const client = { clientId: "failed-native-lock-client", updateAgent: vi.fn(async () => {}) };
    vi.stubGlobal("navigator", { locks: { request } });
    try {
      await expect(
        writeAgentTabLabel({ client, serverId: "host", agentId: "child", open: true }),
      ).rejects.toBe(failure);
      expect(request).toHaveBeenCalledOnce();
      expect(client.updateAgent).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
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
