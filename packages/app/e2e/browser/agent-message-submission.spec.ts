import type { Locator, Page } from "@playwright/test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test as baseTest } from "../support/fixtures";
import {
  awaitToolCall,
  expectAgentIdle,
  expectAgentReadyToInterrupt,
  expectAgentSurfacesIdle,
  expectInlineWorkingIndicator,
  expectRunningAgentChrome,
  expectVisibleAgentSurfacesIdle,
} from "../support/helpers/agent-stream";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import {
  attachImageFromMenu,
  dropFileOnComposer,
  expectComposerText,
  expectComposerEditable,
  expectAttachmentPill,
  expectComposerVisible,
  cancelAgent,
  composerLocator,
  expectQueuedMessageButton,
  fillComposerDraft,
  holdSendButton,
  sendDraftToQueue,
  startRunningMockAgent,
  submitMessage,
  exposeComposerToPage,
} from "../support/helpers/composer";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  waitForMockAgentRunning,
} from "../support/helpers/mock-agent";
import { seedWorkspace, type SeedDaemonClient } from "../support/helpers/seed-client";
import {
  createAgentTabFromMenu,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsSection } from "../support/helpers/settings";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES } from "@/screens/workspace/workspace-deck-retention";
import { delayBrowserAgentCreatedStatus } from "../support/helpers/new-workspace";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { gotoAppShell, openSettings, selectModel } from "../support/helpers/app";
import { observeTimelineSubscriptions } from "../support/helpers/timeline-delivery";
import { rememberTimelineRequestCounts } from "../support/helpers/timeline-resume";
import {
  recordPanelToasts,
  switchWorkspaceViaSidebar,
  waitForWorkspaceInSidebar,
  workspaceDeckEntryLocator,
} from "../support/helpers/workspace-ui";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { expectInFlightForkAvailable } from "../support/helpers/assistant-fork";
import {
  scrollTimelineToNewestLoadedEdge,
  userScrollsTimelineToHistoryStart,
  scrollTimelineUntilOlderHistoryIsReachable,
} from "../support/helpers/timeline-pagination";
import {
  appendSettledTimelineTurns,
  createSettledMockAgent,
  createSmallAssistantPng,
  emitSettledAssistantImage,
  expectAssistantImageRendered,
} from "../support/helpers/assistant-images";

const IMAGE = {
  name: "message-submission.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
};
const PASTED_TEXT_SENTINEL = "Sent pasted attachment exact payload sentinel.";
const PASTED_TEXT_PAYLOAD = `${PASTED_TEXT_SENTINEL}\n`.repeat(256);

interface SubmissionScenario {
  existingPrompt: string;
}

interface DraftCreateScenario {
  workspaceId: string;
  agentCreatedDelay: Awaited<ReturnType<typeof delayBrowserAgentCreatedStatus>>;
}

interface RejectionScenario {
  errorMessage: string;
}

interface UnrelatedRunningScenario {
  gate: Awaited<ReturnType<typeof gateNextAgentMessage>>;
  agent: Awaited<ReturnType<typeof seedMockAgentWorkspace>>;
}

type TimelineClient = SeedDaemonClient & Pick<DaemonClient, "fetchAgentTimeline">;

const test = baseTest.extend<{
  submissionScenario: SubmissionScenario;
  draftCreateScenario: DraftCreateScenario;
  rejectionScenario: RejectionScenario;
  unrelatedRunningScenario: UnrelatedRunningScenario;
}>({
  submissionScenario: async ({ page }, provide, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    const workspace = await seedWorkspace({
      repoPrefix: `message-submission-layout-${testInfo.workerIndex}-`,
    });
    try {
      const agent = await createSettledMockAgent(workspace, "Message submission layout regression");
      await appendSettledTimelineTurns(workspace.client, agent, 80);
      const image = await createSmallAssistantPng(workspace, {
        alt: "Existing timeline image",
        fileName: "existing-timeline.png",
      });
      await emitSettledAssistantImage(workspace.client, agent, image);
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.id });
      await expectComposerVisible(page);
      await expectAgentIdle(page);
      const oldestPrompt = "image-history-turn-0: emit 1 coalesced agent stream updates";
      await scrollTimelineUntilOlderHistoryIsReachable(page, oldestPrompt);
      await scrollTimelineToNewestLoadedEdge(page);
      await expectAssistantImageRendered(page, image);
      await provide({
        existingPrompt:
          "Emit settled assistant image Markdown: ![Existing timeline image](existing-timeline.png)",
      });
    } finally {
      await workspace.cleanup();
    }
  },
  draftCreateScenario: async ({ page }, provide, testInfo) => {
    const agentCreatedDelay = await delayBrowserAgentCreatedStatus(page);
    const workspace = await seedWorkspace({
      repoPrefix: `message-create-handoff-${testInfo.workerIndex}-`,
    });
    await provide({ workspaceId: workspace.workspaceId, agentCreatedDelay });
    agentCreatedDelay.release();
    await workspace.cleanup();
  },
  rejectionScenario: async ({ page }, provide, testInfo) => {
    const errorMessage = "Requested mock prompt rejection";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `message-rejection-${testInfo.workerIndex}-`,
      title: "Message rejection regression",
      model: "ten-second-stream",
      featureValues: { mockPromptRejections: 1 },
    });
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    await provide({ errorMessage });
    await agent.cleanup();
  },
  unrelatedRunningScenario: async ({ page }, provide, testInfo) => {
    const gate = await gateNextAgentMessage(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `unrelated-running-${testInfo.workerIndex}-`,
      title: "Unrelated running transition",
      model: "one-minute-stream",
    });
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    await provide({ gate, agent });
    await agent.cleanup();
  },
});

function holdDraftWriteLock(): Promise<void> {
  const untilRelease = new Promise<void>((release) => {
    window.addEventListener("release-draft-lock", () => release(), { once: true });
  });
  return new Promise<void>((held, reject) => {
    void navigator.locks
      .request("paseo-drafts-owned:raw-write", () => {
        held();
        return untilRelease;
      })
      .catch(reject);
  });
}

async function submitMessageWithImage(
  page: Page,
  prompt: string,
  options?: { expectWorkingOnNextFrame?: boolean; allowDurablePreparation?: boolean },
): Promise<Locator> {
  await attachImageFromMenu(page, IMAGE);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
  await composer.fill(prompt);
  await exposeComposerToPage(page);
  const monitorActivity =
    options?.allowDurablePreparation && options.expectWorkingOnNextFrame !== false;
  if (monitorActivity) {
    await page.evaluate((submittedPrompt) => {
      const checkpoints: Array<{ working: boolean }> = [];
      const isVisible = (element: Element | null) => Boolean(element?.checkVisibility());
      const observer = new MutationObserver(() => {
        const row = Array.from(document.querySelectorAll('[data-testid="user-message"]')).find(
          (candidate) => candidate.textContent?.includes(submittedPrompt) && isVisible(candidate),
        );
        if (!row) return;
        checkpoints.push({
          working: isVisible(document.querySelector('[data-testid="turn-working-indicator"]')),
        });
      });
      (
        window as typeof window & {
          __submissionActivityProbe?: {
            checkpoints: typeof checkpoints;
            observer: MutationObserver;
          };
        }
      ).__submissionActivityProbe = { checkpoints, observer };
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    }, prompt);
  }
  try {
    await composer.press("Enter");
    const nextFrame = await composer.evaluate(
      (composerElement, submittedPrompt) =>
        new Promise<{
          rowPresent: boolean;
          workingPresent: boolean;
          visibleRow: boolean;
          visibleWorking: boolean;
          composerValue: string | null;
          attachmentPresent: boolean;
          preparing: boolean;
          stopPresent: boolean;
        }>((resolve) => {
          requestAnimationFrame(() => {
            const rows = Array.from(document.querySelectorAll('[data-testid="user-message"]'));
            const isVisible = (element: Element | null) => Boolean(element?.checkVisibility());
            const working = document.querySelector('[data-testid="turn-working-indicator"]');
            resolve({
              rowPresent: rows.some((row) => row.textContent?.includes(submittedPrompt)),
              workingPresent: Boolean(working),
              visibleRow: rows.some(
                (row) => row.textContent?.includes(submittedPrompt) && isVisible(row),
              ),
              visibleWorking: isVisible(working),
              composerValue: window.__readComposerText?.(composerElement) ?? null,
              attachmentPresent: Boolean(
                document.querySelector('[data-testid="composer-image-attachment-pill"]'),
              ),
              preparing:
                composerElement.getAttribute("aria-readonly") === "true" &&
                isVisible(
                  composerElement
                    .closest('[data-testid="composer-root"]')
                    ?.querySelector('[role="progressbar"]') ?? null,
                ),
              stopPresent: isVisible(
                document.querySelector('[role="button"][aria-label="Stop agent"]'),
              ),
            });
          });
        }),
      prompt,
    );
    const userMessage = page.getByTestId("user-message").filter({ hasText: prompt }).last();
    if (options?.allowDurablePreparation) {
      expect(nextFrame.composerValue).toBe("");
      expect(nextFrame.attachmentPresent).toBe(false);
      if (nextFrame.visibleRow && monitorActivity) {
        expect(nextFrame.visibleWorking).toBe(true);
      } else if (!nextFrame.visibleRow && !nextFrame.visibleWorking) {
        // A locally preparing attempt is not yet an interruptible daemon turn.
        expect(nextFrame.preparing).toBe(true);
        expect(nextFrame.stopPresent).toBe(false);
      }
      await expect(userMessage).toBeVisible();
      if (monitorActivity) await expectInlineWorkingIndicator(page);
      await expect(
        userMessage.getByRole("button", { name: "Open image attachment" }),
      ).toBeVisible();
      if (monitorActivity) {
        const checkpoints = await page.evaluate(() => {
          const probe = (
            window as typeof window & {
              __submissionActivityProbe?: {
                checkpoints: Array<{ working: boolean }>;
                observer: MutationObserver;
              };
            }
          ).__submissionActivityProbe;
          if (!probe) throw new Error("Submission activity probe was not installed");
          probe.observer.disconnect();
          return probe.checkpoints;
        });
        expect(checkpoints.length).toBeGreaterThan(0);
        expect(checkpoints.filter((checkpoint) => !checkpoint.working)).toEqual([]);
      }
    } else {
      expect({
        rowPresent: nextFrame.rowPresent,
        composerValue: nextFrame.composerValue,
        attachmentPresent: nextFrame.attachmentPresent,
      }).toEqual({
        rowPresent: true,
        composerValue: "",
        attachmentPresent: false,
      });
      if (options?.expectWorkingOnNextFrame ?? true) {
        expect(nextFrame.workingPresent).toBe(true);
      }
    }
    return userMessage;
  } finally {
    if (monitorActivity) {
      await page
        .evaluate(() => {
          const scope = window as typeof window & {
            __submissionActivityProbe?: { observer: MutationObserver };
          };
          scope.__submissionActivityProbe?.observer.disconnect();
          delete scope.__submissionActivityProbe;
        })
        .catch(() => undefined);
    }
  }
}

async function submitImageOnlyMessage(page: Page): Promise<Locator> {
  await attachImageFromMenu(page, IMAGE);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  await page.getByRole("textbox", { name: "Message agent..." }).first().press("Enter");
  const userMessage = page.getByTestId("user-message").last();
  await expect(userMessage).toBeVisible();
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
  return userMessage;
}

async function pasteLongTextAttachment(page: Page): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
  const prevented = await composer.evaluate((input, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    // Firefox ignores clipboardData in the constructor for synthetic paste events.
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  }, PASTED_TEXT_PAYLOAD);
  expect(prevented).toBe(true);
  await expect(page.getByTestId("composer-pasted-text-attachment-pill")).toBeVisible();
}

async function assertMixedAttachmentGeometry(input: {
  row: Locator;
  image: Locator;
  text: Locator;
  messageText: Locator;
  sameRow: boolean;
}): Promise<void> {
  await expect(input.row).toBeVisible();
  await expect(input.image).toBeVisible();
  await expect(input.text).toBeVisible();
  await expect(input.messageText).toBeVisible();
  const [rowBox, imageBox, textBox, messageBox] = await Promise.all([
    input.row.boundingBox(),
    input.image.boundingBox(),
    input.text.boundingBox(),
    input.messageText.boundingBox(),
  ]);
  if (!rowBox || !imageBox || !textBox || !messageBox) {
    throw new Error("Mixed attachment geometry was not measurable");
  }
  if (input.sameRow) {
    expect(Math.abs(imageBox.y - textBox.y)).toBeLessThanOrEqual(1);
  }
  const rowRight = rowBox.x + rowBox.width;
  const rowBottom = rowBox.y + rowBox.height;
  expect(imageBox.x).toBeGreaterThanOrEqual(rowBox.x - 1);
  expect(textBox.x).toBeGreaterThanOrEqual(rowBox.x - 1);
  expect(imageBox.x + imageBox.width).toBeLessThanOrEqual(rowRight + 1);
  expect(textBox.x + textBox.width).toBeLessThanOrEqual(rowRight + 1);
  expect(imageBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
  expect(textBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
  expect(imageBox.y + imageBox.height).toBeLessThanOrEqual(rowBottom + 1);
  expect(textBox.y + textBox.height).toBeLessThanOrEqual(rowBottom + 1);
  const overlapsHorizontally =
    Math.min(imageBox.x + imageBox.width, textBox.x + textBox.width) >
    Math.max(imageBox.x, textBox.x);
  const overlapsVertically =
    Math.min(imageBox.y + imageBox.height, textBox.y + textBox.height) >
    Math.max(imageBox.y, textBox.y);
  expect(overlapsHorizontally && overlapsVertically).toBe(false);
  expect(messageBox.y).toBeGreaterThanOrEqual(rowBottom);
}

async function expectPendingSubmission(page: Page, userMessage: Locator): Promise<void> {
  await expect(userMessage).toBeVisible();
  await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
  await expectComposerText(page, "");
  await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
  await expect(userMessage.getByTestId("user-message-timestamp")).toBeAttached();
  await expect(userMessage.getByTestId("user-message-trailing-row")).toHaveCSS("opacity", "0");
  await expect(userMessage).toHaveAttribute("aria-busy", "true");
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
}

async function beginTimelineRowStabilityCheck(
  page: Page,
  timelineRow: Locator,
): Promise<() => Promise<void>> {
  await expect(timelineRow).toBeVisible();
  await timelineRow.evaluate((initialRow) => {
    const state = {
      active: true,
      lastTop: initialRow.getBoundingClientRect().top,
      largestDownwardShift: 0,
      sawMissing: false,
      sawHidden: false,
    };
    const windowState = window as unknown as Record<string, unknown>;
    windowState.__messageSubmissionTimelineRowStability = state;
    const checkFrame = () => {
      if (!state.active) return;
      if (!initialRow.isConnected) {
        state.sawMissing = true;
        requestAnimationFrame(checkFrame);
        return;
      }
      if (!initialRow.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        state.sawHidden = true;
      }
      const top = initialRow.getBoundingClientRect().top;
      state.largestDownwardShift = Math.max(state.largestDownwardShift, top - state.lastTop);
      state.lastTop = top;
      requestAnimationFrame(checkFrame);
    };
    requestAnimationFrame(checkFrame);
  });

  return async () => {
    const result = await page.evaluate(() => {
      const windowState = window as unknown as Record<string, unknown>;
      const state = windowState.__messageSubmissionTimelineRowStability as
        | {
            active: boolean;
            largestDownwardShift: number;
            sawMissing: boolean;
            sawHidden: boolean;
          }
        | undefined;
      if (!state) throw new Error("Timeline-row stability check was not started");
      state.active = false;
      delete windowState.__messageSubmissionTimelineRowStability;
      return {
        largestDownwardShift: state.largestDownwardShift,
        sawMissing: state.sawMissing,
        sawHidden: state.sawHidden,
      };
    });
    expect(result.sawMissing).toBe(false);
    expect(result.sawHidden).toBe(false);
    expect(result.largestDownwardShift).toBeLessThanOrEqual(2);
  };
}

async function submitMessageThatWillBeRejected(page: Page, prompt: string): Promise<void> {
  await attachImageFromMenu(page, IMAGE);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
  await composer.fill(prompt);
  await composer.press("Enter");
}

async function expectRejectedSubmissionRestored(
  page: Page,
  input: { prompt: string; errorMessage: string; preservesActiveTurn?: boolean },
): Promise<void> {
  await expect(page.getByRole("alert").filter({ hasText: input.errorMessage })).toBeVisible({
    timeout: 30_000,
  });
  await expectComposerText(page, input.prompt);
  await expectComposerEditable(page);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  if (input.preservesActiveTurn) {
    await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
    return;
  }
  await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
  await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
}

async function retryRestoredSubmission(page: Page, prompt: string): Promise<void> {
  await page.getByRole("textbox", { name: "Message agent..." }).first().press("Enter");
  const attempts = page.getByTestId("user-message").filter({ hasText: prompt });
  await expect(attempts).toHaveCount(2);
  const userMessage = attempts.last();
  await expect(userMessage).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
  await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
}

async function expectRejectedPromptBeforeError(page: Page, prompt: string, errorMessage: string) {
  const messages = page.getByTestId("user-message").or(page.getByTestId("assistant-message"));
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(0)).toContainText(prompt);
  await expect(messages.nth(1)).toContainText(`[System Error] ${errorMessage}`);
}

async function configureSteerInSettings(page: Page): Promise<void> {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+Comma`);
  await expect(page).toHaveURL(/\/settings\/general$/);
  await selectSteerInSettings(page);
}

async function selectSteerInSettings(page: Page): Promise<void> {
  await selectSendBehaviorInSettings(page, "Steer", "steer");
}

/** Steer is the default, so the interrupt path only gets exercised by opting back into it. */
async function configureInterruptInSettings(page: Page): Promise<void> {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+Comma`);
  await expect(page).toHaveURL(/\/settings\/general$/);
  await selectSendBehaviorInSettings(page, "Interrupt", "interrupt");
}

async function selectSendBehaviorInSettings(
  page: Page,
  behaviorLabel: string,
  stored: string,
): Promise<void> {
  await openSettingsSection(page, "chat");
  await page.getByRole("button", { name: /^Default send: / }).click();
  await page.getByRole("menuitem", { name: behaviorLabel, exact: true }).click();
  await expect
    .poll(async () => {
      const raw = await page.evaluate(() => localStorage.getItem("@paseo:app-settings"));
      return raw ? (JSON.parse(raw) as { sendBehavior?: unknown }).sendBehavior : null;
    })
    .toBe(stored);
}

async function replaySteeredSleepTurnInBrowser(
  page: Page,
  testInfo: { workerIndex: number },
  shape: "claude" | "codex",
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  gate.holdNextShellToolCall("completed");
  await gotoAppShell(page);
  await openSettings(page);
  await selectSteerInSettings(page);
  const agent = await startRunningMockAgent(page, {
    prefix: `steer-replay-${shape}-${testInfo.workerIndex}-`,
    model: "ten-second-stream",
    prompt: `Replay a ${shape}-shaped foreground shell tool call while the user steers this turn.`,
  });
  try {
    await expect(page.getByTestId("tool-call-badge").last()).toBeVisible({ timeout: 30_000 });
    await expectComposerVisible(page);
    await submitMessage(page, "hello");

    await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: /^Worked for/ })).toHaveCount(1);
    await expectInFlightForkAvailable(page);

    await gate.waitForHeldServerMessage();
    gate.releaseHeldServerMessage();
    await agent.client.waitForFinish(agent.agentId, 30_000);

    await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: /^Worked for/ })).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Fork chat" }).last()).toBeVisible();
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function queueMessage(page: Page, prompt: string): Promise<void> {
  await fillComposerDraft(page, prompt);
  await sendDraftToQueue(page);
}

async function expectUncertainQueuedSubmissionRetained(page: Page, prompt: string): Promise<void> {
  const reviewPills = page.getByTestId("composer-submission-needs-review");
  await expect(reviewPills).toHaveCount(1);
  await expect(reviewPills.first()).toBeVisible();
  await reviewPills.first().click();
  const sheet = page.getByTestId("composer-submission-recovery-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("composer-submission-recovery-preview")).toHaveText(prompt);
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toHaveCount(0);
  // An unknown enqueue outcome may already be held by the host. Keep the
  // composer cleared and the exact checkpoint inspectable rather than
  // replaying the text into a possible duplicate send.
  await expectComposerText(page, "");
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);
}

async function expectFailedSubmissionRestored(page: Page, prompt: string): Promise<void> {
  await expectComposerText(page, prompt);
  await expectComposerEditable(page);
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);
}

async function expectInterruptedTurnOrderAfterReconnect(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-reconnect-${testInfo.workerIndex}-`,
    title: "Submission reconnect ordering",
    model: "one-minute-stream",
  });
  const prompt = "Emit 3 coalesced agent stream updates.";
  try {
    await page.goto("/settings/general");
    await selectSendBehaviorInSettings(page, "Interrupt", "interrupt");
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Start the turn that will be interrupted.");
    await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible();
    await expect(page.getByText("Cycle 1", { exact: true })).toBeVisible();
    gate.setAgentStreamSuppressed(true);
    await submitMessage(page, prompt);
    const promptRow = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(promptRow).toBeVisible();
    await gate.waitForServerMessage("send_agent_message_response");
    await gate.waitForAgentStreamEvent("turn_canceled");
    await gate.drop();
    await agent.client.waitForFinish(agent.agentId, 30_000);
    gate.setAgentStreamSuppressed(false);
    gate.forceNextTimelineEpochReset();
    gate.restoreFresh();
    await gate.waitForServerMessage("fetch_agent_timeline_response", 2);
    const response = page.getByTestId("assistant-message").filter({ hasText: "stress-update-2" });
    await expect(promptRow).toBeVisible();
    await expect(response).toBeVisible();
    await expectRenderedBefore(promptRow, response);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function visitEvictionWorkspaces(
  page: Page,
  agents: readonly { agentId: string; workspaceId: string }[],
): Promise<void> {
  const serverId = getServerId();
  for (const agent of agents) {
    await switchWorkspaceViaSidebar({ page, serverId, workspaceId: agent.workspaceId });
    await expectWorkspaceTabVisible(page, agent.agentId);
    await expectComposerVisible(page);
  }
}

async function expectHiddenStreamingSubmissionOrderAfterWorkspaceEviction(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const subscriptions = observeTimelineSubscriptions(page);
  const gate = await installDaemonWebSocketGate(page);
  const target = await seedMockAgentWorkspace({
    repoPrefix: `submission-hidden-stream-${testInfo.workerIndex}-`,
    title: "Hidden streaming submission",
    model: "ten-second-stream",
  });
  const evictionAgents = await Promise.all(
    Array.from({ length: WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES }, (_unused, index) =>
      seedMockAgentWorkspace({
        repoPrefix: `submission-workspace-eviction-${testInfo.workerIndex}-${index}-`,
        title: `Workspace eviction ${index + 1}.`,
      }),
    ),
  );
  const prompt = "Keep this hidden image prompt before its streaming output.";
  const targetDeckEntry = workspaceDeckEntryLocator(page, getServerId(), target.workspaceId);
  const openAgentIds = [target.agentId, ...evictionAgents.map((agent) => agent.agentId)];

  try {
    await openAgentRoute(page, target);
    await expectComposerVisible(page);
    // Open every chat before holding output. Adding chats replaces the timeline
    // subscription and retires the IDs stamped on already-buffered frames.
    await visitEvictionWorkspaces(page, evictionAgents);
    await subscriptions.waitForSubscribedAgents(openAgentIds);
    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: target.workspaceId,
    });
    await expectWorkspaceTabVisible(page, target.agentId);
    await expectComposerVisible(page);
    const subscriptionRequests = gate.getClientRequestCount(
      "agent.timeline.set_subscription.request",
    );

    const userMessageCount = gate.getAgentStreamItemCount("user_message");
    gate.setAgentStreamItemSuppressed("user_message", true);
    gate.holdNextAgentStreamEvent("turn_started");
    const promptRow = await submitMessageWithImage(page, prompt, {
      expectWorkingOnNextFrame: false,
      allowDurablePreparation: true,
    });
    await gate.waitForAgentStreamItem("user_message", userMessageCount + 1);
    await gate.waitForHeldAgentStreamEvent("turn_started");
    await expectInlineWorkingIndicator(page);
    // Finish production before navigation so passing cannot depend on late
    // chunks arriving after the final workspace switch.
    await target.client.waitForFinish(target.agentId, 30_000);

    // Navigate inside the app: a document reload discards the retained deck and
    // adds startup history fetches, so it cannot prove eviction/resume behavior.
    await visitEvictionWorkspaces(page, evictionAgents);
    await expect(targetDeckEntry).toHaveCount(0);
    await subscriptions.waitForSubscribedAgents(openAgentIds);
    expect(gate.getClientRequestCount("agent.timeline.set_subscription.request")).toBe(
      subscriptionRequests,
    );
    const requestsBeforeRelease = rememberTimelineRequestCounts(gate, target.agentId);
    gate.releaseHeldAgentStreamEvent("turn_started");
    // The chat never saw the hidden prompt's live row, so the reply's first row is a gap.
    // The chat recovers the missing rows once, while its workspace is still evicted.
    await expect
      .poll(() => gate.getTimelineRequestCount("after", target.agentId))
      .toBe(requestsBeforeRelease.after + 1);
    await gate.waitForServerMessage(
      "fetch_agent_timeline_response",
      gate.getClientRequestCount("fetch_agent_timeline_request"),
    );
    const requestsBeforeReturn = rememberTimelineRequestCounts(gate, target.agentId);
    await waitForWorkspaceInSidebar(page, {
      serverId: getServerId(),
      workspaceId: target.workspaceId,
    });
    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: target.workspaceId,
    });
    await expectComposerVisible(page);
    await subscriptions.waitForSubscribedAgents(openAgentIds);

    const responseStart = page.getByText("Cycle 1", { exact: true });
    const response = page.getByText("(end of synthetic stream)", { exact: true }).last();
    await expect(promptRow).toBeVisible();
    await expect(responseStart).toBeVisible();
    await expect(response).toBeVisible();
    await expectRenderedBefore(promptRow, responseStart);
    await expectRenderedBefore(promptRow, response);
    // Open chats stay subscribed when their workspace view is evicted. Returning
    // uses that live timeline without another resume check or startup tail fetch.
    expect(rememberTimelineRequestCounts(gate, target.agentId)).toEqual(requestsBeforeReturn);
  } finally {
    gate.setAgentStreamItemSuppressed("user_message", false);
    gate.restore();
    await Promise.all([...evictionAgents.map((agent) => agent.cleanup()), target.cleanup()]);
  }
}

async function expectCompletedSubmissionClearsAfterMissedRunningTransition(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-missed-running-${testInfo.workerIndex}-`,
    title: "Submission missed running transition",
    model: "e2e-fast-stream",
  });
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.holdNextClientRequest("send_agent_message_request");
    const userMessage = await submitImageOnlyMessage(page);
    await gate.waitForHeldClientRequest();
    gate.setServerMessageSuppressed("agent_status", true);
    gate.setServerMessageSuppressed("agent_update", true);
    gate.releaseHeldClientRequest();
    await gate.waitForServerMessage("send_agent_message_response");
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
    await gate.drop();
    await agent.client.waitForFinish(agent.agentId, 30_000);
    gate.setServerMessageSuppressed("agent_status", false);
    gate.setServerMessageSuppressed("agent_update", false);
    gate.restoreFresh();
    await gate.waitForServerMessage("fetch_agent_timeline_response", 2);
    await expect(page.getByText("(end of synthetic stream)", { exact: true }).last()).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectProviderAcknowledgementBeforeRpcAcceptanceSettlesSubmission(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-ack-before-rpc-${testInfo.workerIndex}-`,
    title: "Submission acknowledgement before RPC",
    model: "e2e-fast-stream",
  });
  const prompt = "Settle this provider-acknowledged submission.";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.setServerMessageSuppressed("agent_status", true);
    gate.setServerMessageSuppressed("agent_update", true);
    gate.holdNextServerMessage("send_agent_message_response");
    const userMessage = await submitMessageWithImage(page, prompt, {
      allowDurablePreparation: true,
    });
    await gate.waitForHeldServerMessage();
    await gate.waitForAgentStreamItem("user_message");
    await gate.waitForAgentStreamEvent("turn_started");
    gate.releaseHeldServerMessage();
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
    await gate.drop();
    await expectInlineWorkingIndicator(page);
    await expect(userMessage).toHaveAttribute("aria-busy", "false");

    await agent.client.waitForFinish(agent.agentId, 30_000);
    gate.setServerMessageSuppressed("agent_status", false);
    gate.setServerMessageSuppressed("agent_update", false);
    gate.restoreFresh();
    await expectVisibleAgentSurfacesIdle(page);
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectLegacyAssistantStartsAfterInterruptedPrompt(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-legacy-assistant-${testInfo.workerIndex}-`,
    title: "Legacy assistant interrupt boundary",
    model: "one-minute-stream",
  });
  // Give the replacement its own assistant text so a prior turn can never satisfy the check.
  const prompt = "Emit 3 coalesced agent stream updates.";
  try {
    await page.goto("/settings/general");
    await selectSendBehaviorInSettings(page, "Interrupt", "interrupt");
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Start the interrupted answer.");
    await expect(page.getByText("Cycle 1", { exact: true })).toBeVisible();
    gate.setAssistantMessageIdsStripped(true);
    gate.setAgentStreamEventSuppressed("turn_canceled", true);
    await submitMessage(page, prompt);
    await gate.waitForAgentStreamEvent("turn_canceled");
    const promptRow = page.getByTestId("user-message").filter({ hasText: prompt });
    const replacementAnswer = page
      .getByTestId("assistant-message")
      .filter({ hasText: "stress-update-2" });
    await expect(promptRow).toBeVisible();
    await expect(replacementAnswer).toBeVisible({ timeout: 30_000 });
    await expectRenderedBefore(promptRow, replacementAnswer);
  } finally {
    gate.setAssistantMessageIdsStripped(false);
    gate.setAgentStreamEventSuppressed("turn_canceled", false);
    await agent.cleanup();
  }
}

async function expectStaleCanonicalPagePreservesNewerLiveOutput(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-stale-canonical-${testInfo.workerIndex}-`,
    title: "Stale canonical page race",
    model: "one-minute-stream",
  });
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "End the snapshot at a tool call.");
    await awaitToolCall(page, "read");
    await page
      .getByRole("button", { name: /stop|cancel/i })
      .first()
      .click();
    await expectAgentIdle(page);

    gate.holdNextServerMessage("fetch_agent_timeline_response");
    gate.requestTimelineTail(agent.agentId);
    await gate.waitForHeldServerMessage();
    gate.truncateHeldTimelineAfterLast("tool_call");
    expect(gate.getHeldTimelineLastItemType()).toBe("tool_call");

    const nextPrompt = "Stream after the stale snapshot.";
    await agent.client.sendAgentMessage(agent.agentId, nextPrompt);
    const nextPromptRow = page.getByTestId("user-message").filter({ hasText: nextPrompt });
    const liveAssistant = nextPromptRow.locator(
      'xpath=following::*[@data-testid="assistant-message"][1]',
    );
    await expect(nextPromptRow).toBeVisible();
    await expect(liveAssistant).toContainText("Cycle 1");
    gate.releaseHeldServerMessage();
    await expect(liveAssistant).toContainText("Cycle 1");
  } finally {
    await agent.cleanup();
  }
}

async function expectCanonicalOrderWinsAcrossOverlappingClients(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-cross-client-order-${testInfo.workerIndex}-`,
    title: "Cross-client submission order",
    model: "ten-second-stream",
  });
  const localPrompt = "Send this after the other client turn.";
  const remotePrompt = "Commit this other client turn first.";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.holdNextClientRequest("send_agent_message_request");
    const localRow = await submitMessageWithImage(page, localPrompt, {
      allowDurablePreparation: true,
    });
    await gate.waitForHeldClientRequest();

    await agent.client.sendAgentMessage(agent.agentId, remotePrompt);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    const remoteRow = page.getByTestId("user-message").filter({ hasText: remotePrompt });
    await expect(remoteRow).toBeVisible();

    const userMessageCount = gate.getAgentStreamItemCount("user_message");
    gate.releaseHeldClientRequest();
    await gate.waitForAgentStreamItem("user_message", userMessageCount + 1);
    await expect(localRow).toHaveAttribute("aria-busy", "false");
    await expect(localRow.getByRole("button", { name: "Open image attachment" })).toBeVisible();
    await expect
      .poll(async () => {
        const localElement = await localRow.elementHandle();
        if (!localElement) return false;
        return remoteRow.evaluate(
          (remoteElement, localNode) =>
            Boolean(
              remoteElement.compareDocumentPosition(localNode) & Node.DOCUMENT_POSITION_FOLLOWING,
            ),
          localElement,
        );
      })
      .toBe(true);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectDaemonHandledSubmissionSurvivesReload(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `daemon-handled-submission-${testInfo.workerIndex}-`,
    title: "Daemon-handled submission",
  });
  const prompt = "/mock handled-command";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    await submitMessage(page, prompt);
    const command = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(command).toHaveAttribute("aria-busy", "false");
    await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);

    await page.reload();
    await expectComposerVisible(page);
    await expect(command).toBeVisible();
    await expect(command).toHaveAttribute("aria-busy", "false");
    await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
  } finally {
    await agent.cleanup();
  }
}

async function expectOldHostSubmissionBehavior(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  gate.setCanonicalSubmittedPromptsStripped(true);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `old-host-submission-${testInfo.workerIndex}-`,
    title: "Old host submission",
  });
  const prompt = "/mock handled-command";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.holdNextClientRequest("send_agent_message_request");
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await exposeComposerToPage(page);
    const readFrame = () =>
      composer.evaluate(
        (input, submittedPrompt) =>
          new Promise<{
            text: string | null;
            rows: (string | null)[];
            working: boolean;
            preparing: boolean;
          }>((resolve) => {
            requestAnimationFrame(() => {
              const rows = Array.from(document.querySelectorAll('[data-testid="user-message"]'))
                .filter(
                  (row) => row.textContent?.includes(submittedPrompt) && row.checkVisibility(),
                )
                .map((row) => row.getAttribute("aria-busy"));
              const root = input.closest('[data-testid="composer-root"]');
              resolve({
                text: window.__readComposerText?.(input) ?? null,
                rows,
                working: Boolean(document.querySelector('[data-testid="turn-working-indicator"]')),
                preparing: Boolean(root?.querySelector('[role="progressbar"]')?.checkVisibility()),
              });
            });
          }),
        prompt,
      );
    await composer.fill(prompt);
    await composer.press("Enter");
    const first = await readFrame();
    expect(first.text).toBe("");
    expect(first.working).toBe(false);
    if (first.rows.length === 0) expect(first.preparing).toBe(true);
    else expect(first.rows).toEqual(["false"]);

    // At dispatch the durable reservation is complete and the host has yet to see the request.
    await gate.waitForHeldClientRequest();
    const held = await readFrame();
    expect(held.rows).toEqual(["false"]);
    expect(held.working).toBe(false);
    expect(gate.getClientRequestCount("send_agent_message_request")).toBe(1);
    expect(gate.getClientRequestCount("cancel_agent_request")).toBe(0);
    gate.releaseHeldClientRequest();
    const command = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(command).toHaveCount(1);
    await expect(command).toHaveAttribute("aria-busy", "false");
    await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectRenderedBefore(first: Locator, second: Locator): Promise<void> {
  const secondElement = await second.elementHandle();
  if (!secondElement) throw new Error("Expected the second timeline item to be rendered");
  expect(
    await first.evaluate(
      (firstElement, secondNode) =>
        Boolean(
          firstElement.compareDocumentPosition(secondNode) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      secondElement,
    ),
  ).toBe(true);
}

async function openWorkspaceDraft(page: Page, workspaceId: string): Promise<void> {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await waitForWorkspaceTabsVisible(page);
  await createAgentTabFromMenu(page);
  await expectComposerVisible(page);
}

async function readSubmittedClientMessageIds({
  client,
  agentId,
  text,
}: {
  client: TimelineClient;
  agentId: string;
  text: string;
}): Promise<string[]> {
  const timeline = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 100 });
  const ids: string[] = [];
  for (const { item } of timeline.entries) {
    if (item.type !== "user_message" || item.text !== text) continue;
    if (typeof item.clientMessageId === "string" && item.clientMessageId.length > 0) {
      ids.push(item.clientMessageId);
    }
  }
  return ids;
}

async function expectNoSubmissionRecoveryPill(page: Page): Promise<void> {
  await expect(page.getByTestId("composer-submission-needs-review")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Inspect retained submission checkpoint" }),
  ).toHaveCount(0);
}

async function expectCreatedAgentHandoff(
  page: Page,
  prompt: string,
  userMessage: Locator,
): Promise<void> {
  await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
  await expect(page.getByTestId(/^workspace-tab-agent_/).first()).toBeVisible({ timeout: 30_000 });
  await expect(userMessage).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
  await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(1);
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
}

interface DraftCreatePendingSubmission {
  prompt: string;
  userMessage: Locator;
}

async function beginDraftCreateSubmission(
  page: Page,
  scenario: DraftCreateScenario,
): Promise<DraftCreatePendingSubmission> {
  await openWorkspaceDraft(page, scenario.workspaceId);
  await selectModel(page, "one-minute-stream");
  const prompt = "Keep this row through create handoff.";
  const userMessage = await submitMessageWithImage(page, prompt);
  await scenario.agentCreatedDelay.waitForCreateRequest();
  await scenario.agentCreatedDelay.waitForDelayedCreatedStatus();
  await expectPendingSubmission(page, userMessage);
  return { prompt, userMessage };
}

async function completeDraftCreateSubmission(
  page: Page,
  scenario: DraftCreateScenario,
  pending: DraftCreatePendingSubmission,
): Promise<void> {
  scenario.agentCreatedDelay.release();
  await expectCreatedAgentHandoff(page, pending.prompt, pending.userMessage);
}

test.describe("Agent message submission", () => {
  test("settles an immediately interrupted first prompt", async ({ page }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-immediate-interrupt-${testInfo.workerIndex}-`,
    });
    const prompt = "Withhold synthetic user message until interrupted.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      await expectAgentReadyToInterrupt(page);
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();

      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await expect(page.getByText("(end of synthetic stream)", { exact: true })).toHaveCount(0);
      await expectVisibleAgentSurfacesIdle(page);
      await expectComposerEditable(page);

      await page.reload();
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false");
      await expectVisibleAgentSurfacesIdle(page);
      await expectComposerEditable(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps canonical prompts through early echoes, reload, and later turns", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-echo-before-accept-${testInfo.workerIndex}-`,
    });
    const prompt = "Emit synthetic user message before accepting turn.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      await expectAgentReadyToInterrupt(page);
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await expectVisibleAgentSurfacesIdle(page);

      await page.reload();
      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false");
      await expectVisibleAgentSurfacesIdle(page);
      for (const [index, nextPrompt] of [
        "emit 1 coalesced agent stream updates for the second turn.",
        "emit 1 coalesced agent stream updates for the third turn.",
      ].entries()) {
        await submitMessage(page, nextPrompt);
        await expect(page.getByText(nextPrompt, { exact: true })).toBeVisible();
        await expectVisibleAgentSurfacesIdle(page);
        await expectComposerEditable(page);
        await expect(page.getByTestId("user-message")).toHaveCount(index + 2);
      }
      await fillComposerDraft(page, "Keep this unsent draft.");
      await composerLocator(page).blur();
      await expect(page.getByTestId("user-message")).toHaveCount(3);
      await expectComposerEditable(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("enriches a visible prompt when the provider identity arrives later", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-late-provider-identity-${testInfo.workerIndex}-`,
    });
    const prompt = "Delay synthetic user message by 2000ms.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });

      await submittedPrompt.hover();
      await expect(submittedPrompt.getByTestId("rewind-menu-trigger")).toBeVisible({
        timeout: 5_000,
      });
      await expect(submittedPrompt).toHaveCount(1);
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await expectVisibleAgentSurfacesIdle(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps one prompt when a delayed provider echo belongs to a large whole turn", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-echo-past-tail-${testInfo.workerIndex}-`,
    });
    const prompt = "Emit 205 assistant messages before synthetic user message.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      // Wait for the turn to settle before scrolling back to the prompt: 205 assistant messages
      // can scroll the prompt out of LegendList's virtualized viewport before the delayed echo arrives.
      await expectVisibleAgentSurfacesIdle(page);
      await userScrollsTimelineToHistoryStart(page);
      await expect(submittedPrompt).toBeVisible();
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await page.reload();

      // The complete turn arrives on reload; scrolling mounts its oldest rows
      // without requiring another page or an increase in total content height.
      await userScrollsTimelineToHistoryStart(page);
      await expect(submittedPrompt).toBeVisible();
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false");
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps one Stop action while submitting into a running agent", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-running-action-",
      title: "Running submission action",
      model: "one-minute-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, "Keep running while the next prompt is submitted.");
      await expectAgentReadyToInterrupt(page);

      gate.holdNextClientRequest("send_agent_message_request");
      await fillComposerDraft(page, "Replace the running turn without duplicating its action.");
      await expect(page.getByRole("button", { name: "Send and steer", exact: true })).toHaveCount(
        1,
      );
      await expect(page.getByRole("button", { name: "Stop agent", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Interrupt agent", exact: true })).toHaveCount(
        0,
      );
      await composerLocator(page).press("Enter");
      await gate.waitForHeldClientRequest();

      await expect(page.getByRole("button", { name: "Stop agent", exact: true })).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Interrupt agent", exact: true })).toHaveCount(
        0,
      );

      gate.releaseHeldClientRequest();
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("makes the next queued turn interruptible after cancellation settles", async ({ page }) => {
    const title = "Queued turn after interrupt";
    const secondPrompt = "Run the queued turn after interruption.";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-queued-after-interrupt-",
      title,
      model: "one-minute-stream",
    });
    try {
      const gate = await installDaemonWebSocketGate(page);
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, "Keep running until the queued turn is ready.");
      await expectRunningAgentChrome(page, title);
      await queueMessage(page, secondPrompt);
      await expect(page.getByRole("button", { name: "Send queued message now" })).toBeVisible();

      gate.holdNextServerMessage("cancel_agent_response");
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await gate.waitForHeldServerMessage();
      await page.getByRole("button", { name: "Send queued message now" }).click();

      await expect(page.getByTestId("user-message").filter({ hasText: secondPrompt })).toHaveCount(
        1,
      );
      await expectRunningAgentChrome(page, title);
      await expectAgentReadyToInterrupt(page);

      gate.holdNextClientRequest("cancel_agent_request");
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await gate.waitForHeldClientRequest();
      await expect(
        page.getByRole("button", { name: "Canceling agent", exact: true }),
      ).toBeVisible();

      gate.releaseHeldServerMessage();
      await expect(
        page.getByRole("button", { name: "Canceling agent", exact: true }),
      ).toBeVisible();
      gate.releaseHeldClientRequest();
      await expectVisibleAgentSurfacesIdle(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("allows Stop again while the first cancellation is outstanding", async ({ page }) => {
    const title = "Pending cancellation";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-second-stop-",
      title,
      git: false,
      model: "one-minute-stream",
    });
    const gate = await installDaemonWebSocketGate(page);
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await expect(page.getByTestId("composer-root")).toHaveAttribute(
        "data-submission-recovery-state",
        "ready",
      );
      await agent.client.sendAgentMessage(agent.agentId, "Wait for the second Stop.");
      await expect(page.getByRole("button", { name: "Stop agent", exact: true })).toBeVisible();
      gate.holdNextClientRequest("cancel_agent_request");
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await gate.waitForHeldClientRequest();
      await page.getByRole("button", { name: "Canceling agent", exact: true }).click();
      await expect.poll(() => gate.getClientRequestCount("cancel_agent_request")).toBe(2);
      const cancellations = gate.getClientRequests("cancel_agent_request");
      expect(cancellations.map((request) => request.agentId)).toEqual([
        agent.agentId,
        agent.agentId,
      ]);
      gate.releaseHeldClientRequest();
      await expect
        .poll(async () => (await agent.client.fetchAgent({ agentId: agent.agentId }))?.agent.status)
        .toBe("idle");
      await expect(page.getByRole("button", { name: /stop agent|canceling agent/i })).toHaveCount(
        0,
      );
      expect(gate.getClientRequestCount("send_agent_message_request")).toBe(0);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("shows every agent surface idle after interrupting a submitted turn", async ({ page }) => {
    const title = "Interrupted submission";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-interrupt-",
      title,
      model: "one-minute-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, "Interrupt this submitted turn.");
      await expectRunningAgentChrome(page, title);
      await waitForMockAgentRunning(agent);

      await cancelAgent(page);

      await expectAgentSurfacesIdle(page, title);
    } finally {
      await agent.cleanup();
    }
  });

  test("reconciles every agent surface when interrupt completion is missed", async ({ page }) => {
    const subscriptions = observeTimelineSubscriptions(page);
    const gate = await installDaemonWebSocketGate(page);
    const title = "Missed interrupt completion";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-missed-interrupt-",
      title,
      model: "one-minute-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      // The daemon sends turn_canceled only to a subscribed client, and the composer accepts
      // input before the app subscribes.
      await subscriptions.waitForSubscribedAgents([agent.agentId], { match: "includes" });
      await submitMessage(page, "Interrupt without delivering the terminal event.");
      await expectRunningAgentChrome(page, title);
      await waitForMockAgentRunning(agent);
      gate.setAgentStreamEventSuppressed("turn_canceled", true);

      await cancelAgent(page);
      await gate.waitForAgentStreamEvent("turn_canceled");
      await agent.client.waitForFinish(agent.agentId, 30_000);

      await expectAgentSurfacesIdle(page, title);
    } finally {
      gate.setAgentStreamEventSuppressed("turn_canceled", false);
      await agent.cleanup();
    }
  });

  test("keeps layout stable when submitting to an agent with existing history", async ({
    page,
    submissionScenario,
  }) => {
    const prompt = "Hold this submission.";
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await composer.fill(prompt);
    await expectComposerText(page, prompt);
    await expect(
      page.getByTestId("user-message").filter({ hasText: submissionScenario.existingPrompt }),
    ).toBeVisible();
    const finishTimelineRowStabilityCheck = await beginTimelineRowStabilityCheck(
      page,
      page.getByTestId("assistant-message").last(),
    );
    await composer.press("Enter");
    const userMessage = page.getByTestId("user-message").filter({ hasText: prompt }).last();
    await expect(userMessage).toBeVisible();
    await expect(
      page.getByTestId("assistant-message").filter({
        hasText: "I'll take a look at the scroll anchor behavior you described.",
      }),
    ).toBeVisible();
    await awaitToolCall(page, "Read");
    await finishTimelineRowStabilityCheck();
  });

  test("retains unsent text and an image on immediate reload after a drop", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "draft-drop-",
      title: "Draft drop",
      git: false,
    });
    try {
      await openAgentRoute(page, agent);
      const composer = composerLocator(page);
      const text = "Keep this unsent draft with its image.";
      await composer.fill(text);
      // Simulate a competing tab holding the write lock. A thumbnail
      // must not imply a saved attachment while its reference is missing.
      await page.evaluate(holdDraftWriteLock);
      try {
        await dropFileOnComposer(page, {
          name: "fixture.png",
          mimeType: "image/png",
          buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQnhj1HwAD9wIOpYjLwwAAAABJRU5ErkJggg==",
            "base64",
          ),
        });
        await expect(page.getByTestId("composer-saving-image")).toBeVisible();
        await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      } finally {
        await page.evaluate(() => window.dispatchEvent(new Event("release-draft-lock")));
      }
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await page.reload();
      await expectComposerText(composer, text);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps sent image and pasted-text attachments compact and inspectable", async ({
    page,
    submissionScenario,
  }, testInfo) => {
    test.setTimeout(120_000);
    const prompt = "Keep this mixed attachment row compact.";
    await expect(
      page.getByTestId("user-message").filter({ hasText: submissionScenario.existingPrompt }),
    ).toBeVisible();
    await attachImageFromMenu(page, IMAGE);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await pasteLongTextAttachment(page);
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await composer.fill(prompt);
    await composer.press("Enter");

    const userMessage = page.getByTestId("user-message").filter({ hasText: prompt }).last();
    await expect(userMessage).toBeVisible();
    await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
    await expect(page.getByTestId("composer-pasted-text-attachment-pill")).toHaveCount(0);
    // Inspect the settled message; the streaming fixture otherwise keeps following
    // its growing reply while the viewport is resized and attachments are opened.
    await expectAgentIdle(page);
    await userMessage.scrollIntoViewIfNeeded();
    const attachmentRow = userMessage.getByTestId("user-message-attachment-row");
    const image = userMessage.getByRole("button", { name: "Open image attachment" });
    const text = userMessage.getByRole("button", {
      name: /^Text attachment: Pasted text, [0-9,]+ characters\. Opens a read-only preview\.$/,
    });
    const messageText = userMessage.getByText(prompt, { exact: true });
    await assertMixedAttachmentGeometry({
      row: attachmentRow,
      image,
      text,
      messageText,
      sameRow: true,
    });
    await userMessage.screenshot({ path: testInfo.outputPath("mixed-attachments-desktop.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await assertMixedAttachmentGeometry({
      row: attachmentRow,
      image,
      text,
      messageText,
      sameRow: false,
    });
    await userMessage.screenshot({ path: testInfo.outputPath("mixed-attachments-narrow.png") });

    await image.click();
    await expect(page.getByTestId("attachment-lightbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("attachment-lightbox")).toHaveCount(0);

    await text.click();
    const sheet = page.getByTestId("sent-message-pasted-text-sheet");
    await expect(sheet).toBeVisible();
    const preview = page.getByTestId("sent-message-pasted-text-preview");
    await expect(preview).toBeVisible();
    expect(await preview.textContent()).toBe(PASTED_TEXT_PAYLOAD);
    // AdaptiveModalSheet puts its test ID on the header, not the action container.
    await expect(page.getByRole("button", { name: "Copy pasted text" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove pasted text" })).toHaveCount(0);
  });

  test("keeps fresh repeated text unbound from an accepted checkpoint", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const prompt = "composer repeat acceptance";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `submission-repeat-acceptance-${testInfo.workerIndex}-`,
      title: "Repeated acceptance binding",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await expectAgentIdle(page);

      await submitMessage(page, prompt);
      const firstMessage = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(firstMessage).toHaveCount(1);
      await expect(firstMessage).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await expectComposerText(page, "");
      await expectAgentIdle(page);

      const composer = composerLocator(page);
      await composer.fill(prompt);
      await expectComposerText(composer, prompt);
      await expectNoSubmissionRecoveryPill(page);
      await expect(firstMessage).toHaveCount(1);

      await composer.fill(`${prompt} edited`);
      await expectComposerText(composer, `${prompt} edited`);
      await expectNoSubmissionRecoveryPill(page);
      await composer.fill(prompt);
      await expectComposerText(composer, prompt);
      await expectNoSubmissionRecoveryPill(page);
      await expect(firstMessage).toHaveCount(1);

      await composer.press("Enter");
      const repeatedMessages = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(repeatedMessages).toHaveCount(2, { timeout: 30_000 });
      await expect(repeatedMessages.last()).toHaveAttribute("aria-busy", "false", {
        timeout: 30_000,
      });
      await expectComposerText(page, "");
      await expectAgentIdle(page);

      const timelineClient = agent.client as TimelineClient;
      await expect
        .poll(async () => {
          const clientMessageIds = await readSubmittedClientMessageIds({
            client: timelineClient,
            agentId: agent.agentId,
            text: prompt,
          });
          return { count: clientMessageIds.length, distinct: new Set(clientMessageIds).size };
        })
        .toEqual({ count: 2, distinct: 2 });
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps the submitted row stable through draft create handoff", async ({
    page,
    draftCreateScenario,
  }) => {
    test.setTimeout(120_000);
    const toasts = await recordPanelToasts(page);
    const pending = await beginDraftCreateSubmission(page, draftCreateScenario);
    // The created agent takes over the draft's timeline: the same row stays mounted and painted.
    const finishTimelineRowStabilityCheck = await beginTimelineRowStabilityCheck(
      page,
      pending.userMessage,
    );
    await completeDraftCreateSubmission(page, draftCreateScenario, pending);
    await finishTimelineRowStabilityCheck();
    // A chat this client just created is current by construction; it is never out of date.
    await toasts.expectNeverShown("agent-updating-toast");
  });

  test("retains a rejected submission before its error and accepts its retry", async ({
    page,
    rejectionScenario,
  }) => {
    const prompt = "Restore this rejected submission.";
    await submitMessageThatWillBeRejected(page, prompt);
    await expectRejectedSubmissionRestored(page, { prompt, ...rejectionScenario });
    await expectRejectedPromptBeforeError(page, prompt, rejectionScenario.errorMessage);

    // A rejected checkpoint is review-gated: inspect the retained submission,
    // then make a deliberate edit to start a new draft occurrence. The old
    // needs-review record must remain instead of being discarded.
    const reviewPill = page.getByTestId("composer-submission-needs-review");
    await expect(reviewPill).toHaveCount(1);
    await expect(reviewPill).toContainText(rejectionScenario.errorMessage);
    await reviewPill.click();

    const recoverySheet = page.getByTestId("composer-submission-recovery-sheet");
    await expect(recoverySheet).toBeVisible();
    await expect(recoverySheet.getByTestId("composer-submission-recovery-preview")).toHaveText(
      prompt,
    );
    await expect(
      recoverySheet.getByTestId("composer-submission-recovery-attachments"),
    ).toContainText("1 original attachment retained");
    await expect(recoverySheet.getByTestId("composer-submission-recovery-error")).toContainText(
      "The previous message may have been delivered. Its contents will stay available for review.",
    );
    await recoverySheet.getByRole("button", { name: "Close" }).click();
    await expect(recoverySheet).toHaveCount(0);

    const composer = composerLocator(page);
    await composer.fill(`${prompt} `);
    await expectComposerText(composer, `${prompt} `);
    await composer.fill(prompt);
    await expectComposerText(page, prompt);

    await retryRestoredSubmission(page, prompt);

    // The accepted new attempt must not erase the older reviewable checkpoint.
    await expect(reviewPill).toHaveCount(1);
    await expect(reviewPill).toBeVisible();
    await expect(reviewPill).toContainText(rejectionScenario.errorMessage);
    await reviewPill.click();

    const retainedSheet = page.getByTestId("composer-submission-recovery-sheet");
    await expect(retainedSheet).toBeVisible();
    await expect(retainedSheet.getByTestId("composer-submission-recovery-preview")).toHaveText(
      prompt,
    );
    await expect(retainedSheet.getByTestId("composer-submission-recovery-error")).toContainText(
      "The previous message may have been delivered. Its contents will stay available for review.",
    );
    await retainedSheet.getByRole("button", { name: "Close" }).click();
    await expect(retainedSheet).toHaveCount(0);
  });

  test("keeps a follow-up draft after the earlier send is rejected", async ({ page }, testInfo) => {
    const gate = await gateNextAgentMessage(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `pending-rejection-${testInfo.workerIndex}-`,
      title: "Pending rejection",
      model: "ten-second-stream",
      featureValues: { mockPromptRejections: 1 },
    });
    try {
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
      await expectAgentIdle(page);
      await submitMessage(page, "Send this first.");
      await gate.waitForRequest();
      await fillComposerDraft(page, "Keep this follow-up.");
      gate.accept();
      await expect(
        page.getByRole("alert").filter({ hasText: "Requested mock prompt rejection" }),
      ).toBeVisible();
      await expectComposerText(page, "Keep this follow-up.");
    } finally {
      await agent.cleanup();
    }
  });

  test("restores an ambiguous Steer failure without retrying or interrupting", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const prompt = "Restore this ambiguous Steer submission.";
    const agent = await startRunningMockAgent(page, {
      prefix: `steer-ambiguous-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active while a Steer request fails.",
      featureValues: { mockSteerAmbiguousFailures: 1 },
    });
    try {
      await configureSteerInSettings(page);
      await page.goBack();
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);
      const sendsBefore = gate.getClientRequestCount("send_agent_message_request");
      const cancelsBefore = gate.getClientRequestCount("cancel_agent_request");

      await submitMessageThatWillBeRejected(page, prompt);
      await expectRejectedSubmissionRestored(page, {
        prompt,
        errorMessage: "Requested mock steer transport failure",
        preservesActiveTurn: true,
      });
      await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);

      expect(gate.getClientRequestCount("send_agent_message_request")).toBe(sendsBefore + 1);
      expect(gate.getClientRequestCount("cancel_agent_request")).toBe(cancelsBefore);
      expect(gate.getClientRequests("send_agent_message_request").at(-1)).toMatchObject({
        text: prompt,
        activeTurnBehavior: "steer",
      });
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("starts a new visual turn on an optimistic Steer prompt while keeping the runtime turn active", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `steer-optimistic-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active while the user steers it.",
    });
    try {
      await configureSteerInSettings(page);
      await page.goBack();
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);
      gate.holdNextServerMessage("send_agent_message_response");
      await submitMessage(page, "hello");
      await gate.waitForHeldServerMessage("send_agent_message_response");
      await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
      await expect(page.getByText(/^Worked for/)).toHaveCount(1);
      await expectAgentReadyToInterrupt(page);
      gate.releaseHeldServerMessage("send_agent_message_response");
      await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
      await expect(page.getByText(/^Worked for/)).toHaveCount(1);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("sends interrupt behavior on the wire when the user opts out of steering", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `interrupt-submission-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active until the user interrupts it.",
    });
    try {
      await configureInterruptInSettings(page);
      await page.goBack();
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);

      const prompt = "Interrupt the running turn.";
      await fillComposerDraft(page, prompt);
      await expect(
        page.getByRole("button", { name: "Send and interrupt", exact: true }),
      ).toHaveCount(1);
      await composerLocator(page).press("Enter");

      const request = await gate.waitForRequest();
      expect(request.activeTurnBehavior).toBe("interrupt");
      gate.accept();
      await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("queues a draft by holding Send while a tap still steers", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `hold-send-queue-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active while the user holds Send.",
    });
    try {
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);

      const queuedPrompt = "Queue this follow-up by holding Send.";
      await test.step("holding Send queues the draft", async () => {
        await fillComposerDraft(page, queuedPrompt);
        await holdSendButton(page, "Send and steer");
        expect((await gate.waitForRequest()).activeTurnBehavior).toBe("queue");
        gate.accept();
        await expectQueuedMessageButton(page);
        await expectComposerText(page, "");
        await expectAgentReadyToInterrupt(page);
        await expect(
          page.getByTestId("user-message").filter({ hasText: queuedPrompt }),
        ).toHaveCount(0);
      });

      await test.step("tapping Send still steers without sweeping the queued row", async () => {
        const steeredPrompt = "Steer this turn with a tap.";
        await fillComposerDraft(page, steeredPrompt);
        await page.getByRole("button", { name: "Send and steer", exact: true }).click();

        const request = await gate.waitForRequest(2);
        expect(request.text).toBe(steeredPrompt);
        expect(request.activeTurnBehavior).toBe("steer");
        gate.accept(1);
        const steeredMessage = page.getByTestId("user-message").filter({ hasText: steeredPrompt });
        await expect(steeredMessage).toHaveCount(1);
        await expect(steeredMessage).toHaveAttribute("aria-busy", "false");
        await expect(page.getByRole("button", { name: "Send queued message now" })).toHaveCount(1);
        await expect(
          page.getByTestId("user-message").filter({ hasText: queuedPrompt }),
        ).toHaveCount(0);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("replays Claude-shaped steering inside one active turn", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await replaySteeredSleepTurnInBrowser(page, testInfo, "claude");
  });

  test("replays Codex-shaped steering inside one active turn", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await replaySteeredSleepTurnInBrowser(page, testInfo, "codex");
  });

  test("retains an uncertain queued send for review without replaying it", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `queue-connection-lost-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep the agent running while a message queues.",
    });
    const prompt = "Retain this queued message for review.";
    try {
      await fillComposerDraft(page, prompt);
      await sendDraftToQueue(page);
      await gate.waitForRequest();
      await gate.disconnect();
      await expectUncertainQueuedSubmissionRetained(page, prompt);
      expect(gate.requestCount()).toBe(1);
      await page.reload();
      await expectUncertainQueuedSubmissionRetained(page, prompt);
      expect(gate.requestCount()).toBe(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("clears an uncertain chat after timeout and keeps the old attempt through reload", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `timeout-start-fresh-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep the agent running while the next send times out.",
    });
    const prompt = "This timed-out message must stay recoverable.";
    try {
      await fillComposerDraft(page, prompt);
      await sendDraftToQueue(page);
      await gate.waitForRequest();
      await gate.disconnect();
      await expectUncertainQueuedSubmissionRetained(page, prompt);
      await testInfo.attach("timeout-uncertain-attempt", {
        body: await page.screenshot({ path: testInfo.outputPath("timeout-uncertain-attempt.png") }),
        contentType: "image/png",
      });

      await page.getByTestId("composer-submission-needs-review").first().click();
      const sheet = page.getByTestId("composer-submission-recovery-sheet");
      await expect(sheet).toBeVisible();
      await expect(sheet.getByTestId("composer-submission-recovery-preview")).toHaveText(prompt);
      await sheet.getByRole("button", { name: "Start a fresh draft" }).click();
      await expect(sheet).toHaveCount(0);
      await expectComposerText(page, "");
      await expectComposerEditable(page);
      // The large reminder is gone, but the exact attempt remains discoverable.
      await expect(page.getByTestId("composer-submission-needs-review")).toHaveCount(0);
      const historyAction = page.getByTestId("composer-submission-history");
      await expect(historyAction).toBeVisible();
      await expect(historyAction).toContainText("Previous submissions (1)");
      await testInfo.attach("timeout-fresh-draft", {
        body: await page.screenshot({ path: testInfo.outputPath("timeout-fresh-draft.png") }),
        contentType: "image/png",
      });

      await page.reload();
      await expectComposerText(page, "");
      await expect(page.getByTestId("composer-submission-needs-review")).toHaveCount(0);
      await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);
      const reloadedHistory = page.getByTestId("composer-submission-history");
      await expect(reloadedHistory).toBeVisible();
      await reloadedHistory.click();
      const historySheet = page.getByTestId("composer-submission-history-sheet");
      await expect(historySheet).toBeVisible();
      await expect(historySheet.getByText(prompt)).toBeVisible();
      await testInfo.attach("timeout-reload-history", {
        body: await page.screenshot({ path: testInfo.outputPath("timeout-reload-history.png") }),
        contentType: "image/png",
      });
      await historySheet.getByRole("button", { name: /Inspect previous submission/ }).click();
      await expect(
        page
          .getByTestId("composer-submission-recovery-sheet")
          .getByTestId("composer-submission-recovery-preview"),
      ).toHaveText(prompt);
      expect(gate.requestCount()).toBe(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("does not accept a failed submission from an unrelated running turn", async ({
    page,
    unrelatedRunningScenario,
  }) => {
    const prompt = "Restore this unsent prompt.";
    await submitMessageThatWillBeRejected(page, prompt);
    await unrelatedRunningScenario.gate.waitForRequest();
    await unrelatedRunningScenario.agent.client.sendAgentMessage(
      unrelatedRunningScenario.agent.agentId,
      "Start an unrelated turn.",
    );
    await expect(
      page.getByTestId("user-message").filter({ hasText: "Start an unrelated turn." }),
    ).toBeVisible();
    await unrelatedRunningScenario.gate.disconnect();
    await expectFailedSubmissionRestored(page, prompt);
  });

  test("keeps a submitted prompt before its response when canonical history arrives", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectInterruptedTurnOrderAfterReconnect(page, testInfo);
  });

  test("keeps a streaming hidden submission before its output after workspace eviction", async ({
    page,
  }, testInfo) => {
    test.setTimeout(240_000);
    await expectHiddenStreamingSubmissionOrderAfterWorkspaceEviction(page, testInfo);
  });

  test("clears an attachment-only submission when canonical history arrives after a missed running transition", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectCompletedSubmissionClearsAfterMissedRunningTransition(page, testInfo);
  });

  test("clears a provider acknowledgement that arrives before RPC acceptance", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectProviderAcknowledgementBeforeRpcAcceptanceSettlesSubmission(page, testInfo);
  });

  test("keeps an old-daemon replacement answer after its interrupted prompt", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectLegacyAssistantStartsAfterInterruptedPrompt(page, testInfo);
  });

  test("preserves newer live output when a stale canonical page arrives", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectStaleCanonicalPagePreservesNewerLiveOutput(page, testInfo);
  });

  test("uses canonical order when another client turn overtakes a held submission", async ({
    page,
  }, testInfo) => {
    await expectCanonicalOrderWinsAcrossOverlappingClients(page, testInfo);
  });

  test("keeps a daemon-handled submitted row after authoritative reload", async ({
    page,
  }, testInfo) => {
    await expectDaemonHandledSubmissionSurvivesReload(page, testInfo);
  });

  test("uses untracked optimistic rows for an old host", async ({ page }, testInfo) => {
    await expectOldHostSubmissionBehavior(page, testInfo);
  });
});
