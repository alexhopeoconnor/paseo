import { getOpenAgentTabLabel, isOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  closeWorkspaceAgentTab,
  createMockIdleAgent,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  primeAdditionalPage,
} from "../support/helpers/archive-tab";
import { gotoWorkspace } from "../support/helpers/launcher";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import {
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
} from "../support/helpers/subagents";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";

type WorkspaceIndicator =
  | "attention"
  | "done"
  | "failed"
  | "loading"
  | "needs_input"
  | "running"
  | "waiting";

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

test.describe("Workspace child client visibility", () => {
  test.describe.configure({ timeout: 240_000 });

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
