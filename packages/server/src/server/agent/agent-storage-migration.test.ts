import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../database/index.js";
import { AgentStorage, agentStorageSchema } from "./agent-storage.js";

const logger = createTestLogger();
const record = (id: string) => ({
  id,
  provider: "codex",
  cwd: "/synthetic/project",
  labels: {},
  metadata: {},
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  lastStatus: "idle" as const,
});

function open(home: string) {
  const database = openDaemonDatabase({
    path: path.join(home, "paseo.db"),
    modules: [agentStorageSchema],
    logger,
  });
  return { database, storage: new AgentStorage(path.join(home, "agents"), logger, { database }) };
}

test("malformed legacy identities block intake without deleting either source or committing a partial owner set", async () => {
  const home = await createTempDir("agent-strict-intake-");
  const legacy = path.join(home, "agents");
  await mkdir(legacy);
  await writeFile(path.join(legacy, "a.json"), JSON.stringify(record("a")));
  await writeFile(path.join(legacy, "b.json"), "{incomplete");
  const first = open(home);
  try {
    await expect(first.storage.initialize()).rejects.toThrow("Cannot import agent record");
    expect(
      first.database.read((sql) => sql.get<{ n: number }>("SELECT count(*) AS n FROM agents"))?.n,
    ).toBe(0);
    expect(await readFile(path.join(legacy, "b.json"), "utf8")).toBe("{incomplete");
  } finally {
    first.database.close();
  }
  await writeFile(path.join(legacy, "b.json"), JSON.stringify(record("b")));
  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = open(home);
    try {
      expect((await reopened.storage.listAll()).map((r) => r.id).sort()).toEqual(["a", "b"]);
    } finally {
      reopened.database.close();
    }
  }
});

test("a missing database cannot turn retired legacy evidence into an empty home", async () => {
  const home = await createTempDir("agent-missing-database-");
  const legacy = path.join(home, "agents");
  await mkdir(legacy);
  await writeFile(path.join(legacy, "a.json"), JSON.stringify(record("a")));
  const first = open(home);
  try {
    await first.storage.initialize();
  } finally {
    first.database.close();
  }
  await rm(path.join(home, "paseo.db"));
  const missing = open(home);
  try {
    await expect(missing.storage.initialize()).rejects.toThrow(
      "backup exists without its database import marker",
    );
    expect(JSON.parse(await readFile(path.join(`${legacy}.migrated`, "a.json"), "utf8"))).toEqual(
      record("a"),
    );
  } finally {
    missing.database.close();
  }
});

test("parent lookup includes archived and trimmed legacy labels across a real database reopen", async () => {
  const home = await createTempDir("agent-parent-index-");
  const first = open(home);
  try {
    await first.storage.upsert({
      ...record("child"),
      archivedAt: "2026-12-02T00:00:00Z",
      labels: { "paseo.parent-agent-id": " \tparent\u00a0" },
    });
  } finally {
    first.database.close();
  }
  const reopened = open(home);
  try {
    expect(await reopened.storage.hasChildren("parent")).toBe(true);
    expect(await reopened.storage.hasChildren("unrelated")).toBe(false);
    await reopened.storage.remove("child");
    expect(await reopened.storage.hasChildren("parent")).toBe(false);
  } finally {
    reopened.database.close();
  }
});
