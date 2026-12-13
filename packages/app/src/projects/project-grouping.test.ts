import { beforeEach, describe, expect, it, vi } from "vitest";
import { listAppProjectGroupingProjects, runAppProjectGrouping } from "./project-grouping";

const runtime = vi.hoisted(() => ({
  snapshot: null as { connectionStatus: string } | null,
  client: null as unknown,
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getSnapshot: () => runtime.snapshot,
    getClient: () => runtime.client,
  }),
  isHostRuntimeConnected: (snapshot: { connectionStatus?: string } | null) =>
    snapshot?.connectionStatus === "online",
}));

const GROUP = "lpg_11111111-1111-4111-8111-111111111111";

interface FakeClient {
  getLastServerInfoMessage: () => {
    serverId: string;
    features: { logicalProjectGroups: boolean };
  } | null;
  listProjects: ReturnType<typeof vi.fn>;
  setProjectGrouping: ReturnType<typeof vi.fn>;
}

function fakeClient(input: {
  helloServerId?: string;
  feature?: boolean;
  onList?: () => void;
}): FakeClient {
  const client: FakeClient = {
    getLastServerInfoMessage: () => ({
      serverId: input.helloServerId ?? "srv-a",
      features: { logicalProjectGroups: input.feature ?? true },
    }),
    listProjects: vi.fn(async () => {
      input.onList?.();
      return {
        projects: [
          {
            projectId: "prj-a",
            projectDisplayName: "Project A",
            projectCustomName: null,
            projectRootPath: "/repos/a",
            projectKind: "non_git" as const,
            logicalGroupId: null,
            logicalGroupRevision: 0,
          },
        ],
      };
    }),
    setProjectGrouping: vi.fn(async (_input: unknown) => ({
      status: "applied" as const,
      logicalGroupId: GROUP,
      revision: 1,
    })),
  };
  return client;
}

function online(client: FakeClient, connectionStatus = "online") {
  runtime.snapshot = { connectionStatus };
  runtime.client = client;
  return client;
}

beforeEach(() => {
  runtime.snapshot = null;
  runtime.client = null;
});

describe("project grouping client binding", () => {
  it("classifies an offline host as unavailable without using its stale client", async () => {
    const client = online(fakeClient({}), "offline");

    await expect(listAppProjectGroupingProjects("srv-a")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(client.listProjects).not.toHaveBeenCalled();
  });

  it("rejects a client whose last hello is for another host", async () => {
    const client = online(fakeClient({ helloServerId: "srv-b" }));

    await expect(listAppProjectGroupingProjects("srv-a")).rejects.toMatchObject({
      code: "failed",
    });
    expect(client.listProjects).not.toHaveBeenCalled();
  });

  it("treats a missing hello as unavailable rather than legacy", async () => {
    const client = online(fakeClient({}));
    client.getLastServerInfoMessage = () => null;

    await expect(listAppProjectGroupingProjects("srv-a")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(client.listProjects).not.toHaveBeenCalled();
  });

  it("uses the matching online client for the project list", async () => {
    const client = online(fakeClient({}));

    await expect(listAppProjectGroupingProjects("srv-a")).resolves.toMatchObject({
      supported: true,
      projects: [{ projectId: "prj-a", projectRootPath: "/repos/a" }],
    });
    expect(client.listProjects).toHaveBeenCalledTimes(1);
  });

  it("does not write when the responder changes after the list", async () => {
    let helloServerId = "srv-a";
    const client = online(fakeClient({}));
    client.getLastServerInfoMessage = () => ({
      serverId: helloServerId,
      features: { logicalProjectGroups: true },
    });
    client.listProjects.mockImplementation(async () => {
      helloServerId = "srv-b";
      return {
        projects: [
          {
            projectId: "prj-a",
            projectDisplayName: "Project A",
            projectCustomName: null,
            projectRootPath: "/repos/a",
            projectKind: "non_git" as const,
            logicalGroupId: null,
            logicalGroupRevision: 0,
          },
        ],
      };
    });

    const result = await runAppProjectGrouping({
      action: "link",
      logicalGroupId: GROUP,
      operationId: "pgo_operation",
      members: [{ serverId: "srv-a", projectId: "prj-a", expectedRevision: 0 }],
    });

    expect(result.results).toEqual([
      expect.objectContaining({
        serverId: "srv-a",
        projectId: "prj-a",
        status: "failed",
      }),
    ]);
    expect(client.setProjectGrouping).not.toHaveBeenCalled();
  });
});
