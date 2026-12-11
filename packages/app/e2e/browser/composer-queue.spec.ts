import { expect, test, type Page } from "../support/fixtures";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import {
  agentStopButton,
  attachComposerTestImage,
  cancelAgent,
  composerLocator,
  configureComposerQueueSend,
  expectAttachmentPill,
  removeAttachmentPill,
  expectComposerDraft,
  expectComposerVisible,
  fillComposerDraft,
  sendDraftToQueue,
} from "../support/helpers/composer";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  expectAtomicQueuedHandoff,
  expectDeliveredImage,
  expectComposerOnScreen,
  expectDeliveredOnce,
  expectSenderIconUnsquashed,
  openSecondClient,
  queuedRow,
  queuedRows,
  queueMessage,
  queuePausedNotice,
  queueThroughHost,
  reopenAgent,
  scrollQueueFrom,
  seedAgentWithOpenTurn,
  sendQueuedMessageNow,
  startQueuedHandoffRecorder,
} from "../support/helpers/composer-queue";
import {
  appendSettledTimelineTurns,
  createSettledMockAgent,
} from "../support/helpers/assistant-images";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";

const isAgentRunning = (snapshot: { status: string }) => snapshot.status === "running";

interface QueueEvidenceItem {
  id: string;
  seq: number;
  text: string;
  attachments?: Array<{
    type: string;
    id?: string;
    fileName?: string;
    mimeType?: string;
    size?: number;
    path?: string;
  }>;
}
interface TimelineEvidenceItem {
  type: string;
  text?: string;
  clientMessageId?: string;
  images?: Array<{ id: string; fileName: string; mimeType: string; size: number; path: string }>;
}
interface QueueEvidenceClient {
  listAgentQueue(agentId: string): Promise<{ items: QueueEvidenceItem[] }>;
  fetchAgentTimeline(
    agentId: string,
    request: { direction: "tail"; limit: number },
  ): Promise<{
    entries: Array<{ item: TimelineEvidenceItem }>;
  }>;
}

async function timelineMessages(client: QueueEvidenceClient, agentId: string, texts: string[]) {
  const result = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 100 });
  return result.entries
    .map(({ item }) => item)
    .filter((item) => item.type === "user_message" && texts.includes(item.text ?? ""));
}

async function matchingTimelineImageCounts(
  client: QueueEvidenceClient,
  agentId: string,
  text: string,
) {
  const messages = await timelineMessages(client, agentId, [text]);
  return messages.map((item) => item.images?.length ?? 0);
}

interface PromotionFrame {
  imageQueue: number;
  textQueue: number;
  imageTimeline: number;
  textTimeline: number;
  stopVisible: boolean;
}

async function watchBatchPromotion(page: Page, imageText: string, textOnly: string): Promise<void> {
  await page.evaluate(
    ({ imageText: capturedImage, textOnly: capturedText }) => {
      const state = { frames: [] as PromotionFrame[], active: true };
      (window as unknown as { __queueBatchWatch: typeof state }).__queueBatchWatch = state;
      function visible(element: Element): boolean {
        return element.checkVisibility();
      }
      function countContaining(selector: string, text: string): number {
        let count = 0;
        for (const element of document.querySelectorAll(selector)) {
          if (visible(element) && element.textContent?.includes(text)) count += 1;
        }
        return count;
      }
      function sample() {
        if (!state.active) return;
        const queue = '[role="list"][aria-label="Queued messages"] [role="listitem"]';
        const timeline = '[data-testid="user-message"]';
        const stop = document.querySelector(
          '[aria-label="Stop agent"], [aria-label="Canceling agent"]',
        );
        const frame = {
          imageQueue: countContaining(queue, capturedImage),
          textQueue: countContaining(queue, capturedText),
          imageTimeline: countContaining(timeline, capturedImage),
          textTimeline: countContaining(timeline, capturedText),
          stopVisible: stop !== null && visible(stop),
        };
        state.frames.push(frame);
        if (frame.imageTimeline && frame.textTimeline) state.active = false;
        else requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    },
    { imageText, textOnly },
  );
}

async function readPromotionFrames(page: Page): Promise<PromotionFrame[]> {
  return page.evaluate(() => {
    const state = (
      window as unknown as { __queueBatchWatch?: { frames: PromotionFrame[]; active: boolean } }
    ).__queueBatchWatch;
    if (!state) throw new Error("Promotion watcher was not installed");
    state.active = false;
    return state.frames;
  });
}

test.describe("Composer queue", () => {
  test("a queued image prompt can be edited, survives a reload, and is delivered once", async ({
    page,
  }) => {
    const prompt = "Describe this screenshot.";
    const revised = "Describe this screenshot in one line.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-edit-", title: "Queue edit" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("queue a prompt with an image", async () => {
        await attachComposerTestImage(page);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await queueMessage(page, prompt);
        await expect(queuedRow(page, prompt)).toContainText("1 attachment");
      });

      await test.step("Edit takes the text and image back into the composer", async () => {
        await editQueuedMessage(page, prompt);
        await expect(queuedRows(page)).toHaveCount(0);
        await expectComposerDraft(page, prompt);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await expect(composerLocator(page)).toBeFocused();
      });

      await test.step("queue the revised prompt with the same image", async () => {
        await queueMessage(page, revised);
        await expect(queuedRow(page, revised)).toContainText("1 attachment");
      });

      await test.step("the row is still there after a reload", async () => {
        await page.reload();
        await expect(queuedRow(page, revised)).toBeVisible({ timeout: 30_000 });
        await expect(queuedRows(page)).toHaveCount(1);
      });

      await test.step("the prompt is delivered once when the turn ends", async () => {
        await agent.finishTurn();
        await expectDeliveredOnce(page, revised);
        await expectDeliveredImage(page, revised);
        await expect(queuedRows(page)).toHaveCount(0);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("an edited queued image becomes text only after reload and delivery", async ({ page }) => {
    const original = "Inspect the attached image";
    const revised = "Respond using only this text";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "queue-image-to-text-",
      git: false,
      title: "Queue text conversion",
      initialPrompt: "Emit synthetic plan approval.",
    });
    try {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await openAgentRoute(page, agent);
      await attachComposerTestImage(page);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await queueMessage(page, original);
      await expect(queuedRow(page, original)).toContainText("1 attachment");
      await editQueuedMessage(page, original);
      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      await queueMessage(page, revised);
      await expect(queuedRow(page, revised)).not.toContainText("attachment");
      await page.reload();
      await expect(queuedRow(page, revised)).toBeVisible({ timeout: 30_000 });
      await expect(queuedRow(page, revised)).not.toContainText("attachment");
      const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
      const request = fetched?.agent.pendingPermissions[0];
      if (!request) throw new Error("The agent has no open turn to finish");
      await agent.client.respondToPermission(agent.agentId, request.id, { behavior: "allow" });
      await expectDeliveredOnce(page, revised);
      await expect(queuedRows(page)).toHaveCount(0);
      await expect(
        page.getByTestId("user-message").filter({ hasText: revised }).locator("img"),
      ).toHaveCount(0);
      const timeline = agent.client as unknown as QueueEvidenceClient;
      await expect
        .poll(() => matchingTimelineImageCounts(timeline, agent.agentId, revised))
        .toEqual([0]);
    } finally {
      await agent.cleanup();
    }
  });

  test("host promotes queued image then text once without an idle flash", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const imageText = "First queued image message";
    const textOnly = "Second queued text only message";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "queue-image-text-batch-",
      git: false,
      title: "Queued image then text",
      model: "ten-second-stream",
      initialPrompt: "Emit synthetic plan approval.",
    });
    const client = agent.client as unknown as QueueEvidenceClient;
    try {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await attachComposerTestImage(page);
      await queueMessage(page, imageText);
      await queueMessage(page, textOnly);
      await expect(queuedRows(page)).toHaveCount(2);
      const queued = (await client.listAgentQueue(agent.agentId)).items;
      expect(queued.map((item) => item.text)).toEqual([imageText, textOnly]);
      expect(new Set(queued.map((item) => item.id)).size).toBe(2);
      expect(queued[0].seq).toBeLessThan(queued[1].seq);
      expect(queued[0].attachments).toHaveLength(1);
      expect(queued[0].attachments?.[0]).toMatchObject({
        type: "uploaded_file",
        mimeType: "image/png",
      });
      expect(queued[1].attachments ?? []).toEqual([]);
      const image = queued[0].attachments![0];
      expect(image.id).toBeTruthy();
      await expect(agentStopButton(page)).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("queued-image-and-text.png") });
      await watchBatchPromotion(page, imageText, textOnly);
      const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
      const permission = fetched?.agent.pendingPermissions[0];
      if (!permission) throw new Error("Expected the initial turn to be held on approval");
      await agent.client.respondToPermission(agent.agentId, permission.id, { behavior: "allow" });
      await expectDeliveredOnce(page, imageText);
      await expectDeliveredOnce(page, textOnly);
      const frames = await readPromotionFrames(page);
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.at(-1)).toMatchObject({ imageTimeline: 1, textTimeline: 1 });
      for (const frame of frames) {
        expect(frame.stopVisible, "composer must not flash idle during promotion").toBe(true);
        expect(frame.imageQueue + frame.imageTimeline, "image message must appear once").toBe(1);
        expect(frame.textQueue + frame.textTimeline, "text message must appear once").toBe(1);
      }
      await expectDeliveredImage(page, imageText);
      await expect(
        page
          .getByTestId("user-message")
          .filter({ hasText: textOnly })
          .getByRole("button", { name: "Open image attachment" }),
      ).toHaveCount(0);
      const delivered = await timelineMessages(client, agent.agentId, [imageText, textOnly]);
      expect(delivered.map((item) => item.text)).toEqual([imageText, textOnly]);
      expect(delivered.map((item) => item.clientMessageId)).toEqual(queued.map((item) => item.id));
      expect(delivered[0].images).toHaveLength(1);
      expect(delivered[0].images?.[0]).toMatchObject({
        id: image.id,
        fileName: image.fileName,
        mimeType: image.mimeType,
        size: image.size,
        path: image.path,
      });
      expect(delivered[1].images ?? []).toEqual([]);
      expect((await client.listAgentQueue(agent.agentId)).items).toEqual([]);
      await testInfo.attach("host-promotion-evidence", {
        body: JSON.stringify({ queued, delivered, frames }, null, 2),
        contentType: "application/json",
      });
      await page.screenshot({ path: testInfo.outputPath("promoted-image-and-text.png") });
    } finally {
      await agent.cleanup();
    }
  });

  test("Stop pauses the queue until the user sends a row", async ({ page }) => {
    const prompt = "Run after I say so.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-held-", title: "Queue held" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);
      await expect(queuePausedNotice(page)).toHaveCount(0);

      await cancelAgent(page);

      await expectAgentIdle(page);
      await expect(queuePausedNotice(page)).toBeVisible();
      await expect(queuedRow(page, prompt)).toBeVisible();

      await sendQueuedMessageNow(page, prompt);

      await expectDeliveredOnce(page, prompt);
      await expect(queuePausedNotice(page)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("Send now with the queue send behavior steers instead of interrupting", async ({ page }) => {
    const prompt = "Fold this into the running turn.";
    await configureComposerQueueSend(page);
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-steer-", title: "Queue steer" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);

      await sendQueuedMessageNow(page, prompt);

      await expectDeliveredOnce(page, prompt);
      // Steering keeps the open turn, so its plan approval is still waiting. An interrupt
      // would have replaced the turn and dropped it.
      const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
      expect(fetched?.agent.pendingPermissions).toHaveLength(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("the host delivers a queued prompt with every client closed", async ({ page }) => {
    const prompt = "Continue while I am away.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-closed-",
      title: "Queue closed",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);

      await page.close();
      await agent.finishTurn();
      await agent.client.waitForFinish(agent.agentId, 30_000);
      const reopened = await reopenAgent(page, agent);

      await expectDeliveredOnce(reopened, prompt);
      await expect(queuedRows(reopened)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("two clients share one queue", async ({ browser, page }) => {
    const unwanted = "Do not run this one.";
    const urgent = "Run this one now.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-sync-", title: "Queue sync" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const second = await openSecondClient(browser, page, agent);
      try {
        await expectComposerVisible(second.page);

        await test.step("a row queued on one client appears on the other", async () => {
          await queueMessage(page, unwanted);
          await expect(queuedRow(second.page, unwanted)).toBeVisible();
          await fillComposerDraft(second.page, urgent);
          await sendDraftToQueue(second.page);
          await expect(queuedRows(page)).toContainText([unwanted, urgent]);
        });

        await test.step("Cancel on one client removes the row on the other", async () => {
          await cancelQueuedMessage(second.page, unwanted);
          await expect(queuedRow(page, unwanted)).toHaveCount(0);
        });

        await test.step("Send now on one client updates the other", async () => {
          await sendQueuedMessageNow(page, urgent);
          await expectDeliveredOnce(second.page, urgent);
          await expect(
            second.page.getByTestId("user-message").filter({ hasText: unwanted }),
          ).toHaveCount(0);
        });
      } finally {
        await second.close();
      }
    } finally {
      await agent.cleanup();
    }
  });

  test("switching away from a retained agent tab and returning catches up on queue changes", async ({
    page,
  }) => {
    const initial = "Initial queued row.";
    const hidden = "Arrived while hidden.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-hidden-",
      title: "Queue first",
    });
    try {
      await agent.client.createAgent({
        provider: "mock",
        cwd: agent.cwd,
        workspaceId: agent.workspaceId,
        title: "Queue second",
        modeId: "load-test",
        model: "e2e-fast-stream",
      });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, initial);

      await page.getByRole("button", { name: "Queue second", exact: true }).click();
      await queueThroughHost(agent, [hidden]);

      await page.getByRole("button", { name: "Queue first", exact: true }).click();
      await expect(queuedRows(page)).toContainText([initial, hidden]);
    } finally {
      await agent.cleanup();
    }
  });

  test("a long queue scrolls without pushing the composer off screen", async ({ page }) => {
    const texts = Array.from({ length: 20 }, (_, index) => `Queued update ${index + 1}.`);
    const first = "Queued update 1.";
    const last = "Queued update 20.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-long-", title: "Queue long" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueThroughHost(agent, texts);
      await expect(queuedRows(page)).toHaveCount(20);

      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
        // A phone with its keyboard open.
        { width: 390, height: 500 },
      ]) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          await page.setViewportSize(viewport);
          await expect(queuedRow(page, first)).toBeVisible();
          await expectComposerOnScreen(page);

          await scrollQueueFrom(page, first, 5000);
          // Scrolled to the end, a fractional frame height can clip a sub-pixel of the row.
          await expect(queuedRow(page, last)).toBeInViewport({ ratio: 0.99 });
          await expectComposerOnScreen(page);

          await scrollQueueFrom(page, last, -5000);
          await expect(queuedRow(page, first)).toBeInViewport({ ratio: 1 });
        });
      }
    } finally {
      await agent.cleanup();
    }
  });

  test("a message queued by another agent can be cancelled but not edited", async ({ page }) => {
    const message = "The release notes are ready for review.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-sender-",
      title: "Queue recipient",
    });
    try {
      const sender = await agent.client.createAgent({
        provider: "mock",
        cwd: agent.cwd,
        workspaceId: agent.workspaceId,
        title: "Release coordination and changelog verification helper for the mobile team",
        model: "e2e-fast-stream",
      });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await agent.client.sendAgentMessage(agent.agentId, message, {
        sourceAgentId: sender.id,
        activeTurnBehavior: "queue",
      });

      const row = queuedRow(page, message);
      await expect(row).toContainText("Sent by Release coordination");
      await expect(row.getByRole("button", { name: "Send queued message now" })).toBeEnabled();
      await expect(row.getByRole("button", { name: "Cancel queued message" })).toBeEnabled();
      await expect(row.getByRole("button", { name: "Edit queued message" })).toHaveCount(0);

      await test.step("a long sender name truncates without squashing its icon", async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(row).toBeInViewport();
        await expectSenderIconUnsquashed(row);
      });

      await cancelQueuedMessage(page, message);

      await expect(queuedRows(page)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("editing a queued image prompt on a short phone viewport keeps remaining queued rows visible", async ({
    page,
  }) => {
    const withImage = "Describe this screenshot.";
    const remaining = Array.from({ length: 4 }, (_, index) => `Remaining update ${index + 1}.`);
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-compact-edit-",
      title: "Queue compact edit",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await attachComposerTestImage(page);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await queueMessage(page, withImage);
      await queueThroughHost(agent, remaining);
      await expect(queuedRows(page)).toHaveCount(5);

      await page.setViewportSize({ width: 390, height: 500 });
      await editQueuedMessage(page, withImage);
      await expectComposerDraft(page, withImage);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expect(composerLocator(page)).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByRole("button", { name: "Send and steer", exact: true }),
      ).toBeInViewport({
        ratio: 1,
      });

      // The queue scroll viewport must keep a readable slice (>= 90px) above the restored image pill,
      // not collapse to a sliver inside a 0.6*viewport slot clamp.
      const scrollFrameHeight = await page
        .getByRole("list", { name: "Queued messages" })
        .evaluate((list) => {
          const scrollView = list.parentElement?.parentElement;
          return scrollView ? scrollView.getBoundingClientRect().height : 0;
        });
      expect(scrollFrameHeight).toBeGreaterThanOrEqual(90);
    } finally {
      await agent.cleanup();
    }
  });

  test("queued prompts hand off to the transcript atomically on Send now, auto-dequeue, and scrolled-up Send now", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "queue-handoff-" });
    try {
      const agent = await createSettledMockAgent(workspace, "Queue handoff");
      await appendSettledTimelineTurns(workspace.client, agent, 10);
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.id });
      await expectComposerVisible(page);
      await expectAgentIdle(page);

      await test.step("Send now from a paused queue moves the prompt in one atomic frame", async () => {
        await fillComposerDraft(page, "Start a running turn before pausing.");
        await composerLocator(page).press("Enter");
        await workspace.client.waitForAgentUpsert(agent.id, isAgentRunning, 10_000);
        await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
        const promoted = "Promoted paused follow-up.";
        await queueMessage(page, promoted);
        await cancelAgent(page);
        await expectAgentIdle(page);
        await expect(queuePausedNotice(page)).toBeVisible();

        const recorder = await startQueuedHandoffRecorder(page, promoted);
        await sendQueuedMessageNow(page, promoted);
        const frames = await recorder.finish();
        expectAtomicQueuedHandoff(frames, { startedPaused: true, expectMonotonicUp: true });
        await cancelAgent(page);
        await expectAgentIdle(page);
      });

      await test.step("Auto-dequeue on turn end moves queued prompts without vanishing or duplicating", async () => {
        const autoQueued = "Auto-dequeued follow-up.";
        await fillComposerDraft(page, "Run a turn that finishes naturally before auto-dequeue.");
        await composerLocator(page).press("Enter");
        await workspace.client.waitForAgentUpsert(agent.id, isAgentRunning, 10_000);
        await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
        await queueMessage(page, autoQueued);

        const recorder = await startQueuedHandoffRecorder(page, autoQueued);
        const frames = await recorder.finish();
        expectAtomicQueuedHandoff(frames, {
          expectMonotonicUp: true,
          expectContinuousWorking: true,
        });
        await cancelAgent(page);
        await expectAgentIdle(page);
      });

      await test.step("Send now while scrolled up immediately scrolls the sent message into view", async () => {
        await fillComposerDraft(page, "Start a running turn before scrolled-up pause.");
        await composerLocator(page).press("Enter");
        await workspace.client.waitForAgentUpsert(agent.id, isAgentRunning, 10_000);
        await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
        const scrolledPrompt = "Scrolled-up promoted follow-up.";
        await queueMessage(page, scrolledPrompt);
        await cancelAgent(page);
        await expectAgentIdle(page);
        await expect(queuePausedNotice(page)).toBeVisible();

        const scroller = page.getByTestId("agent-chat-scroll").first();
        await scroller.hover();
        await page.mouse.wheel(0, -600);
        await expect(page.getByTestId("scroll-to-bottom-button")).toBeVisible();

        const recorder = await startQueuedHandoffRecorder(page, scrolledPrompt);
        await sendQueuedMessageNow(page, scrolledPrompt);
        const frames = await recorder.finish();
        expectAtomicQueuedHandoff(frames, { startedPaused: true, expectPinnedOnLanding: true });
        await expect(
          page.getByTestId("user-message").filter({ hasText: scrolledPrompt }),
        ).toBeInViewport();
        await expect(page.getByTestId("scroll-to-bottom-button")).toHaveCount(0);
        await cancelAgent(page);
        await expectAgentIdle(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});
