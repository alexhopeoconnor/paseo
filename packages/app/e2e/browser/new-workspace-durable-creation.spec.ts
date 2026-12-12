import type { Locator } from "@playwright/test";
import { expect } from "../support/fixtures";
import { test } from "../support/creation-fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  countWorkspaceAgents,
  countWorkspaceTerminals,
  connectNewWorkspaceDaemonClient,
  expectNewWorkspaceControlsEnabled,
  expectNewWorkspaceDraft,
  fillNewWorkspaceDraft,
  openNewWorkspaceComposer,
  submitNewWorkspaceEmpty,
  submitNewWorkspacePrompt,
  waitForCreatedWorkspace,
} from "../support/helpers/new-workspace";
import {
  expectTerminalLaunchSelected,
  expectTerminalOutputContains,
  expectWorkspaceOpensWithTerminalTab,
  fillTerminalPrompt,
  selectLaunchOption,
  submitTerminalLaunch,
} from "../support/helpers/new-workspace-launch";
import {
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
} from "../support/helpers/workspace-ui";
import { getServerId } from "../support/helpers/server-id";
import {
  installDurableCreationProbe,
  readPersistedCreationAttempts,
  readPersistedDraft,
} from "../support/helpers/creation-durable";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";

test.describe.configure({ timeout: 150_000 });

let workspace: SeededWorkspace;
let client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

test.beforeEach(async () => {
  workspace = await seedWorkspace({ repoPrefix: "durable-creation-", git: false });
  client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
});

test.afterEach(async () => {
  await client?.close();
  await workspace?.cleanup();
});

async function openLocalNewWorkspace(page: Parameters<typeof gotoAppShell>[0]) {
  await gotoAppShell(page);
  await waitForSidebarHydration(page);
  await openNewWorkspaceComposer(page, workspace);
  await expectNewWorkspaceControlsEnabled(page);
}

async function expectPersistedAttempt(
  page: Parameters<typeof gotoAppShell>[0],
  idempotencyKey: string,
) {
  await expect
    .poll(async () => (await readPersistedCreationAttempts(page)).attempts[idempotencyKey])
    .toBeTruthy();
  const attempt = (await readPersistedCreationAttempts(page)).attempts[idempotencyKey]!;
  return attempt;
}

async function waitForBrowserPaint(page: Parameters<typeof gotoAppShell>[0]) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function expectUncertainCreationFailure(
  page: Parameters<typeof gotoAppShell>[0],
  idempotencyKey: string,
  error: string,
) {
  await expect
    .poll(async () => {
      const attempt = (await readPersistedCreationAttempts(page)).attempts[idempotencyKey];
      return {
        state: attempt?.state ?? null,
        phase: attempt?.milestones.phase ?? null,
        error: attempt?.error ?? null,
      };
    })
    .toEqual({ state: "unknown", phase: "failed", error });
  return (await readPersistedCreationAttempts(page)).attempts[idempotencyKey]!;
}

async function captureCreationFailureFeedback(page: Parameters<typeof gotoAppShell>[0]) {
  return {
    composerErrors: await page
      .getByTestId("composer-error")
      .filter({ visible: true })
      .allTextContents(),
    toasts: await page.getByTestId("app-toast").filter({ visible: true }).allTextContents(),
    prompt: await page.getByRole("textbox", { name: "Message agent..." }).inputValue(),
    createEnabled: await page.getByRole("button", { name: "Create", exact: true }).isEnabled(),
  };
}

interface PendingComposerState {
  text: string;
  readOnly: string | null;
  editable: boolean;
  createDisabled: boolean;
}

async function capturePendingComposerState(
  textbox: Locator,
  createButton: Locator,
): Promise<PendingComposerState> {
  return {
    text: await textbox.inputValue(),
    readOnly: await textbox.getAttribute("readonly"),
    editable: await textbox.isEditable(),
    createDisabled: await createButton.isDisabled(),
  };
}

async function expectNoNewCreationFailureFeedback(page: Parameters<typeof gotoAppShell>[0]) {
  expect({
    toasts: await page.getByTestId("app-toast").count(),
    composerErrors: await page.getByTestId("composer-error").filter({ visible: true }).count(),
  }).toEqual({ toasts: 0, composerErrors: 0 });
}

test("chat creation survives a reload before its acknowledgement and the next draft gets a new key", async ({
  page,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: true });
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
  const prompt = "Keep one chat workspace across this reload.";
  const nextPrompt = "This is the next chat workspace.";

  await openLocalNewWorkspace(page);
  await fillNewWorkspaceDraft(page, prompt);
  await submitNewWorkspacePrompt(page, prompt);

  await probe.waitForRequests(1);
  const first = probe.requests[0]!;
  expect(first.idempotencyKey).toBeTruthy();
  expect(first.clientMessageId).toBeTruthy();
  expect(first.idempotencyKey).not.toBe(first.clientMessageId);
  expect(first.prompt).toBe(prompt);
  expect(first.source).toMatchObject({ kind: "directory" });
  await expect.poll(() => probe.heldCount()).toBeGreaterThan(0);

  const firstAttempt = await expectPersistedAttempt(page, first.idempotencyKey!);
  expect(firstAttempt.kind).toBe("chat");
  expect(firstAttempt.draftOccurrenceKey).toBeTruthy();
  expect(firstAttempt.requestFingerprint).toBeTruthy();
  expect(firstAttempt.milestones.workspaceId).toBeNull();
  const firstOccurrence = firstAttempt.draftOccurrenceKey;
  const persistedDraft = await readPersistedDraft(page);
  expect(persistedDraft?.draftOccurrenceKey).toBe(firstOccurrence);
  expect(persistedDraft?.input.text).toBe(prompt);

  await test.step("reload before the daemon acknowledgement, then reconcile automatically", async () => {
    await page.reload();
    await expectNewWorkspaceDraft(page, prompt);
    expect(probe.heldCount()).toBeGreaterThan(0);
    await probe.waitForRequests(2);
    probe.release();
  });

  const second = probe.requests[1]!;
  expect(second.idempotencyKey).toBe(first.idempotencyKey);
  expect(second.clientMessageId).toBe(first.clientMessageId);
  expect(second.requestId).not.toBe(first.requestId);

  await expect(page).toHaveURL(/\/workspace\//);
  const created = await waitForCreatedWorkspace(client, known);
  await expect.poll(() => countWorkspaceAgents(client, created.id)).toBe(1);
  await expect.poll(() => countWorkspaceTerminals(client, created.id)).toBe(0);

  await expect
    .poll(
      async () =>
        (await readPersistedCreationAttempts(page)).attempts[first.idempotencyKey!]?.consumedAt,
    )
    .not.toBeNull();
  await expect.poll(async () => (await readPersistedDraft(page))?.lifecycle).toBe("sent");

  await test.step("the next create is a new operation, not a replay", async () => {
    await openNewWorkspaceComposer(page, workspace);
    await expectNewWorkspaceDraft(page, "");
    await fillNewWorkspaceDraft(page, nextPrompt);
    await submitNewWorkspacePrompt(page, nextPrompt);
    await probe.waitForRequests(3);
    const third = probe.requests[2]!;
    expect(third.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(third.clientMessageId).not.toBe(first.clientMessageId);
    const thirdAttempt = await expectPersistedAttempt(page, third.idempotencyKey!);
    expect(thirdAttempt.draftOccurrenceKey).not.toBe(firstOccurrence);

    await expect(page).toHaveURL(/\/workspace\//);
    const secondWorkspace = await waitForCreatedWorkspace(client, new Set([...known, created.id]));
    await expect.poll(() => countWorkspaceAgents(client, secondWorkspace.id)).toBe(1);
  });
});

test("submitting a fresh draft while the previous creation is pending creates two distinct agents", async ({
  page,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: true });
  const firstPrompt = "Create the original pending workspace.";
  const nextPrompt = "Create a different workspace while the first reply is pending.";
  try {
    await openLocalNewWorkspace(page);
    await submitNewWorkspacePrompt(page, firstPrompt);
    await probe.waitForRequests(1);
    await expect.poll(() => probe.heldCount()).toBeGreaterThan(0);
    const first = probe.requests[0]!;
    expect(first.idempotencyKey).toBeTruthy();
    expect(first.clientMessageId).toBeTruthy();
    const original = await expectPersistedAttempt(page, first.idempotencyKey!);

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: workspace.workspaceId,
    });
    await openNewWorkspaceComposer(page, workspace);
    // Fork preserve-and-lock keeps the submitted occurrence readonly until the
    // explicit Start fresh action below.
    const sameDraftInput = page.getByRole("textbox", { name: "Message agent..." });
    await expect(sameDraftInput).toHaveValue(firstPrompt);
    await expect(sameDraftInput).toHaveAttribute("readonly", "");
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeDisabled();
    await sameDraftInput.press("Enter");
    await expect(sameDraftInput).toHaveValue(firstPrompt);
    expect(probe.requests).toHaveLength(1);

    await page.getByRole("button", { name: "Inspect retained submission checkpoint" }).click();
    const sheet = page.getByTestId("composer-submission-recovery-sheet");
    await expect(sheet.getByTestId("composer-submission-recovery-preview")).toHaveText(firstPrompt);
    await sheet.getByRole("button", { name: "Start a fresh draft" }).click();
    await expectNewWorkspaceDraft(page, "");
    await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable();
    expect(new Set(probe.requests.map((request) => request.idempotencyKey))).toEqual(
      new Set([first.idempotencyKey]),
    );

    await submitNewWorkspacePrompt(page, nextPrompt);
    await expect
      .poll(() => probe.requests.some((request) => request.prompt === nextPrompt))
      .toBe(true);
    const next = probe.requests.find((request) => request.prompt === nextPrompt)!;
    expect(next.idempotencyKey).toBeTruthy();
    expect(next.clientMessageId).toBeTruthy();
    expect(next.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(next.clientMessageId).not.toBe(first.clientMessageId);
    const fresh = await expectPersistedAttempt(page, next.idempotencyKey!);
    expect(original.draftOccurrenceKey).toBeTruthy();
    expect(fresh.draftOccurrenceKey).toBeTruthy();
    expect(fresh.draftOccurrenceKey).not.toBe(original.draftOccurrenceKey);
    probe.release();

    // A repeated transport request may join a keyed operation. Count the resulting resources.
    for (const attempt of [original, fresh]) {
      await expect
        .poll(async () => {
          const { attempts } = await readPersistedCreationAttempts(page);
          return attempts[attempt.id]?.consumedAt;
        })
        .toEqual(expect.any(Number));
    }
    const { attempts } = await readPersistedCreationAttempts(page);
    const oldWorkspace = attempts[original.id]!.milestones.workspaceId!;
    const newWorkspace = attempts[fresh.id]!.milestones.workspaceId!;
    expect(oldWorkspace).toBeTruthy();
    expect(newWorkspace).toBeTruthy();
    expect(newWorkspace).not.toBe(oldWorkspace);
    await expect.poll(() => countWorkspaceAgents(client, oldWorkspace)).toBe(1);
    await expect.poll(() => countWorkspaceAgents(client, newWorkspace)).toBe(1);
    await expect.poll(() => new URL(page.url()).pathname).toContain(`/workspace/${newWorkspace}`);
    expect(new Set(probe.requests.map((request) => request.idempotencyKey))).toEqual(
      new Set([original.id, fresh.id]),
    );
    expect(probe.requests).toHaveLength(2);
    expect(probe.cancellations).toHaveLength(0);
  } finally {
    probe.release();
  }
});

test("a current workspace creation rejection stays visible and releases its pending action", async ({
  page,
  workspaceProvision,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: false });
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
  const prompt = "Reject this current workspace creation.";
  try {
    await openLocalNewWorkspace(page);
    await fillNewWorkspaceDraft(page, prompt);
    await workspaceProvision.hold();
    await submitNewWorkspacePrompt(page, prompt);
    await probe.waitForRequests(1);
    const request = probe.requests[0];
    if (!request?.idempotencyKey) throw new Error("Expected a current creation request");

    await workspaceProvision.fail();
    const failure = await probe.waitForResponse(
      (response) =>
        response.type === "workspace.create.response" &&
        response.requestId === request.requestId &&
        response.phase === "failed" &&
        response.outcomeUnknown === true &&
        response.error?.includes("Workspace provisioning failed for test") === true,
    );
    if (!failure.error) throw new Error("Expected a creation failure message");
    const failureError = failure.error;
    expect(failure.idempotencyKey).toBe(request.idempotencyKey);

    // A generic workspace-stage hook failure is uncertain by contract: the
    // daemon cannot prove provisioning had no side effects, so the receipt is
    // phase failed with outcomeUnknown=true and is never replayed automatically.
    const rejected = await expectUncertainCreationFailure(
      page,
      request.idempotencyKey,
      failureError,
    );
    expect(rejected.state).toBe("unknown");
    expect(rejected.milestones.phase).toBe("failed");
    expect(rejected.error).toBe(failureError);

    // Observe the feedback only after the exact durable barrier and one paint.
    await waitForBrowserPaint(page);
    const feedback = await captureCreationFailureFeedback(page);
    expect(feedback.composerErrors).toHaveLength(1);
    expect(feedback.composerErrors[0]).toContain("Workspace provisioning failed for test");
    expect(feedback.toasts).toHaveLength(0);
    expect(feedback.prompt).toBe(prompt);
    expect(feedback.createEnabled).toBe(true);

    expect(rejected.milestones.workspace).toBeNull();
    expect(rejected.milestones.agent).toBeNull();
    const workspaces = await client.fetchWorkspaces();
    expect(workspaces.entries.filter((entry) => !known.has(entry.id))).toHaveLength(0);
    if (rejected.milestones.workspaceId) {
      expect(workspaces.entries.map((entry) => entry.id)).not.toContain(
        rejected.milestones.workspaceId,
      );
      expect(await countWorkspaceAgents(client, rejected.milestones.workspaceId)).toBe(0);
    }
    if (rejected.milestones.agentId) {
      const agents = await client.fetchAgents({ filter: { includeArchived: true } });
      expect(agents.entries.some((entry) => entry.agent.id === rejected.milestones.agentId)).toBe(
        false,
      );
    }
    // Uncertainty is retained without an automatic replay: one transport request.
    expect(probe.requests).toHaveLength(1);
    expect(probe.cancellations).toHaveLength(0);
  } finally {
    probe.release();
    await workspaceProvision.release();
  }
});

test("an obsolete workspace creation rejection does not replace a fresh pending draft", async ({
  page,
  workspaceProvision,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: true });
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
  const oldPrompt = "Surface this obsolete workspace failure.";
  const nextPrompt = "Keep this fresh pending workspace.";
  try {
    await openLocalNewWorkspace(page);
    await fillNewWorkspaceDraft(page, oldPrompt);
    // Fail before the first submit: the hook completes immediately and its real
    // failure response is held while the UI changes draft ownership. Do not keep
    // the plugin hook open across navigation.
    await workspaceProvision.fail();
    await submitNewWorkspacePrompt(page, oldPrompt);
    await probe.waitForRequests(1);
    const oldRequest = probe.requests[0];
    if (!oldRequest?.idempotencyKey) throw new Error("Expected the obsolete creation request");
    expect(oldRequest.prompt).toBe(oldPrompt);
    const oldAttempt = await expectPersistedAttempt(page, oldRequest.idempotencyKey);
    expect(oldAttempt.draftOccurrenceKey).toBeTruthy();

    const oldFailure = await probe.waitForResponse(
      (response) =>
        response.type === "workspace.create.response" &&
        response.requestId === oldRequest.requestId &&
        response.phase === "failed" &&
        response.outcomeUnknown === true &&
        response.error?.includes("Workspace provisioning failed for test") === true,
    );
    if (!oldFailure.error) throw new Error("Expected the obsolete creation failure message");
    const oldFailureError = oldFailure.error;
    expect(oldFailure.idempotencyKey).toBe(oldRequest.idempotencyKey);
    expect(probe.cancellations).toHaveLength(0);

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: workspace.workspaceId,
    });
    await openNewWorkspaceComposer(page, workspace);
    await page.getByRole("button", { name: "Inspect retained submission checkpoint" }).click();
    const sheet = page.getByTestId("composer-submission-recovery-sheet");
    await expect(sheet.getByTestId("composer-submission-recovery-preview")).toHaveText(oldPrompt);
    await sheet.getByRole("button", { name: "Start a fresh draft" }).click();
    await expectNewWorkspaceDraft(page, "");
    await fillNewWorkspaceDraft(page, nextPrompt);
    // Text edits are published after paint and rotate the draft occurrence. Wait
    // for the exact typed prompt and a nonempty fresh occurrence before capturing
    // the precondition that will be submitted.
    await expect
      .poll(async () => {
        const draft = await readPersistedDraft(page);
        return Boolean(
          draft?.input.text === nextPrompt &&
          draft.draftOccurrenceKey &&
          draft.draftOccurrenceKey !== oldAttempt.draftOccurrenceKey,
        );
      })
      .toBe(true);
    const freshDraft = await readPersistedDraft(page);
    expect(freshDraft?.draftOccurrenceKey).toBeTruthy();
    expect(freshDraft?.draftOccurrenceKey).not.toBe(oldAttempt.draftOccurrenceKey);
    const draftRoute = page.url();

    // The old failure is already correlated and held. Arm a hold for the newer
    // request before submitting it so its accepted frame is withheld and the
    // fresh draft remains pending while the obsolete failure is delivered. Click
    // Create directly: refilling through the submit helper would replace the
    // captured draft precondition.
    await workspaceProvision.hold();
    await page.getByTestId("message-input-root").getByRole("button", { name: "Create" }).click();
    await expect.poll(() => probe.requests.length).toBe(2);
    const nextRequest = probe.requests[1];
    if (!nextRequest?.idempotencyKey) throw new Error("Expected the fresh creation request");
    expect(nextRequest.prompt).toBe(nextPrompt);
    expect(nextRequest.idempotencyKey).not.toBe(oldRequest.idempotencyKey);
    const nextAttempt = await expectPersistedAttempt(page, nextRequest.idempotencyKey);
    expect(nextAttempt.draftOccurrenceKey).toBe(freshDraft?.draftOccurrenceKey);
    expect(nextAttempt.draftOccurrenceKey).not.toBe(oldAttempt.draftOccurrenceKey);
    const accepted = await probe.waitForResponse(
      (response) =>
        response.type === "workspace.create.update" &&
        response.idempotencyKey === nextRequest.idempotencyKey &&
        response.phase === "accepted",
    );
    expect(accepted.workspaceId).toBeTruthy();
    expect(probe.cancellations).toHaveLength(0);

    // Preserve-and-lock intentionally keeps the submitted composer non-editable
    // while the request is pending. Capture that exact state before the old
    // rejection is delivered so it can be compared after delivery.
    const freshInput = page.getByRole("textbox", { name: "Message agent..." });
    const createButton = page.getByRole("button", { name: "Create", exact: true });
    await expect(freshInput).toHaveValue(nextPrompt);
    await expect(createButton).toBeDisabled();
    await expect(freshInput).toHaveAttribute("readonly", "");
    const pendingBefore = await capturePendingComposerState(freshInput, createButton);
    expect(pendingBefore).toMatchObject({
      text: nextPrompt,
      readOnly: "",
      editable: false,
      createDisabled: true,
    });
    const draftBefore = await readPersistedDraft(page);
    expect(draftBefore?.draftOccurrenceKey).toBe(freshDraft?.draftOccurrenceKey);
    expect(draftBefore?.input.text).toBe(nextPrompt);
    const nextBefore = (await readPersistedCreationAttempts(page)).attempts[
      nextRequest.idempotencyKey
    ]!;
    expect(nextBefore.state).toBe("active");
    expect(nextBefore.milestones.phase).toBeNull();
    expect(nextBefore.milestones.workspaceId).toBeNull();
    expect(nextBefore.milestones.agentId).toBeNull();
    expect(nextBefore.milestones.workspace).toBeNull();
    expect(nextBefore.milestones.agent).toBeNull();

    // Deliver only the obsolete frames. The old hook failure is phase failed
    // with outcomeUnknown=true and stores as unknown; wait for that exact durable
    // barrier before one paint and non-retrying feedback observation. The newer
    // provisioning stays held.
    probe.releaseResponses(
      (response) =>
        response.requestId === oldRequest.requestId ||
        response.idempotencyKey === oldRequest.idempotencyKey,
    );
    expect(probe.heldCount()).toBe(1);
    const oldRejected = await expectUncertainCreationFailure(
      page,
      oldRequest.idempotencyKey,
      oldFailureError,
    );
    expect(oldRejected.state).toBe("unknown");
    expect(oldRejected.milestones.phase).toBe("failed");
    expect(oldRejected.error).toBe(oldFailureError);
    await waitForBrowserPaint(page);
    await expectNoNewCreationFailureFeedback(page);
    expect(page.url()).toBe(draftRoute);
    expect(await capturePendingComposerState(freshInput, createButton)).toEqual(pendingBefore);
    const draftAfter = await readPersistedDraft(page);
    expect(draftAfter?.draftOccurrenceKey).toBe(draftBefore?.draftOccurrenceKey);
    expect(draftAfter?.input.text).toBe(nextPrompt);
    expect(draftAfter?.lifecycle).toBe(draftBefore?.lifecycle);
    const nextAfter = (await readPersistedCreationAttempts(page)).attempts[
      nextRequest.idempotencyKey
    ]!;
    expect(nextAfter.state).toBe(nextBefore.state);
    expect(nextAfter.milestones.phase).toBe(nextBefore.milestones.phase);
    expect(nextAfter.milestones.workspaceId).toBeNull();
    expect(nextAfter.milestones.agentId).toBeNull();
    expect(nextAfter.milestones.workspace).toBeNull();
    expect(nextAfter.milestones.agent).toBeNull();
    expect(nextAfter.error).toBeNull();
    // The obsolete uncertainty is retained without an automatic replay; the only
    // second request is the intentionally fresh occurrence.
    expect(probe.requests).toHaveLength(2);
    expect(probe.heldCount()).toBe(1);
    expect(probe.cancellations).toHaveLength(0);

    // Release the held acceptance, then let the newer provisioning finish.
    probe.release();
    await workspaceProvision.release();
    const completed = await probe.waitForResponse(
      (response) =>
        response.type === "workspace.create.response" &&
        response.idempotencyKey === nextRequest.idempotencyKey &&
        response.phase === "completed" &&
        response.error === null,
    );
    expect(completed.workspaceId).toBeTruthy();
    await expect(page).toHaveURL(/\/workspace\//);
    const created = await waitForCreatedWorkspace(client, known);
    expect(created.id).toBe(completed.workspaceId);
    await expect.poll(() => countWorkspaceAgents(client, created.id)).toBe(1);
    expect(probe.requests).toHaveLength(2);
    const oldFinal = (await readPersistedCreationAttempts(page)).attempts[
      oldRequest.idempotencyKey
    ]!;
    const nextFinal = (await readPersistedCreationAttempts(page)).attempts[
      nextRequest.idempotencyKey
    ]!;
    expect(oldFinal.state).toBe("unknown");
    expect(oldFinal.milestones.phase).toBe("failed");
    expect(oldFinal.error).toBe(oldFailureError);
    expect(oldFinal.milestones.workspace).toBeNull();
    expect(oldFinal.milestones.agent).toBeNull();
    const finalWorkspaces = await client.fetchWorkspaces();
    if (oldFinal.milestones.workspaceId) {
      expect(oldFinal.milestones.workspaceId).not.toBe(created.id);
      expect(finalWorkspaces.entries.map((entry) => entry.id)).not.toContain(
        oldFinal.milestones.workspaceId,
      );
      expect(await countWorkspaceAgents(client, oldFinal.milestones.workspaceId)).toBe(0);
    }
    if (oldFinal.milestones.agentId) {
      const agents = await client.fetchAgents({ filter: { includeArchived: true } });
      expect(agents.entries.some((entry) => entry.agent.id === oldFinal.milestones.agentId)).toBe(
        false,
      );
    }
    expect(nextFinal.state).toBe("completed");
    expect(nextFinal.milestones.workspaceId).toBe(created.id);
    expect(nextFinal.milestones.workspace).toMatchObject({ id: created.id });
    expect(probe.cancellations).toHaveLength(0);
  } finally {
    probe.release();
    await workspaceProvision.release();
  }
});

test("a fresh draft stays editable when an empty workspace creation finishes late", async ({
  page,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: true });
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
  const nextPrompt = "Keep this draft while the empty workspace finishes.";
  try {
    await openLocalNewWorkspace(page);
    await submitNewWorkspaceEmpty(page);
    await probe.waitForRequests(1);
    await expect.poll(() => probe.heldCount()).toBeGreaterThan(0);
    const first = probe.requests[0]!;
    const original = await expectPersistedAttempt(page, first.idempotencyKey!);
    expect(original.kind).toBe("empty-workspace");
    expect(original.draftOccurrenceKey).toBeTruthy();

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: workspace.workspaceId,
    });
    await openNewWorkspaceComposer(page, workspace);
    await page.getByRole("button", { name: "Inspect retained submission checkpoint" }).click();
    const sheet = page.getByTestId("composer-submission-recovery-sheet");
    await sheet.getByRole("button", { name: "Start a fresh draft" }).click();
    await expect(sheet).toHaveCount(0);
    await expectNewWorkspaceDraft(page, "");
    await fillNewWorkspaceDraft(page, nextPrompt);
    await expectNewWorkspaceControlsEnabled(page);
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
    await expect.poll(async () => (await readPersistedDraft(page))?.input.text).toBe(nextPrompt);
    const fresh = await readPersistedDraft(page);
    expect(fresh?.draftOccurrenceKey).toBeTruthy();
    expect(fresh?.draftOccurrenceKey).not.toBe(original.draftOccurrenceKey);
    const draftRoute = page.url();
    expect(probe.requests).toHaveLength(1);

    probe.release();
    await expect
      .poll(
        async () => (await readPersistedCreationAttempts(page)).attempts[original.id]?.consumedAt,
      )
      .toEqual(expect.any(Number));
    const created = await waitForCreatedWorkspace(client, known);
    await expect.poll(() => countWorkspaceAgents(client, created.id)).toBe(0);
    await expect.poll(() => countWorkspaceTerminals(client, created.id)).toBe(0);
    await expect(page).toHaveURL(draftRoute);
    await expectNewWorkspaceDraft(page, nextPrompt);
    expect(probe.requests).toHaveLength(1);

    await page.reload();
    await expectNewWorkspaceDraft(page, nextPrompt);
    expect((await readPersistedDraft(page))?.draftOccurrenceKey).toBe(fresh?.draftOccurrenceKey);
    expect(probe.requests).toHaveLength(1);
  } finally {
    probe.release();
  }
});

test("empty creation survives a reload before its acknowledgement and creates no agent", async ({
  page,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: true });
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));

  await openLocalNewWorkspace(page);
  await submitNewWorkspaceEmpty(page);

  await probe.waitForRequests(1);
  const first = probe.requests[0]!;
  expect(first.hasAgent).toBe(false);
  const firstAttempt = await expectPersistedAttempt(page, first.idempotencyKey!);
  expect(firstAttempt.kind).toBe("empty-workspace");
  expect(firstAttempt.draftOccurrenceKey).toBeTruthy();
  await expect.poll(() => probe.heldCount()).toBeGreaterThan(0);

  await page.reload();
  await probe.waitForRequests(2);
  probe.release();
  expect(probe.requests[1]!.idempotencyKey).toBe(first.idempotencyKey);
  await expect(page).toHaveURL(/\/workspace\//);
  const created = await waitForCreatedWorkspace(client, known);
  await expect.poll(() => countWorkspaceAgents(client, created.id)).toBe(0);
  await expect.poll(() => countWorkspaceTerminals(client, created.id)).toBe(0);
  await expect.poll(async () => (await readPersistedDraft(page))?.lifecycle).toBe("sent");
});

test("terminal creation resumes its persisted command after a reload and never types it twice", async ({
  page,
}) => {
  const probe = await installDurableCreationProbe(page, { holdResponses: true });
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
  const marker = `c07-terminal-${Date.now()}`;
  const command = `echo ${marker}`;

  await openLocalNewWorkspace(page);
  await selectLaunchOption(page, "blank");
  await expectTerminalLaunchSelected(page, "Terminal");
  await fillTerminalPrompt(page, command);
  await submitTerminalLaunch(page);

  await probe.waitForRequests(1);
  const first = probe.requests[0]!;
  const firstAttempt = await expectPersistedAttempt(page, first.idempotencyKey!);
  expect(firstAttempt.kind).toBe("terminal");
  expect(firstAttempt.terminalPrompt).toBe(command);
  await expect.poll(() => probe.heldCount()).toBeGreaterThan(0);

  await page.reload();
  await probe.waitForRequests(2);
  expect(probe.requests[1]!.idempotencyKey).toBe(first.idempotencyKey);
  probe.release();
  await expectWorkspaceOpensWithTerminalTab(page);
  await expectTerminalOutputContains(page, marker);
  const created = await waitForCreatedWorkspace(client, known);
  await expect.poll(() => countWorkspaceTerminals(client, created.id)).toBe(1);
  await expect.poll(() => countWorkspaceAgents(client, created.id)).toBe(0);
  const completed = await expectPersistedAttempt(page, first.idempotencyKey!);
  expect(completed.milestones.terminalInputSent).toBe(true);
  expect(completed.milestones.terminalId).toBeTruthy();
});

test("two tabs claiming the same persisted occurrence share one creation key and one workspace", async ({
  page,
  context,
}) => {
  const probeA = await installDurableCreationProbe(page, { holdResponses: true });
  const prompt = "Two tabs must share this one creation.";
  await openLocalNewWorkspace(page);
  await fillNewWorkspaceDraft(page, prompt);

  // Let the draft checkpoint land before either tab claims it.
  await expect.poll(async () => (await readPersistedDraft(page))?.input.text).toBe(prompt);
  const tabAUrl = page.url();
  const occurrence = (await readPersistedDraft(page))?.draftOccurrenceKey;
  const known = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));

  // The second tab is already open before the first tab submits. Its own Zustand snapshot is
  // empty; the shared durable attempt written by tab A must wake it without a duplicate create.
  const pageB = await context.newPage();
  const probeB = await installDurableCreationProbe(pageB, { holdResponses: true });
  try {
    await pageB.goto(tabAUrl);
    await expectNewWorkspaceDraft(pageB, prompt);
    expect((await readPersistedDraft(pageB))?.draftOccurrenceKey).toBe(occurrence);

    await page.getByTestId("message-input-root").getByRole("button", { name: "Create" }).click();
    await probeA.waitForRequests(1);
    const requestA = probeA.requests[0]!;
    await expect
      .poll(
        async () => (await readPersistedCreationAttempts(pageB)).attempts[requestA.idempotencyKey!],
      )
      .toBeTruthy();

    await probeB.waitForRequests(1);
    const requestB = probeB.requests[0]!;
    expect(requestB.idempotencyKey).toBe(requestA.idempotencyKey);
    expect(requestB.clientMessageId).toBe(requestA.clientMessageId);
    expect(requestB.requestId).not.toBe(requestA.requestId);
    expect(requestA.idempotencyKey).not.toBe(requestA.clientMessageId);

    const attemptA = (await readPersistedCreationAttempts(page)).attempts[
      requestA.idempotencyKey!
    ]!;
    const attemptB = (await readPersistedCreationAttempts(pageB)).attempts[
      requestB.idempotencyKey!
    ]!;
    expect(attemptB.id).toBe(attemptA.id);
    expect(attemptB.draftId).toBe(attemptA.draftId);
    expect(attemptA.draftOccurrenceKey).toBe(occurrence);

    probeA.release();
    probeB.release();
    await expect(page).toHaveURL(/\/workspace\//);
    const created = await waitForCreatedWorkspace(client, known);
    await expect.poll(() => countWorkspaceAgents(client, created.id)).toBe(1);

    const persistedA = (await readPersistedCreationAttempts(page)).attempts[
      requestA.idempotencyKey!
    ];
    expect(persistedA?.state).toBe("completed");
    expect(persistedA?.milestones.workspaceId).toBe(created.id);
    expect(persistedA?.milestones.agentId).toBeTruthy();
  } finally {
    await pageB.close();
  }
});
