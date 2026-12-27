import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import {
  archiveAgent,
  refreshArchiveStatus,
  isArchiveReconciliationUncertain,
  isAgentArchiving,
  selectPendingArchiveAgentIds,
  toArchiveKey,
} from "./use-archive-agent";

describe("useArchiveAgent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    seedSessionHosts([]);
  });
  beforeEach(() => {
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts(["server-a"]);
  });

  it("tracks pending archive state through HostRuntimeStore", () => {
    const runtime = getHostRuntimeStore();

    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(false);

    runtime.setAgentArchiveDesired("server-a", "agent-1", "archived");

    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(true);
    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-2",
      }),
    ).toBe(false);

    runtime.setAgentArchiveDesired("server-a", "agent-1", "active", { immediate: true });

    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(false);
  });

  it("selects pending archive ids for a single server", () => {
    const pendingIds = selectPendingArchiveAgentIds(
      new Set(["server-a:agent-1", "server-a:agent-2", "server-b:agent-3"]),
      "server-a",
    );

    expect(Array.from(pendingIds)).toEqual(["agent-1", "agent-2"]);
  });

  it("formats archive keys cleanly and ignores empty segments", () => {
    expect(toArchiveKey({ serverId: "srv", agentId: "a1" })).toBe("srv:a1");
    expect(toArchiveKey({ serverId: " ", agentId: "a1" })).toBe("");
    expect(toArchiveKey({ serverId: "srv", agentId: "" })).toBe("");
  });
});

it("keeps failed native archive settlement uncertain until a confirmed refresh or successful archive", async () => {
  const runtime = getHostRuntimeStore(),
    target = { serverId: "server-a", agentId: "uncertain-archive" };
  const failure = new Error("Archive response lost");
  const desired = vi
    .spyOn(runtime, "setAgentArchiveDesired")
    .mockImplementation((_server, _agent, _state, options) => {
      options?.onError?.(failure);
      return 1;
    });
  vi.spyOn(runtime, "whenAgentArchiveSettled").mockResolvedValue();
  await expect(archiveAgent(target)).rejects.toBe(failure);
  expect(isArchiveReconciliationUncertain(target)).toBe(true);
  vi.spyOn(runtime, "getClient").mockReturnValue(null);
  await expect(refreshArchiveStatus(target)).rejects.toThrow("disconnected");
  expect(isArchiveReconciliationUncertain(target)).toBe(true);
  desired.mockImplementation(() => 2);
  await archiveAgent(target);
  expect(isArchiveReconciliationUncertain(target)).toBe(false);
  vi.restoreAllMocks();
});
