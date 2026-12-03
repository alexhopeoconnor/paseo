import type { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { createStore } from "zustand/vanilla";
import { getDesktopHost } from "@/desktop/host";
import { removeResidentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { useBrowserStore } from "@/desktop/browser/store";
import { archiveAgent } from "@/hooks/use-archive-agent";
import { i18n } from "@/i18n/i18next";
import { requestPanelClose } from "@/panels/close-protection";
import { panelResourceKey } from "@/panels/panel-manifest";
import {
  buildHostTerminalsQueryKey,
  removeTerminalFromPayload,
  type ListTerminalsPayload,
} from "@/screens/workspace/terminals/state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { hasUnsavedDraft, useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import {
  canDismissPaneInLayout,
  collectAllTabs,
  findPaneById,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { resolveCloseAgentTabPolicy } from "@/subagents/policies";
import { getOrCreateClientId } from "@/utils/client-id";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import { parseWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  buildBulkCloseConfirmationMessage,
  classifyBulkClosableTabs,
  closeBulkWorkspaceTabs,
  type BulkCloseConfirmationLabels,
} from "./bulk";

/** What closing a tab needs from the app around it. */
export interface WorkspaceTabClosePorts {
  confirm: (input: ConfirmDialogInput) => Promise<boolean>;
  reportError: (message: string) => void;
  getClient: (
    serverId: string,
  ) => Pick<DaemonClient, "killTerminal" | "updateAgent" | "closeItems"> | null;
  queryClient: QueryClient;
}

/** Which neighbours of a tab are being closed together; picks the prompt's title. */
export type BulkCloseScope = "left" | "right" | "others";

export type ClosingWorkspaceTabs = Readonly<Record<string, ReadonlySet<string> | undefined>>;

const BULK_CLOSE_PROMPTS = {
  left: {
    titleKey: "workspace.tabs.confirmations.closeTabsLeftTitle",
    logLabel: "to the left",
  },
  right: {
    titleKey: "workspace.tabs.confirmations.closeTabsRightTitle",
    logLabel: "to the right",
  },
  others: {
    titleKey: "workspace.tabs.confirmations.closeOtherTabsTitle",
    logLabel: "from close other tabs",
  },
  pane: {
    titleKey: "workspace.tabs.confirmations.closePaneTitle",
    logLabel: "from pane close",
  },
} as const;

const BULK_CLOSE_LABELS: BulkCloseConfirmationLabels = {
  all: (counts) => i18n.t("workspace.tabs.confirmations.bulk.all", counts),
  agentsAndTerminals: (counts) =>
    i18n.t("workspace.tabs.confirmations.bulk.agentsAndTerminals", counts),
  terminalsAndTabs: (counts) =>
    i18n.t("workspace.tabs.confirmations.bulk.terminalsAndTabs", counts),
  agentsAndTabs: (counts) => i18n.t("workspace.tabs.confirmations.bulk.agentsAndTabs", counts),
  terminals: (counts) => i18n.t("workspace.tabs.confirmations.bulk.terminals", counts),
  tabs: (counts) => i18n.t("workspace.tabs.confirmations.bulk.tabs", counts),
  agents: (counts) => i18n.t("workspace.tabs.confirmations.bulk.agents", counts),
};

function getAgent(serverId: string, agentId: string) {
  return useSessionStore.getState().sessions[serverId]?.agents?.get(agentId) ?? null;
}

function getLayoutTabs(workspaceKey: string): WorkspaceTabDescriptor[] {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  if (!layout) {
    return [];
  }
  return collectAllTabs(layout.root).map((tab) => ({
    key: tab.tabId,
    tabId: tab.tabId,
    kind: tab.target.kind,
    target: tab.target,
  }));
}

function currentTarget(workspaceKey: string, tabId: string): WorkspaceTabTarget | undefined {
  const state = useWorkspaceLayoutStore.getState();
  return (
    state.sheetsByWorkspace[workspaceKey]?.find((sheet) => sheet.tab.tabId === tabId)?.tab.target ??
    getLayoutTabs(workspaceKey).find((tab) => tab.tabId === tabId)?.target
  );
}

function hasCurrentTarget(
  workspaceKey: string,
  tabId: string,
  target: WorkspaceTabTarget,
): boolean {
  const current = currentTarget(workspaceKey, tabId);
  return !!current && panelResourceKey(current) === panelResourceKey(target);
}

function pickTabs(workspaceKey: string, tabIds: readonly string[]): WorkspaceTabDescriptor[] {
  const tabsById = new Map(getLayoutTabs(workspaceKey).map((tab) => [tab.tabId, tab]));
  return tabIds.flatMap((tabId) => {
    const tab = tabsById.get(tabId);
    return tab ? [tab] : [];
  });
}

function isDraftModified(serverId: string, target: WorkspaceTabTarget | undefined): boolean {
  if (target?.kind !== "draft") return false;
  const draftKey = buildDraftStoreKey({ serverId, agentId: "", draftId: target.draftId });
  useDraftStore.getState().flushDraftText(draftKey);
  return hasUnsavedDraft(useDraftStore.getState(), draftKey);
}

/** Removes the tab and everything this client holds for it. Daemon resources are the caller's. */
function removeTab(
  workspaceKey: string,
  serverId: string,
  tabId: string,
  target: WorkspaceTabTarget,
): boolean {
  // An awaited dialog, archive or remote-editor check cannot close a replacement tab.
  if (!hasCurrentTarget(workspaceKey, tabId, target)) return false;
  const layout = useWorkspaceLayoutStore.getState();
  if (target.kind === "agent") {
    layout.unpinAgent(workspaceKey, target.agentId);
    layout.hideAgent(workspaceKey, target.agentId);
  }
  if (target.kind === "browser") {
    const { browserId } = target;
    useBrowserStore.getState().removeBrowser(browserId);
    removeResidentBrowserWebview(browserId);
    void getDesktopHost()?.browser?.unregisterWorkspaceBrowser?.(browserId);
  }
  layout.closeTab(workspaceKey, tabId);
  if (target.kind === "draft") {
    const draftKey = buildDraftStoreKey({ serverId, agentId: "", draftId: target.draftId });
    const drafts = useDraftStore.getState();
    drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
    drafts.clearDraftMetadata({ draftKey });
  }
  return true;
}

export function createWorkspaceTabClose(ports: WorkspaceTabClosePorts) {
  const closing = createStore<ClosingWorkspaceTabs>(() => ({}));

  function setClosing(workspaceKey: string, tabId: string, isClosing: boolean): void {
    closing.setState((state) => {
      const tabIds = new Set(state[workspaceKey]);
      if (isClosing) tabIds.add(tabId);
      else tabIds.delete(tabId);
      return { [workspaceKey]: tabIds };
    });
  }

  /** Runs one close per tab at a time; a repeat while it is pending does nothing. */
  async function whileClosing(
    workspaceKey: string,
    tabId: string,
    close: () => Promise<boolean>,
  ): Promise<boolean> {
    if (closing.getState()[workspaceKey]?.has(tabId)) {
      return false;
    }
    setClosing(workspaceKey, tabId, true);
    try {
      return await close();
    } finally {
      setClosing(workspaceKey, tabId, false);
    }
  }

  async function killTerminal(serverId: string, terminalId: string): Promise<void> {
    const client = ports.getClient(serverId);
    if (!client) {
      throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
    }
    const payload = await client.killTerminal(terminalId);
    if (!payload.success) {
      throw new Error("Unable to close terminal");
    }
  }

  async function closeTerminalTab(input: {
    workspaceKey: string;
    serverId: string;
    tabId: string;
    terminalId: string;
    isCurrent: () => boolean;
  }): Promise<boolean> {
    const { workspaceKey, serverId, tabId, terminalId } = input;
    const confirmed = await ports.confirm({
      title: i18n.t("workspace.tabs.confirmations.closeTerminalTitle"),
      message: i18n.t("workspace.tabs.confirmations.closeTerminalMessage"),
      confirmLabel: i18n.t("workspace.tabs.confirmations.close"),
      cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
      destructive: true,
    });
    if (!confirmed || !input.isCurrent()) {
      return false;
    }

    const queryKey = buildHostTerminalsQueryKey(serverId);
    // Only lists holding the terminal are written: a write also bumps a list's update time.
    ports.queryClient.setQueriesData<ListTerminalsPayload>(
      {
        queryKey,
        predicate: (query) =>
          (query.state.data as ListTerminalsPayload | undefined)?.terminals.some(
            (terminal) => terminal.id === terminalId,
          ) ?? false,
      },
      removeTerminalFromPayload(terminalId),
    );
    removeTab(workspaceKey, serverId, tabId, { kind: "terminal", terminalId });

    void killTerminal(serverId, terminalId).catch(
      () => void ports.queryClient.invalidateQueries({ queryKey }),
    );
    return true;
  }

  async function closeAgentTab(input: {
    workspaceKey: string;
    serverId: string;
    tabId: string;
    agentId: string;
    isCurrent: () => boolean;
  }): Promise<boolean> {
    const { workspaceKey, serverId, tabId, agentId } = input;
    const agent = getAgent(serverId, agentId);
    let closePolicy = resolveCloseAgentTabPolicy(agent);

    if (agent?.status === "running" && closePolicy.kind === "archive-on-close") {
      const confirmed = await ports.confirm({
        title: i18n.t("workspace.tabs.confirmations.archiveRunningAgentTitle"),
        message: i18n.t("workspace.tabs.confirmations.archiveRunningAgentMessage"),
        confirmLabel: i18n.t("workspace.tabs.confirmations.archive"),
        cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
        destructive: true,
      });
      if (!confirmed || !input.isCurrent()) {
        return false;
      }
    }

    if (closePolicy.kind === "layout-only") {
      const client = ports.getClient(serverId);
      if (!client) {
        ports.reportError(i18n.t("common.errors.daemonClientUnavailable"));
        return false;
      }
      try {
        const clientId = await getOrCreateClientId();
        await client.updateAgent(agentId, {
          labels: { [getOpenAgentTabLabel(clientId)]: "false" },
        });
        // The agent may have been detached while the label was being written.
        closePolicy = resolveCloseAgentTabPolicy(getAgent(serverId, agentId));
      } catch (error) {
        console.error("[workspaceTabClose] Failed to close subagent tab", { error, agentId });
        ports.reportError(i18n.t("workspace.tabs.toasts.failedToCloseAgent"));
        return false;
      }
    }

    if (!input.isCurrent()) return false;
    if (closePolicy.kind === "archive-on-close") {
      try {
        await archiveAgent(ports.queryClient, { serverId, agentId });
      } catch {
        ports.reportError(i18n.t("workspace.tabs.toasts.failedToCloseAgent"));
        return false;
      }
    }
    if (!input.isCurrent()) return false;
    return removeTab(workspaceKey, serverId, tabId, { kind: "agent", agentId });
  }

  /** Closes one tab after its guards, then releases what it owns. Resolves true once removed. */
  async function closeTab(workspaceKey: string, tabId: string): Promise<boolean> {
    const workspace = parseWorkspaceTabPersistenceKey(workspaceKey);
    const target = currentTarget(workspaceKey, tabId);
    if (!workspace || !target) return false;
    const { serverId } = workspace;
    const identity = { ...workspace, tabId };
    const isSheet = () =>
      Boolean(
        useWorkspaceLayoutStore
          .getState()
          .sheetsByWorkspace[workspaceKey]?.some((candidate) => candidate.tab.tabId === tabId),
      );
    const sheet = isSheet();
    return whileClosing(workspaceKey, tabId, () =>
      requestPanelClose({
        identities: [identity],
        cancelled: false,
        confirm: (protectedCount) => {
          if (protectedCount === 0 && !isDraftModified(serverId, target))
            return Promise.resolve(true);
          return ports.confirm({
            title: i18n.t("workspace.tabs.confirmations.unsavedTitle"),
            message: i18n.t("workspace.tabs.confirmations.unsavedMessage"),
            confirmLabel: i18n.t("workspace.tabs.confirmations.closeWithoutSaving"),
            cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
            destructive: true,
          });
        },
        apply: async (isPanelCurrent) => {
          const isCurrent = () =>
            isPanelCurrent(identity) &&
            isSheet() === sheet &&
            hasCurrentTarget(workspaceKey, tabId, target);
          if (!isCurrent()) return false;
          // Sheets dismiss a view, without releasing its underlying resource.
          if (sheet) {
            const stillSheet = useWorkspaceLayoutStore
              .getState()
              .sheetsByWorkspace[workspaceKey]?.some((candidate) => candidate.tab.tabId === tabId);
            if (!stillSheet) return false;
            useWorkspaceLayoutStore.getState().closeTab(workspaceKey, tabId);
            return true;
          }
          if (target.kind === "terminal") {
            return closeTerminalTab({
              workspaceKey,
              serverId,
              tabId,
              terminalId: target.terminalId,
              isCurrent,
            });
          }
          if (target.kind === "agent") {
            return closeAgentTab({
              workspaceKey,
              serverId,
              tabId,
              agentId: target.agentId,
              isCurrent,
            });
          }
          return removeTab(workspaceKey, serverId, tabId, target);
        },
        didClose: (closed) => closed,
      }),
    );
  }

  /** One prompt for the whole set. Resolves false when the user declines it. */
  async function closeTogether(
    workspaceKey: string,
    tabIds: readonly string[],
    prompt: keyof typeof BULK_CLOSE_PROMPTS,
  ): Promise<boolean> {
    const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
    if (!identity) {
      return false;
    }
    const { serverId } = identity;
    const tabsToClose = pickTabs(workspaceKey, tabIds);
    if (tabsToClose.length === 0) {
      return true;
    }
    const { titleKey, logLabel } = BULK_CLOSE_PROMPTS[prompt];
    const client = ports.getClient(serverId);

    const groups = classifyBulkClosableTabs(tabsToClose, (agentId) =>
      resolveCloseAgentTabPolicy(getAgent(serverId, agentId)).kind === "layout-only"
        ? "layout-only"
        : "archive",
    );
    const identities = tabsToClose.map((tab) => ({ ...identity, tabId: tab.tabId }));
    return requestPanelClose({
      identities,
      cancelled: false,
      onPendingChange: (pending) => {
        for (const tab of tabsToClose) setClosing(workspaceKey, tab.tabId, pending);
      },
      confirm: (_protectedCount, protectedIdentities) => {
        const protectedTabs = new Set(protectedIdentities.map((panel) => panel.tabId));
        const modifiedCount = tabsToClose.filter(
          (tab) => protectedTabs.has(tab.tabId) || isDraftModified(serverId, tab.target),
        ).length;
        const message = buildBulkCloseConfirmationMessage(groups, BULK_CLOSE_LABELS);
        return ports.confirm({
          title: i18n.t(titleKey),
          message:
            modifiedCount > 0
              ? `${message}\n\n${i18n.t("workspace.tabs.confirmations.bulkUnsaved", { count: modifiedCount })}`
              : message,
          confirmLabel: i18n.t("workspace.tabs.confirmations.close"),
          cancelLabel: i18n.t("workspace.tabs.confirmations.cancel"),
          destructive: true,
        });
      },
      apply: async (isCurrent, markClosed) => {
        let allClosed = true;
        const originals = new Map(tabsToClose.map((tab) => [tab.tabId, tab.target]));
        const current = (tabId: string) => {
          const original = originals.get(tabId);
          return (
            !!original &&
            isCurrent({ ...identity, tabId }) &&
            getLayoutTabs(workspaceKey).some((tab) => tab.tabId === tabId) &&
            hasCurrentTarget(workspaceKey, tabId, original)
          );
        };
        if (tabsToClose.some((tab) => !current(tab.tabId))) return false;
        const result = await closeBulkWorkspaceTabs({
          client,
          groups,
          closeTab: async (tabId, action) => {
            if (!current(tabId)) {
              allClosed = false;
              return;
            }
            await action();
          },
          closeLayoutOnlyAgent: async (agentId) => {
            if (!client) throw new Error(i18n.t("common.errors.daemonClientUnavailable"));
            const clientId = await getOrCreateClientId();
            await client.updateAgent(agentId, {
              labels: { [getOpenAgentTabLabel(clientId)]: "false" },
            });
            if (
              resolveCloseAgentTabPolicy(getAgent(serverId, agentId)).kind === "archive-on-close"
            ) {
              await archiveAgent(ports.queryClient, { serverId, agentId });
            }
          },
          closeWorkspaceTabWithCleanup: ({ tabId, target }) => {
            if (!target || !current(tabId) || !removeTab(workspaceKey, serverId, tabId, target)) {
              allClosed = false;
              return;
            }
            markClosed({ ...identity, tabId });
          },
          logLabel,
          warn: (warning, payload) => console.warn(warning, payload),
        });
        if (
          result.error !== null ||
          result.failedAgentIds.length > 0 ||
          result.failedTerminalIds.length > 0 ||
          result.failedLayoutOnlyAgentIds.length > 0
        ) {
          allClosed = false;
          ports.reportError(
            result.error instanceof Error && result.error.message
              ? result.error.message
              : i18n.t("workspace.tabs.toasts.failedToCloseAgent"),
          );
        }
        return allClosed;
      },
      didClose: (closed) => closed,
    });
  }

  function closeTabs(
    workspaceKey: string,
    tabIds: readonly string[],
    scope: BulkCloseScope,
  ): Promise<boolean> {
    return closeTogether(workspaceKey, tabIds, scope);
  }

  /** Closes a pane and its tabs behind one prompt. Resolves true once the pane is gone. */
  async function closePane(workspaceKey: string, paneId: string): Promise<boolean> {
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    if (!layout) {
      return false;
    }
    const pane = findPaneById(layout.root, paneId);
    // Ask before tearing anything down. The layout refuses to dismiss the final
    // visible pane, and discovering that after closing its tabs would cost the
    // user the tabs and leave the pane standing.
    const explorerSidebarPaneId = selectExplorerSidebarPaneId(state, workspaceKey);
    if (!pane || !canDismissPaneInLayout(layout, paneId, explorerSidebarPaneId)) {
      return false;
    }
    if (!(await closeTogether(workspaceKey, pane.tabIds, "pane"))) {
      return false;
    }
    const latest = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    const remaining = latest && findPaneById(latest.root, paneId);
    // A new tab opened while the original set was settling has not been checked.
    if (remaining?.tabIds.length) return false;
    useWorkspaceLayoutStore.getState().closePane(workspaceKey, paneId);
    return true;
  }

  return { closing, closeTab, closeTabs, closePane };
}
