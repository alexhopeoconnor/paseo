import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";

import { readLocalCredential } from "../local-credential.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

function recordArray(value: unknown): Array<Record<string, unknown>> {
  return z.array(z.record(z.string(), z.unknown())).parse(value);
}

function revision(value: unknown): number {
  return z
    .number()
    .int()
    .nonnegative()
    .parse(value ?? 0);
}

async function connectTopLevelMcp(daemon: TestPaseoDaemon): Promise<Client> {
  const client = new Client({ name: "project-grouping-real-wire", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${daemon.port}/mcp/agents`),
    {
      requestInit: {
        headers: { Authorization: `Bearer ${readLocalCredential(daemon.paseoHome)!}` },
      },
    },
  );
  await client.connect(transport);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  if (!result.structuredContent || typeof result.structuredContent !== "object") {
    throw new Error(`${name} returned no structured content`);
  }
  return result.structuredContent as Record<string, unknown>;
}

describe("project grouping over real MCP", () => {
  let tempRoot: string;
  let workspaceDir: string;
  let daemon: TestPaseoDaemon;
  let client: Client;

  beforeAll(async () => {
    tempRoot = await createTempDir("mcp-project-grouping-", { cleanup: "manual" });
    workspaceDir = path.join(tempRoot, "workspace");
    await mkdir(workspaceDir);
    daemon = await createTestPaseoDaemon({ mcpEnabled: true });
    client = await connectTopLevelMcp(daemon);
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    await daemon?.close();
    if (tempRoot) await removeTempDir(tempRoot);
  });

  test("links, inspects, and unlinks one exact project without a git fixture", async () => {
    const created = await callTool(client, "create_workspace", {
      isolation: "local",
      path: workspaceDir,
    });
    const workspaceId = String(created.workspaceId);
    const projectId = String(created.projectId);
    const serverId = daemon.daemon.getServerId();
    const groupId = `lpg_${randomUUID()}`;

    try {
      const listed = await callTool(client, "list_projects");
      expect(listed.groupingSupported).toBe(true);
      const project = recordArray(listed.projects).find((entry) => entry.projectId === projectId);
      expect(project).toBeDefined();
      const initialRevision = revision(project!.logicalGroupRevision);
      expect(project).toMatchObject({
        projectId,
        logicalGroupId: null,
        logicalGroupRevision: initialRevision,
      });

      const linked = await callTool(client, "link_projects", {
        logicalGroupId: groupId,
        operationId: `link-${randomUUID()}`,
        members: [{ serverId, projectId, expectedRevision: initialRevision }],
      });
      expect(recordArray(linked.results)).toContainEqual(
        expect.objectContaining({ serverId, projectId, status: "confirmed" }),
      );

      const grouped = await callTool(client, "list_projects");
      expect(
        recordArray(grouped.projects).find((entry) => entry.projectId === projectId),
      ).toMatchObject({
        logicalGroupId: groupId,
        logicalGroupRevision: initialRevision + 1,
      });

      const inspected = await callTool(client, "inspect_project_group", {
        logicalGroupId: groupId,
        serverIds: [serverId],
      });
      expect(recordArray(inspected.results)).toContainEqual({
        serverId,
        status: "confirmed",
        projectId,
      });

      const unlinked = await callTool(client, "unlink_projects", {
        logicalGroupId: groupId,
        operationId: `unlink-${randomUUID()}`,
        members: [{ serverId, projectId, expectedRevision: initialRevision + 1 }],
      });
      expect(recordArray(unlinked.results)).toContainEqual(
        expect.objectContaining({ serverId, projectId, status: "confirmed" }),
      );

      const afterUnlink = await callTool(client, "list_projects");
      expect(
        recordArray(afterUnlink.projects).find((entry) => entry.projectId === projectId),
      ).toMatchObject({
        logicalGroupId: null,
        logicalGroupRevision: initialRevision + 2,
      });
    } finally {
      await client
        .callTool({ name: "archive_workspace", arguments: { workspaceId } })
        .catch(() => undefined);
    }
  }, 30_000);
});
