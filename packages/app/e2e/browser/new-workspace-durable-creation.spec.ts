import { expect, test } from "../support/fixtures";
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
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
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
