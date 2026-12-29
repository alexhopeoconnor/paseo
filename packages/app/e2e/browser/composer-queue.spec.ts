import { expect, test, type Page } from "../support/fixtures";
import {
  agentStopButton,
  attachComposerTestImage,
  expectAttachmentPill,
  expectComposerVisible,
  removeAttachmentPill,
} from "../support/helpers/composer";
import {
  editQueuedMessage,
  expectDeliveredImage,
  expectDeliveredOnce,
  queuedRow,
  queuedRows,
  queueMessage,
} from "../support/helpers/composer-queue";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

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

test.describe("Fork queued image delivery", () => {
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
});
