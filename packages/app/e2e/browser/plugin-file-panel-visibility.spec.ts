import { expect, test, type Page } from "../support/fixtures";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { seedWorkspace } from "../support/helpers/seed-client";
import { gotoWorkspace } from "../support/helpers/launcher";
import { openFileExplorer } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { closeSheet, sheet } from "../support/helpers/sheet";
import {
  installMarkdownPanelPlugin,
  openMarkdown,
  PLUGIN_MARKDOWN_OPTION,
  MARKDOWN_PANEL_PLUGIN_ID,
} from "../support/helpers/markdown-file-panel-plugin";

async function choosePlugin(page: Page) {
  await page.getByRole("radio", { name: PLUGIN_MARKDOWN_OPTION, exact: true }).click();
  await page.getByRole("checkbox", { name: "Don't ask me again", exact: true }).click();
  await page.getByRole("button", { name: "Use", exact: true }).click();
}

async function observed(page: Page, name: string): Promise<(boolean | null)[]> {
  return page.evaluate((file) => {
    const data = (
      globalThis as unknown as {
        __filePanelVisibility?: Record<string, (boolean | null)[]>;
      }
    ).__filePanelVisibility;
    return data?.[file] ?? [];
  }, name);
}

test("retained file panels report visible, background and visible again", async ({ page }) => {
  const workspace = await seedWorkspace({
    repoPrefix: "file-panel-visibility-",
    repo: { files: ["first.md", "second.md"].map((path) => ({ path, content: `# ${path}\n` })) },
  });
  const plugin = await installMarkdownPanelPlugin({ observeVisibility: true });
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoWorkspace(page, workspace.workspaceId);
    await approveClientPluginsInUi(page, [MARKDOWN_PANEL_PLUGIN_ID]);
    await openFileExplorer(page);
    await openMarkdown(page, "first.md");
    await choosePlugin(page);
    await expect.poll(async () => (await observed(page, "first.md")).at(-1)).toBe(true);
    await page.getByRole("button", { name: "Open visibility cover", exact: true }).click();
    await expect(page.getByText("Visibility cover panel", { exact: true })).toBeVisible();
    await expect(page.getByTestId("workspace-tab-file_first.md")).toHaveCount(1);
    await expect.poll(async () => (await observed(page, "first.md")).at(-1)).toBe(false);
    await page.getByTestId("workspace-tab-file_first.md").filter({ visible: true }).click();
    await expect.poll(async () => (await observed(page, "first.md")).at(-1)).toBe(true);
    expect(await observed(page, "first.md")).toEqual(expect.arrayContaining([true, false, true]));
  } finally {
    await plugin.uninstall();
    await workspace.cleanup();
  }
});

test("a covered compact file sheet reports hidden and becomes visible again", async ({ page }) => {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "file-panel-sheet-visibility-",
    title: "File visibility",
    initialPrompt: "Open both files",
    featureValues: { mockAssistantResponse: "Open `first.md:1` and `second.md:1` now." },
    repo: { files: ["first.md", "second.md"].map((path) => ({ path, content: `# ${path}\n` })) },
  });
  const plugin = await installMarkdownPanelPlugin({ observeVisibility: true });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: workspace.agentId });
    await approveClientPluginsInUi(page, [MARKDOWN_PANEL_PLUGIN_ID]);
    const firstLink = page.getByText("first.md:1", { exact: true });
    const secondLink = page.getByText("second.md:1", { exact: true });
    await expect(firstLink).toBeVisible();
    await firstLink.click();
    await choosePlugin(page);
    await expect(sheet(page, "first.md")).toBeVisible();
    await expect.poll(async () => (await observed(page, "first.md")).at(-1)).toBe(true);

    // Drive the real background chat link handler to construct a second sheet;
    // a physical pointer cannot reach that link through the first modal sheet.
    await secondLink.dispatchEvent("click");
    await expect(sheet(page, "second.md")).toBeVisible();
    await expect.poll(async () => (await observed(page, "first.md")).at(-1)).toBe(false);
    await expect.poll(async () => (await observed(page, "second.md")).at(-1)).toBe(true);
    await closeSheet(page, "second.md");
    await expect(sheet(page, "first.md")).toBeVisible();
    await expect.poll(async () => (await observed(page, "first.md")).at(-1)).toBe(true);
  } finally {
    await plugin.uninstall();
    await workspace.cleanup();
  }
});
