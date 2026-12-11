import { getOpenAgentTabLabel, isOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { test, expect } from "../support/fixtures";
import {
  closeWorkspaceAgentTab,
  createMockIdleAgent,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  primeAdditionalPage,
} from "../support/helpers/archive-tab";
import {
  expectComposerEditable,
  expectComposerVisible,
  submitMessage,
} from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import {
  assertNewWorkspaceSidebarAndHeader,
  connectNewWorkspaceDaemonClient,
  expectNewWorkspaceProjectSelected,
  openGlobalNewWorkspaceComposer,
  selectWorkspaceIsolation,
  submitNewWorkspaceEmpty,
  submitNewWorkspacePrompt,
} from "../support/helpers/new-workspace";
import { getServerId } from "../support/helpers/server-id";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import {
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
} from "../support/helpers/subagents";
import { expectWorkspaceHeader, waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { getVisibleWorkspaceAgentTabIds } from "../support/helpers/workspace-tabs";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";
import type { Page } from "@playwright/test";

type NewWorkspaceDaemonClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
type WorkspaceIndicator =
  | "attention"
  | "done"
  | "failed"
  | "loading"
  | "needs_input"
  | "running"
  | "waiting";

interface CreatedAgentAssertion {
  workspaceId: string;
  provider: string;
  cwd: string;
  modeId: string | null;
  model: string | null;
}

interface OpenTabLabelRequest {
  type: "update_agent_request";
  agentId: string;
  requestId: string;
  labels: Record<string, string>;
}

async function openTabLockCounts(page: Page, name: string, clientId: string) {
  const locks = await page.evaluate(() => navigator.locks.query());
  return {
    held: locks.held?.filter((entry) => entry.name === name).length ?? 0,
    pendingForClient:
      locks.pending?.filter((entry) => entry.name === name && entry.clientId === clientId).length ??
      0,
  };
}

async function holdPageWitnessLock(page: Page, name: string) {
  await page.evaluate((lockName) => {
    void navigator.locks.request(lockName, () => new Promise<void>(() => {}));
  }, name);
  await expect
    .poll(async () =>
      (await page.evaluate(() => navigator.locks.query())).held?.some(
        (entry) => entry.name === name,
      ),
    )
    .toBe(true);
  const locks = await page.evaluate(() => navigator.locks.query());
  const clientId = locks.held?.find((entry) => entry.name === name)?.clientId;
  if (!clientId) throw new Error("The witness lock did not expose its page client ID");
  return clientId;
}

function matchingLabelRequests(
  requests: OpenTabLabelRequest[],
  agentId: string,
  label: string,
  value: string,
) {
  return requests.filter(
    (request) => request.agentId === agentId && request.labels[label] === value,
  );
}

/** Observe real requests, optionally holding one matching open before the daemon receives it. */
async function observeOpenTabLabelRequests(page: Page) {
  const requests: OpenTabLabelRequest[] = [];
  let hold: { agentId: string; label: string } | null = null;
  let held: OpenTabLabelRequest | null = null;
  let forward: (() => void) | null = null;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => {
      const envelope = parseWsJsonFrame<{ type?: string; message?: OpenTabLabelRequest }>(message);
      const request = envelope?.type === "session" ? envelope.message : undefined;
      if (request?.type === "update_agent_request" && request.labels) {
        requests.push(request);
        if (hold && request.agentId === hold.agentId && request.labels[hold.label] === "true") {
          held = request;
          hold = null;
          forward = () => server.send(message);
          return;
        }
      }
      server.send(message);
    });
    server.onMessage((message) => browser.send(message));
  });
  return {
    requests,
    arm(agentId: string, label: string) {
      hold = { agentId, label };
    },
    held: () => held,
    release() {
      forward?.();
      forward = null;
      hold = null;
    },
  };
}

async function fetchOpenTabLabelValues(
  seeded: SeededWorkspace,
  agentId: string,
): Promise<string[]> {
  const result = await seeded.client.fetchAgent({ agentId });
  const labels = (result?.agent as { labels?: Record<string, string> } | undefined)?.labels;
  return Object.entries(labels ?? {})
    .filter(([key]) => isOpenAgentTabLabel(key))
    .map(([, value]) => value);
}

async function fetchCreatedAgentForWorkspace(
  seeded: SeededWorkspace,
  workspaceId: string,
): Promise<CreatedAgentAssertion | null> {
  const result = await seeded.client.fetchAgents({ scope: "active" });
  const agents = result.entries
    .map((entry) => entry.agent)
    .filter((agent) => agent.cwd === seeded.repoPath && agent.workspaceId === workspaceId);
  if (agents.length !== 1) {
    return null;
  }
  const [agent] = agents;
  return {
    workspaceId,
    provider: agent.provider,
    cwd: agent.cwd,
    modeId: agent.currentModeId,
    model: agent.model,
  };
}

async function fetchWorkspaceName(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<string | null> {
  const result = await client.fetchWorkspaces();
  return result.entries.find((entry) => entry.id === workspaceId)?.name ?? null;
}

async function fetchWorkspaceStatuses(
  client: NewWorkspaceDaemonClient,
  workspaceIds: string[],
): Promise<Record<string, string | null>> {
  const result = await client.fetchWorkspaces();
  const entriesById = new Map(result.entries.map((entry) => [entry.id, entry.status]));
  return Object.fromEntries(
    workspaceIds.map((workspaceId) => [workspaceId, entriesById.get(workspaceId) ?? null]),
  );
}

async function fetchAgentStatus(seeded: SeededWorkspace, agentId: string): Promise<string | null> {
  const result = await seeded.client.fetchAgents({ scope: "active" });
  return result.entries.find((entry) => entry.agent.id === agentId)?.agent.status ?? null;
}

async function switchSidebarToStatusGrouping(page: import("@playwright/test").Page) {
  await selectSidebarStatusGrouping(page);
  await expect(page.locator('[data-testid^="sidebar-status-group-"]').first()).toBeVisible({
    timeout: 30_000,
  });
}

function statusGroupRows(page: import("@playwright/test").Page, bucket: string) {
  return page.getByTestId(`sidebar-status-group-rows-${bucket}`);
}

async function expectWorkspaceRowInStatusBucket(
  page: import("@playwright/test").Page,
  input: { rowTestId: string; bucket: string },
) {
  await expect(statusGroupRows(page, input.bucket).getByTestId(input.rowTestId)).toBeVisible({
    timeout: 30_000,
  });
}

async function expectWorkspaceRowNotInStatusBuckets(
  page: import("@playwright/test").Page,
  input: { rowTestId: string; buckets: string[] },
) {
  for (const bucket of input.buckets) {
    await expect(statusGroupRows(page, bucket).getByTestId(input.rowTestId)).toHaveCount(0, {
      timeout: 5_000,
    });
  }
}

async function expectWorkspaceRowHasOnlyIndicator(
  page: import("@playwright/test").Page,
  input: { rowTestId: string; indicator: WorkspaceIndicator },
) {
  const row = page.getByTestId(input.rowTestId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  for (const indicator of [
    "attention",
    "done",
    "failed",
    "loading",
    "needs_input",
    "running",
    "waiting",
  ] satisfies WorkspaceIndicator[]) {
    const locator = row.locator(`[data-testid="workspace-status-indicator-${indicator}"]`);
    if (indicator === input.indicator) {
      await expect(locator).toBeVisible({ timeout: 30_000 });
    } else {
      await expect(locator).toHaveCount(0);
    }
  }
}

async function expectWorkspaceRowDoesNotShowIndicator(
  page: import("@playwright/test").Page,
  input: { rowTestId: string; indicator: WorkspaceIndicator },
) {
  const row = page.getByTestId(input.rowTestId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(
    row.locator(`[data-testid="workspace-status-indicator-${input.indicator}"]`),
  ).toHaveCount(0, { timeout: 5_000 });
}

test.describe("Workspace model regressions", () => {
  let client: NewWorkspaceDaemonClient;

  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
  });

  test.afterEach(async () => {
    await client?.close().catch(() => undefined);
  });

  test("same-directory workspace does not show agents owned by another workspace", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "workspace-legacy-agents-" });

    try {
      const ownedAgent = await seeded.client.createAgent({
        provider: "mock",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Agent owned by original workspace",
        modeId: "load-test",
        model: "ten-second-stream",
      });
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Fresh workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }

      await gotoWorkspace(page, secondWorkspace.workspace.id);

      await expect
        .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
        .toEqual([]);

      await gotoWorkspace(page, seeded.workspaceId);
      await expect
        .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
        .toContain(`workspace-tab-agent_${ownedAgent.id}`);
    } finally {
      await seeded.cleanup();
    }
  });

  test("new agent tab in a same-directory workspace picks a default model for the saved provider", async ({
    page,
  }) => {
    const seeded: SeededWorkspace = await seedWorkspace({
      repoPrefix: "workspace-new-agent-model-",
    });

    try {
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Fresh workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }
      const workspace = secondWorkspace.workspace;

      await page.addInitScript(() => {
        localStorage.setItem(
          "@paseo:create-agent-preferences",
          JSON.stringify({
            provider: "mock",
            providerPreferences: {
              mock: { mode: "load-test" },
            },
          }),
        );
      });
      await gotoWorkspace(page, workspace.id);
      await clickNewChat(page);

      await expectComposerVisible(page);
      await expectComposerEditable(page);
      const prompt = `Create agent default model ${Date.now()}`;
      await submitMessage(page, prompt);
      await expect(page.getByText("No model is available for the selected provider")).toHaveCount(
        0,
      );
      await expect
        .poll(() => fetchCreatedAgentForWorkspace(seeded, workspace.id), {
          timeout: 10_000,
        })
        .toEqual({
          workspaceId: workspace.id,
          provider: "mock",
          cwd: seeded.repoPath,
          modeId: "load-test",
          model: "five-minute-stream",
        });
    } finally {
      await seeded.cleanup();
    }
  });

  test("local same-directory workspace with an initial prompt shows a generated title", async ({
    page,
  }) => {
    const serverId = getServerId();
    const seeded: SeededWorkspace = await seedWorkspace({
      repoPrefix: "workspace-generated-local-title-",
    });
    const previousConfig = await client.getDaemonConfig();

    try {
      await client.patchDaemonConfig({
        metadataGeneration: {
          providers: [{ provider: "mock", model: "ten-second-stream" }],
        },
      });

      await gotoWorkspace(page, seeded.workspaceId);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, seeded.projectDisplayName);
      await selectWorkspaceIsolation(page, "local");
      await submitNewWorkspacePrompt(page, "Fix login bug");

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: seeded.workspaceId,
        projectDisplayName: seeded.projectDisplayName,
      });
      const createdRow = page.getByTestId(
        `sidebar-workspace-row-${serverId}:${createdWorkspace.workspaceId}`,
      );

      await expect
        .poll(() => fetchWorkspaceName(client, createdWorkspace.workspaceId), {
          timeout: 30_000,
        })
        .toBe("Fix login bug");
      await expectWorkspaceHeader(page, {
        title: "Fix login bug",
        subtitle: seeded.projectDisplayName,
      });
      await expect(createdRow).toContainText("Fix login bug", { timeout: 30_000 });
      expect(createdWorkspace.workspaceDirectory).toBe(seeded.workspaceDirectory);
    } finally {
      await client
        .patchDaemonConfig({
          metadataGeneration: {
            providers: previousConfig.config.metadataGeneration.providers,
          },
        })
        .catch(() => undefined);
      await seeded.cleanup();
    }
  });

  test("running agent in one same-directory workspace only shows the loader on its owning row", async ({
    page,
  }) => {
    const serverId = getServerId();
    const seeded = await seedWorkspace({
      repoPrefix: "workspace-same-cwd-running-",
    });

    try {
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Existing sibling workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }
      const secondWorkspaceId = secondWorkspace.workspace.id;

      const runningAgent = await seeded.client.createAgent({
        provider: "mock",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Running agent",
        modeId: "load-test",
        model: "five-minute-stream",
        initialPrompt: "stay running",
      });
      await seeded.client.waitForAgentUpsert(
        runningAgent.id,
        (snapshot) => snapshot.status === "running",
        15_000,
      );

      await gotoWorkspace(page, seeded.workspaceId);
      await waitForSidebarHydration(page);

      const firstRowTestId = `sidebar-workspace-row-${serverId}:${seeded.workspaceId}`;
      const secondRowTestId = `sidebar-workspace-row-${serverId}:${secondWorkspaceId}`;
      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: firstRowTestId,
        indicator: "running",
      });
      await expectWorkspaceRowDoesNotShowIndicator(page, {
        rowTestId: secondRowTestId,
        indicator: "running",
      });

      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, seeded.projectDisplayName);
      await selectWorkspaceIsolation(page, "local");
      await submitNewWorkspaceEmpty(page);

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: seeded.workspaceId,
        projectDisplayName: seeded.projectDisplayName,
      });
      const createdRowTestId = `sidebar-workspace-row-${serverId}:${createdWorkspace.workspaceId}`;

      await expect
        .poll(() => fetchAgentStatus(seeded, runningAgent.id), { timeout: 10_000 })
        .toBe("running");

      await expect
        .poll(
          () =>
            fetchWorkspaceStatuses(client, [
              seeded.workspaceId,
              secondWorkspaceId,
              createdWorkspace.workspaceId,
            ]),
          { timeout: 10_000 },
        )
        .toEqual({
          [seeded.workspaceId]: "running",
          [secondWorkspaceId]: "done",
          [createdWorkspace.workspaceId]: "done",
        });

      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: firstRowTestId,
        indicator: "running",
      });
      await expectWorkspaceRowDoesNotShowIndicator(page, {
        rowTestId: secondRowTestId,
        indicator: "running",
      });
      await expectWorkspaceRowDoesNotShowIndicator(page, {
        rowTestId: createdRowTestId,
        indicator: "running",
      });

      await switchSidebarToStatusGrouping(page);
      await expectWorkspaceRowInStatusBucket(page, {
        rowTestId: firstRowTestId,
        bucket: "running",
      });
      await expectWorkspaceRowInStatusBucket(page, {
        rowTestId: secondRowTestId,
        bucket: "done",
      });
      await expectWorkspaceRowInStatusBucket(page, {
        rowTestId: createdRowTestId,
        bucket: "done",
      });
      await expectWorkspaceRowNotInStatusBuckets(page, {
        rowTestId: secondRowTestId,
        buckets: ["running", "needs_input", "attention"],
      });
      await expectWorkspaceRowNotInStatusBuckets(page, {
        rowTestId: createdRowTestId,
        buckets: ["running", "needs_input", "attention"],
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("pending permission in one same-directory workspace marks only its own row needing input", async ({
    page,
  }) => {
    const serverId = getServerId();
    const seeded = await seedWorkspace({
      repoPrefix: "workspace-same-cwd-permission-",
    });

    try {
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Permission sibling workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }
      const secondWorkspaceId = secondWorkspace.workspace.id;

      const agent = await seeded.client.createAgent({
        provider: "mock",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Permission agent",
        modeId: "load-test",
        model: "ten-second-stream",
      });
      await seeded.client.sendAgentMessage(agent.id, "Emit synthetic plan approval.");
      const parked = await seeded.client.waitForFinish(agent.id, 15_000);
      expect(parked.status).toBe("permission");

      await gotoWorkspace(page, seeded.workspaceId);
      await waitForSidebarHydration(page);

      const firstRowTestId = `sidebar-workspace-row-${serverId}:${seeded.workspaceId}`;
      const secondRowTestId = `sidebar-workspace-row-${serverId}:${secondWorkspaceId}`;
      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: firstRowTestId,
        indicator: "needs_input",
      });
      await expectWorkspaceRowDoesNotShowIndicator(page, {
        rowTestId: secondRowTestId,
        indicator: "needs_input",
      });

      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, seeded.projectDisplayName);
      await selectWorkspaceIsolation(page, "local");
      await submitNewWorkspaceEmpty(page);

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: seeded.workspaceId,
        projectDisplayName: seeded.projectDisplayName,
      });
      const createdRowTestId = `sidebar-workspace-row-${serverId}:${createdWorkspace.workspaceId}`;

      await expect
        .poll(
          () =>
            fetchWorkspaceStatuses(client, [
              seeded.workspaceId,
              secondWorkspaceId,
              createdWorkspace.workspaceId,
            ]),
          { timeout: 10_000 },
        )
        .toEqual({
          [seeded.workspaceId]: "needs_input",
          [secondWorkspaceId]: "done",
          [createdWorkspace.workspaceId]: "done",
        });

      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: firstRowTestId,
        indicator: "needs_input",
      });
      await expectWorkspaceRowDoesNotShowIndicator(page, {
        rowTestId: secondRowTestId,
        indicator: "needs_input",
      });
      await expectWorkspaceRowDoesNotShowIndicator(page, {
        rowTestId: createdRowTestId,
        indicator: "needs_input",
      });

      await switchSidebarToStatusGrouping(page);
      await expectWorkspaceRowInStatusBucket(page, {
        rowTestId: firstRowTestId,
        bucket: "needs_input",
      });
      await expectWorkspaceRowInStatusBucket(page, {
        rowTestId: secondRowTestId,
        bucket: "done",
      });
      await expectWorkspaceRowInStatusBucket(page, {
        rowTestId: createdRowTestId,
        bucket: "done",
      });
      await expectWorkspaceRowNotInStatusBuckets(page, {
        rowTestId: secondRowTestId,
        buckets: ["running", "needs_input", "attention"],
      });
      await expectWorkspaceRowNotInStatusBuckets(page, {
        rowTestId: createdRowTestId,
        buckets: ["running", "needs_input", "attention"],
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("cross-workspace subagent opens in its workspace and keeps its parent relationship", async ({
    page,
  }) => {
    const serverId = getServerId();
    const seeded = await seedWorkspace({ repoPrefix: "workspace-cross-subagent-", git: false });

    try {
      const agents = await seedParentWithCrossWorkspaceSubagent(seeded, {
        parentTitle: "Parent agent",
        childTitle: "Cross-workspace subagent",
      });

      await gotoWorkspace(page, agents.child.workspaceId);
      await waitForSidebarHydration(page);
      await expectWorkspaceTabVisible(page, agents.child.id);

      const parentRowTestId = `sidebar-workspace-row-${serverId}:${agents.parent.workspaceId}`;
      const childRowTestId = `sidebar-workspace-row-${serverId}:${agents.child.workspaceId}`;
      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: childRowTestId,
        indicator: "running",
      });
      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: parentRowTestId,
        indicator: "done",
      });

      await page.getByTestId(`workspace-tab-agent_${agents.child.id}`).hover();
      await closeWorkspaceAgentTab(page, agents.child.id);
      await expect
        .poll(async () =>
          (await fetchOpenTabLabelValues(seeded, agents.child.id)).includes("false"),
        )
        .toBe(true);
      await page.reload();
      // A newly discovered root proves tab reconciliation has run after the reload.
      const sibling = await createMockIdleAgent(seeded.client, {
        cwd: seeded.repoPath,
        workspaceId: agents.child.workspaceId,
        title: "Another agent in the child workspace",
      });
      await expectWorkspaceTabVisible(page, sibling.id);
      await expectWorkspaceTabHidden(page, agents.child.id);

      // Reopening the workspace via the sidebar must not undo the child's close.
      await page.getByTestId(parentRowTestId).click();
      await page.getByTestId(childRowTestId).click();
      await expectWorkspaceTabVisible(page, sibling.id);
      await expectWorkspaceTabHidden(page, agents.child.id);

      await gotoWorkspace(page, agents.parent.workspaceId);
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, agents.child.id);
      await page.getByTestId(`subagents-track-row-${agents.child.id}`).click();
      await expectWorkspaceTabVisible(page, agents.child.id);
      // The explicit reopen writes the open label back to true and survives another reload.
      await expect
        .poll(async () => (await fetchOpenTabLabelValues(seeded, agents.child.id)).includes("true"))
        .toBe(true);
      await page.reload();
      await expectWorkspaceTabVisible(page, agents.child.id);
      await gotoWorkspace(page, agents.parent.workspaceId);
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, agents.child.id);
    } finally {
      await seeded.cleanup();
    }
  });

  test("a second page cannot undo a child close on remount, but can explicitly reopen it", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "workspace-child-two-pages-", git: false });
    const second = await page.context().newPage();
    try {
      const agents = await seedParentWithCrossWorkspaceSubagent(seeded, {
        parentTitle: "Two-page parent",
        childTitle: "Two-page child",
      });
      await gotoWorkspace(page, agents.child.workspaceId);
      await expectWorkspaceTabVisible(page, agents.child.id);
      await primeAdditionalPage(second);
      await gotoWorkspace(second, agents.child.workspaceId);
      await expectWorkspaceTabVisible(second, agents.child.id);
      const clientId = await page.evaluate(() => localStorage.getItem("@paseo:client-id-v1"));
      expect(clientId).toBeTruthy();
      expect(await second.evaluate(() => localStorage.getItem("@paseo:client-id-v1"))).toBe(
        clientId,
      );
      const label = getOpenAgentTabLabel(clientId!);
      const labelValue = async () =>
        (await seeded.client.fetchAgent({ agentId: agents.child.id }))?.agent.labels?.[label];

      await page.getByTestId(`workspace-tab-agent_${agents.child.id}`).hover();
      await closeWorkspaceAgentTab(page, agents.child.id);
      await expect.poll(labelValue).toBe("false");

      // The other page still owns a stale open layout. Remounting it must not
      // publish true over the first page's durable close intent.
      await gotoWorkspace(second, agents.parent.workspaceId);
      await gotoWorkspace(second, agents.child.workspaceId);
      await second.reload();
      const sibling = await createMockIdleAgent(seeded.client, {
        cwd: seeded.repoPath,
        workspaceId: agents.child.workspaceId,
        title: "Two-page reconciliation witness",
      });
      await expectWorkspaceTabVisible(second, sibling.id);
      await expectWorkspaceTabHidden(second, agents.child.id);
      await expect.poll(labelValue).toBe("false");

      await gotoWorkspace(second, agents.parent.workspaceId);
      await openSubagentsTrack(second);
      await expectSubagentRowVisible(second, agents.child.id);
      await second.getByTestId(`subagents-track-row-${agents.child.id}`).click();
      await expectWorkspaceTabVisible(second, agents.child.id);
      await expect.poll(labelValue).toBe("true");
      await page.reload();
      await expectWorkspaceTabVisible(page, agents.child.id);
    } finally {
      await second.close();
      await seeded.cleanup();
    }
  });

  test("a close in another page follows an unacknowledged explicit open", async ({
    page,
  }, info) => {
    const seeded = await seedWorkspace({ repoPrefix: "open-tab-lock-race-", git: false });
    const second = await page.context().newPage();
    const firstGate = await observeOpenTabLabelRequests(page);
    const secondGate = await observeOpenTabLabelRequests(second);
    try {
      const agents = await seedParentWithCrossWorkspaceSubagent(seeded, {
        parentTitle: "Lock race parent",
        childTitle: "Lock race child",
      });
      await gotoWorkspace(page, agents.child.workspaceId);
      await expectWorkspaceTabVisible(page, agents.child.id);
      await primeAdditionalPage(second);
      await gotoWorkspace(second, agents.child.workspaceId);
      await expectWorkspaceTabVisible(second, agents.child.id);

      const clientId = await page.evaluate(() => localStorage.getItem("@paseo:client-id-v1"));
      expect(clientId).toBeTruthy();
      expect(await second.evaluate(() => localStorage.getItem("@paseo:client-id-v1"))).toBe(
        clientId,
      );
      const label = getOpenAgentTabLabel(clientId!);
      const serverId = getServerId();
      const lockName = `paseo:open-tab:${JSON.stringify([serverId, agents.child.id, label])}`;
      const labelValue = async () =>
        (await seeded.client.fetchAgent({ agentId: agents.child.id }))?.agent.labels?.[label];
      await expect.poll(labelValue).toBe("true");

      // Page B retains its open tab while page A closes and explicitly reopens it.
      await page.getByTestId(`workspace-tab-agent_${agents.child.id}`).hover();
      await closeWorkspaceAgentTab(page, agents.child.id);
      await expect.poll(labelValue).toBe("false");
      await expectWorkspaceTabVisible(second, agents.child.id);
      await gotoWorkspace(page, agents.parent.workspaceId);
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, agents.child.id);
      firstGate.arm(agents.child.id, label);
      await page.getByTestId(`subagents-track-row-${agents.child.id}`).click();
      await expectWorkspaceTabVisible(page, agents.child.id);
      await expect.poll(() => firstGate.held()).not.toBeNull();
      const held = firstGate.held();
      expect(held).toMatchObject({ agentId: agents.child.id, labels: { [label]: "true" } });
      expect(await labelValue()).toBe("false");

      const secondLockClientId = await holdPageWitnessLock(second, `${lockName}:page-b-witness`);
      const locksBeforeClose = await second.evaluate(() => navigator.locks.query());
      expect(locksBeforeClose.held?.find((entry) => entry.name === lockName)?.clientId).not.toBe(
        secondLockClientId,
      );
      expect(
        locksBeforeClose.pending?.some(
          (entry) => entry.name === lockName && entry.clientId === secondLockClientId,
        ) ?? false,
      ).toBe(false);
      const secondBeforeClose = secondGate.requests.length;
      await second.getByTestId(`workspace-tab-agent_${agents.child.id}`).hover();
      await second
        .getByTestId(`workspace-agent-close-${agents.child.id}`)
        .filter({ visible: true })
        .first()
        .click();
      await expect
        .poll(() => openTabLockCounts(second, lockName, secondLockClientId))
        .toEqual({ held: 1, pendingForClient: 1 });
      const locks = await second.evaluate(() => navigator.locks.query());
      expect(
        matchingLabelRequests(
          secondGate.requests.slice(secondBeforeClose),
          agents.child.id,
          label,
          "false",
        ),
      ).toEqual([]);
      firstGate.release();
      await expect.poll(labelValue).toBe("false");
      await expect
        .poll(
          () =>
            matchingLabelRequests(
              secondGate.requests.slice(secondBeforeClose),
              agents.child.id,
              label,
              "false",
            ).length,
        )
        .toBe(1);
      await expectWorkspaceTabHidden(second, agents.child.id);
      await expect.poll(labelValue).toBe("false");

      await page.reload();
      await expectWorkspaceTabHidden(page, agents.child.id);
      await expect.poll(labelValue).toBe("false");
      const closedLabel = await labelValue();
      await page.screenshot({ path: info.outputPath("stale-page-after-close.png") });
      await gotoWorkspace(page, agents.parent.workspaceId);
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, agents.child.id);
      await page.getByTestId(`subagents-track-row-${agents.child.id}`).click();
      await expectWorkspaceTabVisible(page, agents.child.id);
      await expect.poll(labelValue).toBe("true");
      await page.reload();
      await expectWorkspaceTabVisible(page, agents.child.id);
      await page.screenshot({ path: info.outputPath("explicit-reopen.png") });
      await info.attach("open-tab-lock-race", {
        body: JSON.stringify(
          {
            serverId,
            agentId: agents.child.id,
            clientId,
            label,
            lockName,
            held,
            locksBeforeClose,
            locks,
            secondLockClientId,
            secondWrites: secondGate.requests.slice(secondBeforeClose),
            closedLabel,
            finalLabel: await labelValue(),
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
    } finally {
      firstGate.release();
      await second.close();
      await seeded.cleanup();
    }
  });

  test("closing a child tab leaves another client identity's open label intact", async ({
    page,
    browser,
  }, info) => {
    const seeded = await seedWorkspace({ repoPrefix: "open-tab-separate-clients-", git: false });
    const otherContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL ?? `http://localhost:${process.env.E2E_METRO_PORT}`,
      viewport: { width: 1280, height: 960 },
    });
    const other = await otherContext.newPage();
    try {
      const agents = await seedParentWithCrossWorkspaceSubagent(seeded, {
        parentTitle: "Separate clients parent",
        childTitle: "Separate clients child",
      });
      await gotoWorkspace(page, agents.child.workspaceId);
      await expectWorkspaceTabVisible(page, agents.child.id);
      const firstId = await page.evaluate(() => localStorage.getItem("@paseo:client-id-v1"));
      expect(firstId).toBeTruthy();
      const otherId = `c12-other-${Date.now()}`;
      await other.addInitScript((id) => {
        localStorage.setItem("@paseo:client-id-v1", id);
        localStorage.setItem(
          "@paseo:onboarding",
          JSON.stringify({ completedAt: new Date(0).toISOString() }),
        );
      }, otherId);
      await primeAdditionalPage(other);
      await gotoWorkspace(other, agents.child.workspaceId);
      await expectWorkspaceTabVisible(other, agents.child.id);
      expect(await other.evaluate(() => localStorage.getItem("@paseo:client-id-v1"))).toBe(otherId);
      const firstLabel = getOpenAgentTabLabel(firstId!);
      const otherLabel = getOpenAgentTabLabel(otherId);
      const labelValues = async () => {
        const labels = (await seeded.client.fetchAgent({ agentId: agents.child.id }))?.agent.labels;
        return { first: labels?.[firstLabel], other: labels?.[otherLabel] };
      };
      await expect.poll(labelValues).toEqual({ first: "true", other: "true" });
      await other.getByTestId(`workspace-tab-agent_${agents.child.id}`).hover();
      await closeWorkspaceAgentTab(other, agents.child.id);
      await expect.poll(labelValues).toEqual({ first: "true", other: "false" });
      await page.reload();
      await expectWorkspaceTabVisible(page, agents.child.id);
      await expect.poll(labelValues).toEqual({ first: "true", other: "false" });
      await info.attach("open-tab-client-isolation", {
        body: JSON.stringify(
          {
            firstId,
            otherId,
            firstLabel,
            otherLabel,
            agentId: agents.child.id,
            labels: await labelValues(),
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
    } finally {
      await otherContext.close();
      await seeded.cleanup();
    }
  });
});
