import { runProjectGrouping, type ProjectGroupingAdapter } from "@getpaseo/client/project-grouping";
import { readFileSync, writeFileSync } from "node:fs";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";

import { ProjectGroupingInputError } from "./project-grouping-store.js";
import { createPersistedProjectRecord, FileBackedProjectRegistry } from "./workspace-registry.js";
import type { PersistedProjectRecord } from "./workspace-registry.js";

const GROUP_ONE = "lpg_11111111-1111-4111-8111-111111111111";
const GROUP_TWO = "lpg_22222222-2222-4222-8222-222222222222";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirSync(dir);
});

async function createRegistry(): Promise<{
  registry: FileBackedProjectRegistry;
  dir: string;
}> {
  const dir = createTempDirSync("paseo-project-grouping-", { cleanup: "manual" });
  tempDirs.push(dir);
  const registry = new FileBackedProjectRegistry(
    join(dir, "projects.json"),
    pino({ level: "silent" }),
    { projectGroupingFilePath: join(dir, "project-groups.json") },
  );
  await registry.initialize();
  return { registry, dir };
}

function project(
  projectId: string,
  options?: Partial<Parameters<typeof createPersistedProjectRecord>[0]>,
): PersistedProjectRecord {
  return createPersistedProjectRecord({
    projectId,
    rootPath: `/tmp/${projectId}`,
    kind: "non_git",
    displayName: projectId,
    projectKey: `remote:${projectId}`,
    createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
    ...options,
  });
}

function mutation(projectId: string, overrides?: Record<string, unknown>) {
  return {
    projectId,
    logicalGroupId: GROUP_ONE,
    expectedRevision: 0,
    operationId: `op-${projectId}`,
    mutationId: `op-${projectId}:${projectId}`,
    operationFingerprint: `fingerprint:${projectId}`,
    timestamp: "2026-12-13T00:00:01.000Z",
    ...overrides,
  } as Parameters<FileBackedProjectRegistry["setProjectGrouping"]>[0];
}

function unlinkMutation(projectId: string, overrides?: Record<string, unknown>) {
  return mutation(projectId, {
    logicalGroupId: null,
    expectedLogicalGroupId: GROUP_ONE,
    ...overrides,
  });
}

describe("FileBackedProjectGroupingStore", () => {
  test("applies a link, writes only the sidecar and replays the exact receipt", async () => {
    const { registry, dir } = await createRegistry();
    await registry.upsert(project("p1"));
    const projectsBeforeGrouping = readFileSync(join(dir, "projects.json"), "utf8");

    const applied = await registry.setProjectGrouping(mutation("p1"));
    expect(applied).toEqual({ status: "applied", logicalGroupId: GROUP_ONE, revision: 1 });

    const stored = await registry.get("p1");
    expect(stored).not.toHaveProperty("logicalGroupId");
    expect(stored).not.toHaveProperty("logicalGroupRevision");
    expect(await registry.getProjectGrouping("p1")).toEqual({
      logicalGroupId: GROUP_ONE,
      logicalGroupRevision: 1,
    });

    expect(readFileSync(join(dir, "projects.json"), "utf8")).toBe(projectsBeforeGrouping);
    const projectsFile = JSON.parse(projectsBeforeGrouping) as Array<Record<string, unknown>>;
    expect(projectsFile).toHaveLength(1);
    expect(projectsFile[0]).not.toHaveProperty("logicalGroupId");
    expect(projectsFile[0]).not.toHaveProperty("logicalGroupingReceipts");

    const sidecar = JSON.parse(readFileSync(join(dir, "project-groups.json"), "utf8")) as {
      version: number;
      projects: Record<string, { logicalGroupId: string | null; revision: number }>;
      operations: Array<Record<string, unknown>>;
    };
    expect(sidecar.version).toBe(1);
    expect(sidecar.projects.p1).toEqual({ logicalGroupId: GROUP_ONE, revision: 1 });
    expect(sidecar.operations).toEqual([
      {
        operationId: "op-p1",
        mutationId: "op-p1:p1",
        operationFingerprint: "fingerprint:p1",
        projectId: "p1",
        logicalGroupId: GROUP_ONE,
        expectedRevision: 0,
        revision: 1,
        at: "2026-12-13T00:00:01.000Z",
      },
    ]);

    const replay = await registry.setProjectGrouping(mutation("p1", { expectedRevision: 0 }));
    expect(replay).toEqual({ status: "applied", logicalGroupId: GROUP_ONE, revision: 1 });
    const afterReplay = JSON.parse(readFileSync(join(dir, "project-groups.json"), "utf8")) as {
      operations: unknown[];
    };
    expect(afterReplay.operations).toHaveLength(1);
  });

  test("rejects mismatched replay and operation reuse across projects", async () => {
    const { registry } = await createRegistry();
    await registry.upsert(project("p1"));
    await registry.upsert(project("p2"));
    await registry.setProjectGrouping(mutation("p1"));

    expect(
      await registry.setProjectGrouping(
        mutation("p1", { operationFingerprint: "fingerprint:other" }),
      ),
    ).toEqual({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 1 });

    expect(
      await registry.setProjectGrouping(
        mutation("p1", {
          mutationId: "op-p1:other-member",
          expectedRevision: 1,
        }),
      ),
    ).toEqual({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 1 });

    // The operation already belongs to p1. Reusing it for another project is
    // not a second member on this host.
    expect(
      await registry.setProjectGrouping(
        mutation("p2", {
          operationId: "op-p1",
          mutationId: "op-p1:p2",
          operationFingerprint: "fingerprint:p2",
        }),
      ),
    ).toEqual({ status: "conflict", logicalGroupId: null, revision: 0 });
    expect(await registry.getProjectGrouping("p2")).toBeNull();
  });

  test("unlink requires the source group and advances the revision", async () => {
    const { registry } = await createRegistry();
    await registry.upsert(project("p1"));
    await registry.setProjectGrouping(mutation("p1"));

    await expect(
      registry.setProjectGrouping(
        unlinkMutation("p1", {
          expectedLogicalGroupId: undefined,
          expectedRevision: 1,
          operationId: "op-unlink",
          mutationId: "op-unlink:p1",
          operationFingerprint: "fingerprint:unlink",
        }),
      ),
    ).rejects.toBeInstanceOf(ProjectGroupingInputError);

    expect(
      await registry.setProjectGrouping(
        unlinkMutation("p1", {
          expectedLogicalGroupId: GROUP_TWO,
          expectedRevision: 1,
          operationId: "op-wrong-group",
          mutationId: "op-wrong-group:p1",
          operationFingerprint: "fingerprint:wrong-group",
        }),
      ),
    ).toEqual({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 1 });

    expect(
      await registry.setProjectGrouping(
        unlinkMutation("p1", {
          expectedRevision: 1,
          operationId: "op-unlink",
          mutationId: "op-unlink:p1",
          operationFingerprint: "fingerprint:unlink",
        }),
      ),
    ).toEqual({ status: "applied", logicalGroupId: null, revision: 2 });
    expect(await registry.getProjectGrouping("p1")).toEqual({
      logicalGroupId: null,
      logicalGroupRevision: 2,
    });

    expect(
      await registry.setProjectGrouping(
        unlinkMutation("p1", {
          expectedRevision: 1,
          operationId: "op-unlink",
          mutationId: "op-unlink:p1",
          operationFingerprint: "fingerprint:unlink",
        }),
      ),
    ).toEqual({ status: "applied", logicalGroupId: null, revision: 2 });

    // Already unlinked is a verified repeat, not a new revision.
    expect(
      await registry.setProjectGrouping(
        mutation("p1", {
          logicalGroupId: null,
          expectedLogicalGroupId: null,
          expectedRevision: 2,
          operationId: "op-unlink-again",
          mutationId: "op-unlink-again:p1",
          operationFingerprint: "fingerprint:unlink-again",
        }),
      ),
    ).toEqual({ status: "applied", logicalGroupId: null, revision: 2 });
    expect((await registry.getProjectGrouping("p1"))?.logicalGroupRevision).toBe(2);
  });

  test("binds a matching-state no-op to an exact receipt without bumping the revision", async () => {
    const { registry, dir } = await createRegistry();
    await registry.upsert(project("p1"));
    await registry.setProjectGrouping(mutation("p1"));

    const noop = mutation("p1", {
      expectedRevision: 1,
      operationId: "op-noop",
      mutationId: "op-noop:p1",
      operationFingerprint: "fingerprint:noop",
    });
    expect(await registry.setProjectGrouping(noop)).toEqual({
      status: "applied",
      logicalGroupId: GROUP_ONE,
      revision: 1,
    });

    interface Sidecar {
      projects: Record<string, { logicalGroupId: string | null; revision: number }>;
      operations: Array<{ mutationId: string; revision: number }>;
    }
    const readSidecar = () =>
      JSON.parse(readFileSync(join(dir, "project-groups.json"), "utf8")) as Sidecar;
    expect(readSidecar().projects.p1).toEqual({
      logicalGroupId: GROUP_ONE,
      revision: 1,
    });
    expect(readSidecar().operations).toHaveLength(2);
    expect(readSidecar().operations.at(-1)).toMatchObject({
      mutationId: "op-noop:p1",
      revision: 1,
    });

    // Exact replay returns the stored no-op and does not append again.
    expect(await registry.setProjectGrouping(noop)).toEqual({
      status: "applied",
      logicalGroupId: GROUP_ONE,
      revision: 1,
    });
    expect(readSidecar().operations).toHaveLength(2);

    // Reused ids with changed content are not a replay.
    expect(
      await registry.setProjectGrouping({ ...noop, operationFingerprint: "fingerprint:changed" }),
    ).toEqual({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 1 });
    expect(readSidecar().operations).toHaveLength(2);

    // A fresh matching-state operation with a stale revision is rejected.
    expect(
      await registry.setProjectGrouping(
        mutation("p1", {
          expectedRevision: 0,
          operationId: "op-stale-noop",
          mutationId: "op-stale-noop:p1",
          operationFingerprint: "fingerprint:stale-noop",
        }),
      ),
    ).toEqual({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 1 });
    expect(readSidecar().operations).toHaveLength(2);

    // A checked fresh no-op records its own receipt at the same revision.
    expect(
      await registry.setProjectGrouping(
        mutation("p1", {
          expectedRevision: 1,
          operationId: "op-fresh-noop",
          mutationId: "op-fresh-noop:p1",
          operationFingerprint: "fingerprint:fresh-noop",
        }),
      ),
    ).toEqual({ status: "applied", logicalGroupId: GROUP_ONE, revision: 1 });
    expect(readSidecar().projects.p1?.revision).toBe(1);
    expect(readSidecar().operations).toHaveLength(3);
  });

  test("permits one active member per group and never moves a linked project", async () => {
    const { registry } = await createRegistry();
    await registry.upsert(project("p1"));
    await registry.upsert(project("p2"));

    await registry.setProjectGrouping(mutation("p1"));
    expect(await registry.setProjectGrouping(mutation("p2"))).toEqual({
      status: "conflict",
      logicalGroupId: null,
      revision: 0,
    });
    expect(await registry.getProjectGrouping("p2")).toBeNull();

    expect(
      await registry.setProjectGrouping(
        mutation("p2", {
          logicalGroupId: GROUP_TWO,
          operationId: "op-p2-two",
          mutationId: "op-p2-two:p2",
          operationFingerprint: "fingerprint:p2-two",
        }),
      ),
    ).toEqual({ status: "applied", logicalGroupId: GROUP_TWO, revision: 1 });

    expect(
      await registry.setProjectGrouping(
        mutation("p1", {
          logicalGroupId: GROUP_TWO,
          expectedRevision: 1,
          operationId: "op-p1-steal",
          mutationId: "op-p1-steal:p1",
          operationFingerprint: "fingerprint:p1-steal",
        }),
      ),
    ).toEqual({ status: "conflict", logicalGroupId: GROUP_ONE, revision: 1 });
  });

  test("serializes concurrent link pairs so one wins", async () => {
    const { registry } = await createRegistry();
    await registry.upsert(project("p1"));
    await registry.upsert(project("p2"));

    const [first, second] = await Promise.all([
      registry.setProjectGrouping(mutation("p1")),
      registry.setProjectGrouping(mutation("p2")),
    ]);
    expect([first.status, second.status].sort()).toEqual(["applied", "conflict"]);
    const grouping = await registry.listProjectGrouping();
    expect(
      [...grouping.values()].filter((entry) => entry.logicalGroupId === GROUP_ONE),
    ).toHaveLength(1);
  });

  test("returns not_found for missing or archived projects and rejects damaged input", async () => {
    const { registry } = await createRegistry();
    await registry.upsert(project("archived", { archivedAt: "2026-12-13T00:00:00.000Z" }));

    expect(await registry.setProjectGrouping(mutation("missing"))).toEqual({
      status: "not_found",
      logicalGroupId: null,
      revision: 0,
    });
    expect(await registry.setProjectGrouping(mutation("archived"))).toEqual({
      status: "not_found",
      logicalGroupId: null,
      revision: 0,
    });

    await registry.upsert(project("p1"));
    await expect(
      registry.setProjectGrouping(mutation("p1", { logicalGroupId: "group:one" })),
    ).rejects.toThrow();
    expect(await registry.getProjectGrouping("p1")).toBeNull();
  });

  test("retains sidecar membership across old projects.json rewrites and reconciliation", async () => {
    const { registry, dir } = await createRegistry();
    await registry.upsert(project("p1"));
    await registry.setProjectGrouping(mutation("p1"));

    // An older daemon rewrites projects.json and may even carry stale grouping
    // fields there. The sidecar remains authoritative.
    writeFileSync(
      join(dir, "projects.json"),
      JSON.stringify(
        [
          {
            ...project("p1"),
            displayName: "rewritten by old daemon",
            logicalGroupId: GROUP_TWO,
            logicalGroupRevision: 99,
            logicalGroupingReceipts: [],
          },
        ],
        null,
        2,
      ),
    );

    const reopened = new FileBackedProjectRegistry(
      join(dir, "projects.json"),
      pino({ level: "silent" }),
      { projectGroupingFilePath: join(dir, "project-groups.json") },
    );
    await reopened.initialize();

    expect((await reopened.get("p1"))?.displayName).toBe("rewritten by old daemon");
    expect(await reopened.getProjectGrouping("p1")).toEqual({
      logicalGroupId: GROUP_ONE,
      logicalGroupRevision: 1,
    });

    const reconciled = await reopened.update("p1", (record) => ({
      ...record,
      displayName: "reconciled",
      updatedAt: "2026-12-13T00:10:00.000Z",
    }));
    expect(reconciled?.displayName).toBe("reconciled");
    expect(await reopened.getProjectGrouping("p1")).toEqual({
      logicalGroupId: GROUP_ONE,
      logicalGroupRevision: 1,
    });
  });

  test("preserves damaged sidecar bytes and refuses to overwrite them", async () => {
    const { registry, dir } = await createRegistry();
    const sidecarPath = join(dir, "project-groups.json");
    const damaged = '{"version":1,"projects":{"p1":';
    writeFileSync(sidecarPath, damaged);

    const damagedRegistry = new FileBackedProjectRegistry(
      join(dir, "projects.json"),
      pino({ level: "silent" }),
      { projectGroupingFilePath: sidecarPath },
    );
    await damagedRegistry.initialize();
    await damagedRegistry.upsert(project("p1"));

    await expect(damagedRegistry.getProjectGrouping("p1")).rejects.toThrow(/damaged/);
    await expect(damagedRegistry.listProjectGrouping()).rejects.toThrow(/damaged/);
    await expect(damagedRegistry.setProjectGrouping(mutation("p1"))).rejects.toThrow(/damaged/);
    expect(readFileSync(sidecarPath, "utf8")).toBe(damaged);

    // The original registry still owns a valid empty sidecar in this process.
    expect(await registry.listProjectGrouping()).toEqual(new Map());
  });

  test("shared workflow and sidecar agree on replay, reuse and stale no-ops", async () => {
    const { registry } = await createRegistry();
    await registry.upsert(project("p1"));
    const adapter: ProjectGroupingAdapter = {
      async listProjects() {
        const [active, grouping] = await Promise.all([
          registry.list(),
          registry.listProjectGrouping(),
        ]);
        return {
          supported: true,
          projects: active
            .filter((candidate) => !candidate.archivedAt)
            .map((candidate) => {
              const current = grouping.get(candidate.projectId);
              return {
                projectId: candidate.projectId,
                logicalGroupId: current?.logicalGroupId ?? null,
                logicalGroupRevision: current?.logicalGroupRevision ?? 0,
              };
            }),
        };
      },
      setProjectGrouping(_serverId, input) {
        return registry.setProjectGrouping(input);
      },
    };
    const input = {
      action: "link" as const,
      logicalGroupId: GROUP_ONE,
      operationId: "operation-integrated",
      members: [{ serverId: "srv_local", projectId: "p1", expectedRevision: 0 }],
    };

    expect((await runProjectGrouping(input, adapter)).results).toEqual([
      { serverId: "srv_local", projectId: "p1", status: "confirmed" },
    ]);
    expect((await registry.getProjectGrouping("p1"))?.logicalGroupRevision).toBe(1);

    // A matching-state retry reaches the authority and replays its receipt.
    expect((await runProjectGrouping(input, adapter)).results).toEqual([
      { serverId: "srv_local", projectId: "p1", status: "confirmed" },
    ]);
    expect((await registry.getProjectGrouping("p1"))?.logicalGroupRevision).toBe(1);

    // Reusing the operation with changed content is not a replay.
    expect(
      (
        await runProjectGrouping(
          {
            ...input,
            members: [{ ...input.members[0]!, expectedRevision: 99 }],
          },
          adapter,
        )
      ).results[0]?.status,
    ).toBe("conflict");

    // A new operation at the target with a stale revision is rejected.
    expect(
      (
        await runProjectGrouping(
          {
            ...input,
            operationId: "operation-stale",
          },
          adapter,
        )
      ).results[0]?.status,
    ).toBe("conflict");

    // A checked fresh no-op is accepted and keeps the revision.
    expect(
      (
        await runProjectGrouping(
          {
            ...input,
            operationId: "operation-fresh-noop",
            members: [{ ...input.members[0]!, expectedRevision: 1 }],
          },
          adapter,
        )
      ).results[0]?.status,
    ).toBe("confirmed");
    expect((await registry.getProjectGrouping("p1"))?.logicalGroupRevision).toBe(1);
  });

  test("bounds receipts while keeping the newest operation", async () => {
    const { registry, dir } = await createRegistry();
    await registry.upsert(project("p1"));

    let revision = 0;
    for (let index = 0; index < 65; index += 1) {
      const unlink = index % 2 === 1;
      const result = await registry.setProjectGrouping(
        mutation("p1", {
          logicalGroupId: unlink ? null : GROUP_ONE,
          ...(unlink ? { expectedLogicalGroupId: GROUP_ONE } : {}),
          expectedRevision: revision,
          operationId: `op-bound-${index}`,
          mutationId: `op-bound-${index}:p1`,
          operationFingerprint: `fingerprint:bound:${index}`,
        }),
      );
      expect(result.status).toBe("applied");
      revision = result.revision;
    }

    const sidecar = JSON.parse(readFileSync(join(dir, "project-groups.json"), "utf8")) as {
      operations: Array<{ operationId: string }>;
      projects: Record<string, { revision: number }>;
    };
    expect(revision).toBe(65);
    expect(sidecar.projects.p1?.revision).toBe(65);
    expect(sidecar.operations).toHaveLength(64);
    expect(sidecar.operations[0]?.operationId).toBe("op-bound-1");
    expect(sidecar.operations.at(-1)?.operationId).toBe("op-bound-64");
  });
});
