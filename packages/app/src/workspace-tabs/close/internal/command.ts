import type { QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { createStore } from "zustand/vanilla";
import type { DismissToast } from "@/components/toast-host";
import { getDesktopHost } from "@/desktop/host";
import { removeResidentBrowserWebview } from "@/desktop/browser/resident-webviews";
import { useBrowserStore } from "@/desktop/browser/store";
import { applyArchivedAgentCloseResults, archiveAgent } from "@/hooks/use-archive-agent";
import { unarchiveAgent, isAgentUnarchiving } from "@/hooks/use-unarchive-agent";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type {
  SetAgentArchiveDesiredBatchItem,
  SetAgentArchiveDesiredOptions,
} from "@/runtime/agent-archive-reconciler";
import { i18n } from "@/i18n/i18next";
import { requestPanelClose } from "@/panels/close-protection";
import { panelResourceKey, panelSupportsHost } from "@/panels/panel-manifest";
import {
  buildHostTerminalsQueryKey,
  removeTerminalFromPayload,
  type ListTerminalsPayload,
} from "@/screens/workspace/terminals/state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { hasUnsavedDraft, useDraftStore } from "@/stores/draft-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { killTerminal } from "@/terminal/kill-terminal";
import {
  type CloseWorkspaceTabTarget,
  canDismissPaneInLayout,
  collectAllTabs,
  findPaneById,
  findPaneContainingTab,
  FOCUSED_PANE_PLACEMENT,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { resolveCloseAgentTabPolicy } from "@/subagents/policies";
import { writeAgentTabLabel } from "@/subagents/open-tab-labels";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { workspaceRefFromKey } from "@/workspace/ref";
import {
  buildBulkCloseConfirmationMessage,
  classifyBulkClosableTabs,
  closeBulkWorkspaceTabs,
} from "./bulk";
import {
  createClosedWorkspaceTabsStore,
  isRecoverableClosedTabTarget,
  type ClosedWorkspaceTabEntry,
} from "./closed-tabs";

/** What closing a tab needs from the app around it. */
export interface WorkspaceTabClosePorts {
  confirm: (input: ConfirmDialogInput) => Promise<boolean>;
  reportError: (message: string) => void;
  reportWarning?: (message: string) => void;
  getClient: (
    serverId: string,
  ) => Pick<
    DaemonClient,
    "clientId" | "killTerminal" | "updateAgent" | "closeItems" | "refreshAgent"
  > | null;
  isConnected?: (serverId: string) => boolean;
  setAgentArchiveDesired?: (
    serverId: string,
    agentId: string,
    desired: "active" | "archived",
    options?: SetAgentArchiveDesiredOptions,
  ) => number;
  setAgentArchiveDesiredBatch?: (
    items: readonly SetAgentArchiveDesiredBatchItem[],
    options?: { immediate?: boolean },
  ) => void;
  whenAgentArchiveSettled?: (serverId: string, agentId: string) => Promise<void>;
  isAgentUnarchiving?: (serverId: string, agentId: string) => boolean;
  isAgentArchiving?: (serverId: string, agentId: string) => boolean;
  showAgentArchivedToast?: (input: {
    count: number;
    onUndo: () => void;
    onDismiss: () => void;
  }) => DismissToast;
  pendingTerminals?: {
    has(workspaceKey: string, terminalId: string): boolean;
    cancel(workspaceKey: string, terminalId: string): void;
  };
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

function getAgent(serverId: string, agentId: string): Agent | null {
  const session = useSessionStore.getState().sessions[serverId];
  return session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null;
}

function isMissingAgentRecordError(error: unknown, message: string): boolean {
  if (error instanceof Error && error.name === "AgentNotFoundError") {
    return true;
  }
  return /^agent not found(?:$|\s|:)/i.test(message.trim());
}

function captureTabSnapshot(
  workspaceKey: string,
  tabId: string,
): { paneId: string; index: number; afterTabId?: string; tabState?: JsonValue } {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  if (!layout) return { paneId: "", index: 0 };
  const tab = collectAllTabs(layout.root).find((candidate) => candidate.tabId === tabId);
  const pane = findPaneContainingTab(layout.root, tabId);
  if (!pane) {
    return {
      paneId: "",
      index: 0,
      ...(tab?.state !== undefined ? { tabState: tab.state } : {}),
    };
  }
  const index = pane.tabIds.indexOf(tabId);
  if (index < 0) {
    return {
      paneId: pane.id,
      index: 0,
      ...(tab?.state !== undefined ? { tabState: tab.state } : {}),
    };
  }
  const afterTabId = index > 0 ? pane.tabIds[index - 1] : undefined;
  return {
    paneId: pane.id,
    index,
    ...(afterTabId ? { afterTabId } : {}),
    ...(tab?.state !== undefined ? { tabState: tab.state } : {}),
  };
}

function getLayoutTabs(workspaceKey: string): WorkspaceTabDescriptor[] {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  if (!layout) {
    return [];
  }
  return collectAllTabs(layout.root).map((tab) => {
    const descriptor: WorkspaceTabDescriptor = {
      key: tab.tabId,
      tabId: tab.tabId,
      kind: tab.target.kind,
      target: tab.target,
    };
    if (tab.state !== undefined) {
      descriptor.state = tab.state;
    }
    return descriptor;
  });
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
function removeTabsBatch(
  workspaceKey: string,
  serverId: string,
  targets: ReadonlyArray<{ tabId: string; target: WorkspaceTabTarget }>,
): Set<string> {
  const existingById = new Map(getLayoutTabs(workspaceKey).map((tab) => [tab.tabId, tab.target]));
  const sheets = useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspaceKey] ?? [];
  for (const sheet of sheets) {
    existingById.set(sheet.tab.tabId, sheet.tab.target);
  }

  const closedIds = new Set<string>();
  const layoutTargets: CloseWorkspaceTabTarget[] = [];
  const draftsToClear: string[] = [];

  for (const { tabId, target } of targets) {
    if (!hasCurrentTarget(workspaceKey, tabId, target)) continue;
    if (target.kind === "draft") {
      const current = existingById.get(tabId);
      // The draft can become an agent while the discard prompt is open.
      if (current?.kind !== "draft" || current.draftId !== target.draftId) continue;
      draftsToClear.push(target.draftId);
    }
    if (target.kind === "browser") {
      const { browserId } = target;
      useBrowserStore.getState().removeBrowser(browserId);
      removeResidentBrowserWebview(browserId);
      void getDesktopHost()?.browser?.unregisterWorkspaceBrowser?.(browserId);
    }
    closedIds.add(tabId);
    layoutTargets.push({
      tabId,
      unpinAgent: target.kind === "agent",
      hideAgent: target.kind === "agent",
    });
  }

  if (layoutTargets.length > 0) {
    useWorkspaceLayoutStore.getState().closeTabs(workspaceKey, layoutTargets);
  }

  if (draftsToClear.length > 0) {
    const drafts = useDraftStore.getState();
    for (const draftId of draftsToClear) {
      const draftKey = buildDraftStoreKey({ serverId, agentId: "", draftId });
      drafts.clearDraftInput({ draftKey, lifecycle: "abandoned" });
      drafts.clearDraftMetadata({ draftKey });
    }
  }

  return closedIds;
}

function removeTab(
  workspaceKey: string,
  serverId: string,
  tabId: string,
  target: WorkspaceTabTarget,
): boolean {
  return removeTabsBatch(workspaceKey, serverId, [{ tabId, target }]).has(tabId);
}

export function createWorkspaceTabClose(ports: WorkspaceTabClosePorts) {
  const closing = createStore<ClosingWorkspaceTabs>(() => ({}));
  const closedTabs = createClosedWorkspaceTabsStore();
  // Tracks the latest close or reopen epoch per agent so an older Undo awaiting an
  // in-flight archive cannot unarchive the agent after a newer close already superseded it.
  const latestAgentRecoveryEpoch = new Map<string, number>();
  let nextEntryId = 0;

  async function convergeAgent(
    serverId: string,
    agentId: string,
    desired: "active" | "archived",
    onRefreshed?: (result: { historyDiverged?: boolean }) => void,
  ): Promise<void> {
    if (!ports.setAgentArchiveDesired || !ports.whenAgentArchiveSettled) {
      if (desired === "archived") await archiveAgent({ serverId, agentId });
      else await unarchiveAgent({ serverId, agentId, onRefreshed });
      return;
    }
    let failed = false,
      error: unknown;
    ports.setAgentArchiveDesired(serverId, agentId, desired, {
      immediate: true,
      onHistoryDiverged: () => onRefreshed?.({ historyDiverged: true }),
      onError: (caught) => {
        error = caught;
        failed = true;
      },
    });
    await ports.whenAgentArchiveSettled(serverId, agentId);
    if (failed) throw error;
  }
  const unarchiving = (serverId: string, agentId: string) =>
    ports.isAgentUnarchiving?.(serverId, agentId) ?? isAgentUnarchiving({ serverId, agentId });

  function bumpAgentRecoveryEpoch(serverId: string, agentId: string): number {
    const key = `${serverId}:${agentId}`;
    const next = (latestAgentRecoveryEpoch.get(key) ?? 0) + 1;
    latestAgentRecoveryEpoch.set(key, next);
    return next;
  }

  function isAgentRecoveryEpochCurrent(serverId: string, agentId: string, epoch: number): boolean {
    return latestAgentRecoveryEpoch.get(`${serverId}:${agentId}`) === epoch;
  }

  let activeToast: {
    workspaceKey: string;
    batchId: string;
    dismiss: DismissToast;
  } | null = null;

  function dismissActiveBatchToast(workspaceKey: string, batchId?: string): void {
    if (!activeToast || activeToast.workspaceKey !== workspaceKey) return;
    if (batchId !== undefined && activeToast.batchId !== batchId) return;
    const { dismiss } = activeToast;
    activeToast = null;
    dismiss();
  }

  function presentArchivedToast(workspaceKey: string, batchId: string, count: number): void {
    if (count <= 0 || !ports.showAgentArchivedToast) return;
    let dismiss: DismissToast = () => {};
    const entry = {
      workspaceKey,
      batchId,
      dismiss: () => dismiss(),
    };
    activeToast = entry;
    dismiss = ports.showAgentArchivedToast({
      count,
      onUndo: () => {
        if (activeToast === entry) activeToast = null;
        // Dismiss can synchronously drop the full batch, leaving only the capped stack.
        void restoreClosedBatch(workspaceKey, batchId);
        dismiss();
      },
      onDismiss: () => {
        if (activeToast === entry) activeToast = null;
        closedTabs.discardBatch(workspaceKey, batchId);
      },
    });
  }

  function isTargetOpenInWorkspace(workspaceKey: string, target: WorkspaceTabTarget): boolean {
    const state = useWorkspaceLayoutStore.getState();
    const resourceKey = panelResourceKey(target);
    const layout = state.layoutByWorkspace[workspaceKey];
    if (
      layout &&
      collectAllTabs(layout.root).some((tab) => panelResourceKey(tab.target) === resourceKey)
    ) {
      return true;
    }
    const sheets = state.sheetsByWorkspace[workspaceKey] ?? [];
    return sheets.some((sheet) => panelResourceKey(sheet.tab.target) === resourceKey);
  }

  function isEntryStaleBeforeOpen(
    workspaceKey: string,
    serverId: string,
    entry: ClosedWorkspaceTabEntry,
  ): boolean {
    if (entry.target.kind === "agent") {
      const { agentId } = entry.target;
      const isOpen = isTargetOpenInWorkspace(workspaceKey, entry.target);
      if (entry.closeKind === "archive") {
        // While the archive RPC is still in flight (notably bulk closeItems, which doesn't
        // optimistically stamp archivedAt), an active entry in session.agents is pre-reply.
        if (
          !(
            ports.isAgentArchiving?.(serverId, agentId) ??
            getHostRuntimeStore().isAgentArchiving(serverId, agentId)
          )
        ) {
          const liveAgent =
            useSessionStore.getState().sessions[serverId]?.agents?.get(agentId) ?? null;
          if (liveAgent && !liveAgent.archivedAt) {
            return true;
          }
        }
        const knownAgent = getAgent(serverId, agentId);
        if (isOpen && (!knownAgent || !knownAgent.archivedAt)) {
          return true;
        }
        return false;
      }
      return isOpen;
    }
    return isTargetOpenInWorkspace(workspaceKey, entry.target);
  }

  function resolveReopenPlacement(workspaceKey: string, entry: ClosedWorkspaceTabEntry) {
    const state = useWorkspaceLayoutStore.getState();
    const layout = state.layoutByWorkspace[workspaceKey];
    const explorerSidebarPaneId = selectExplorerSidebarPaneId(state, workspaceKey);
    const originalPane = layout && entry.paneId ? findPaneById(layout.root, entry.paneId) : null;
    const targetHost = originalPane?.id === explorerSidebarPaneId ? "explorer" : "main";
    const canUseOriginalPane = Boolean(
      originalPane && panelSupportsHost(entry.target.kind, targetHost),
    );
    return {
      canUseOriginalPane,
      isExplorerPane: Boolean(canUseOriginalPane && originalPane?.id === explorerSidebarPaneId),
      placement: canUseOriginalPane
        ? { mode: "pane" as const, paneId: entry.paneId }
        : FOCUSED_PANE_PLACEMENT,
      insertionPosition: canUseOriginalPane
        ? {
            ...(entry.afterTabId ? { afterTabId: entry.afterTabId } : {}),
            atIndex: entry.index,
          }
        : undefined,
    };
  }

  function seedArchivedSnapshotIfMissing(
    serverId: string,
    agentId: string,
    snapshot: Agent | undefined,
  ): void {
    if (!snapshot) return;
    const session = useSessionStore.getState().sessions[serverId];
    if (session?.agents?.get(agentId) || session?.agentDetails?.get(agentId)) return;
    const archivedSnapshot: Agent = {
      ...snapshot,
      archivedAt: snapshot.archivedAt ?? new Date(),
    };
    useSessionStore.getState().setAgentDetails(serverId, (previous) => {
      const next = new Map(previous);
      next.set(agentId, archivedSnapshot);
      return next;
    });
  }

  async function waitForPendingArchiveAndCheckNeedsUnarchive(
    serverId: string,
    agentId: string,
    entry: ClosedWorkspaceTabEntry,
  ): Promise<boolean> {
    await (ports.whenAgentArchiveSettled?.(serverId, agentId) ??
      getHostRuntimeStore().whenAgentArchiveSettled(serverId, agentId));
    const latest = getAgent(serverId, agentId);
    return Boolean(latest?.archivedAt || (!latest && entry.agentSnapshot));
  }

  async function unarchiveReopenedAgent(input: {
    workspaceKey: string;
    serverId: string;
    agentId: string;
    openedTabId: string | null;
    entry: ClosedWorkspaceTabEntry;
    recoveryEpoch: number;
    retryNextOnNotFound: boolean;
  }): Promise<void> {
    const {
      workspaceKey,
      serverId,
      agentId,
      openedTabId,
      entry,
      recoveryEpoch,
      retryNextOnNotFound,
    } = input;
    const shouldUnarchive = await waitForPendingArchiveAndCheckNeedsUnarchive(
      serverId,
      agentId,
      entry,
    );
    if (!shouldUnarchive || !isAgentRecoveryEpochCurrent(serverId, agentId, recoveryEpoch)) {
      return;
    }
    const client = ports.getClient(serverId);
    const connected = ports.isConnected ? ports.isConnected(serverId) : Boolean(client);
    if (!client || !connected) {
      ports.reportError(i18n.t("workspace.terminal.hostDisconnected"));
      return;
    }
    try {
      await convergeAgent(serverId, agentId, "active", (refreshed) => {
        if (refreshed.historyDiverged)
          ports.reportWarning?.(i18n.t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"));
      });
    } catch (error) {
      if (!isAgentRecoveryEpochCurrent(serverId, agentId, recoveryEpoch)) return;
      const message = toErrorMessage(error);
      if (isMissingAgentRecordError(error, message)) {
        if (openedTabId) {
          removeTab(workspaceKey, serverId, openedTabId, entry.target);
        }
        useSessionStore.getState().setAgentDetails(serverId, (previous) => {
          if (!previous.has(agentId)) return previous;
          const next = new Map(previous);
          next.delete(agentId);
          return next;
        });
        if (retryNextOnNotFound) {
          await reopenClosedTab(workspaceKey);
        }
        return;
      }
      ports.reportError(message);
    }
  }

  function restoreEntry(
    workspaceKey: string,
    serverId: string,
    entry: ClosedWorkspaceTabEntry,
    options: { retryNextOnNotFound: boolean },
  ): Promise<void> | null {
    const { isExplorerPane, placement, insertionPosition } = resolveReopenPlacement(
      workspaceKey,
      entry,
    );
    const store = useWorkspaceLayoutStore.getState();

    if (entry.target.kind === "agent" && entry.closeKind === "archive") {
      const { agentId } = entry.target;
      const recoveryEpoch = bumpAgentRecoveryEpoch(serverId, agentId);
      seedArchivedSnapshotIfMissing(serverId, agentId, entry.agentSnapshot);
      const openedTabId = store.openTab({
        workspaceKey,
        target: entry.target,
        intent: "reveal",
        pin: true,
        placement,
        insertionPosition,
        ...(entry.tabState !== undefined ? { state: entry.tabState } : {}),
      });
      if (openedTabId && entry.tabState !== undefined) {
        store.setTabState(workspaceKey, openedTabId, entry.tabState);
      }
      if (isExplorerPane && store.layoutMode !== "compact") {
        store.showExplorerSidebar(workspaceKey);
      }
      return unarchiveReopenedAgent({
        workspaceKey,
        serverId,
        agentId,
        openedTabId,
        entry,
        recoveryEpoch,
        retryNextOnNotFound: options.retryNextOnNotFound,
      });
    }

    const openedTabId = store.openTab({
      workspaceKey,
      target: entry.target,
      intent: "reveal",
      placement,
      insertionPosition,
      ...(entry.tabState !== undefined ? { state: entry.tabState } : {}),
    });
    if (openedTabId && entry.tabState !== undefined) {
      store.setTabState(workspaceKey, openedTabId, entry.tabState);
    }
    if (isExplorerPane && store.layoutMode !== "compact") {
      store.showExplorerSidebar(workspaceKey);
    }
    return null;
  }

  async function restoreClosedBatch(workspaceKey: string, batchId: string): Promise<boolean> {
    const identity = workspaceRefFromKey(workspaceKey);
    if (!identity) return false;
    const entries = closedTabs.takeBatch(workspaceKey, batchId);
    if (entries.length === 0) return false;

    const pendingUnarchives: Promise<void>[] = [];
    let restoredAny = false;
    for (const entry of entries) {
      if (isEntryStaleBeforeOpen(workspaceKey, identity.serverId, entry)) continue;
      restoredAny = true;
      const promise = restoreEntry(workspaceKey, identity.serverId, entry, {
        retryNextOnNotFound: false,
      });
      if (promise) pendingUnarchives.push(promise);
    }
    if (pendingUnarchives.length > 0) {
      await Promise.all(pendingUnarchives);
    }
    return restoredAny;
  }

  async function reopenClosedTab(workspaceKey: string): Promise<boolean> {
    const identity = workspaceRefFromKey(workspaceKey);
    if (!identity) return false;

    while (true) {
      const entry = closedTabs.pop(workspaceKey);
      if (!entry) return false;
      if (entry.batchId) {
        dismissActiveBatchToast(workspaceKey, entry.batchId);
      }
      if (isEntryStaleBeforeOpen(workspaceKey, identity.serverId, entry)) {
        continue;
      }
      const unarchive = restoreEntry(workspaceKey, identity.serverId, entry, {
        retryNextOnNotFound: true,
      });
      if (unarchive) {
        void unarchive;
      }
      return true;
    }
  }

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

  async function killHostTerminal(serverId: string, terminalId: string): Promise<void> {
    const client = ports.getClient(serverId);
    if (!client) {
      throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
    }
    await killTerminal(client, terminalId);
  }

  async function closeTerminalTab(input: {
    workspaceKey: string;
    serverId: string;
    tabId: string;
    terminalId: string;
    isCurrent: () => boolean;
  }): Promise<boolean> {
    const { workspaceKey, serverId, tabId, terminalId } = input;
    if (ports.pendingTerminals?.has(workspaceKey, terminalId)) {
      removeTab(workspaceKey, serverId, tabId, { kind: "terminal", terminalId });
      ports.pendingTerminals.cancel(workspaceKey, terminalId);
      return true;
    }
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

    void killHostTerminal(serverId, terminalId).catch(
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

    if (closePolicy.kind === "layout-only" && agent?.parentAgentId && !agent.archivedAt) {
      const client = ports.getClient(serverId);
      if (!client) {
        ports.reportError(i18n.t("common.errors.daemonClientUnavailable"));
        return false;
      }
      try {
        await writeAgentTabLabel({ client, serverId, agentId, open: false });
        // The agent may have been detached while the label was being written.
        closePolicy = resolveCloseAgentTabPolicy(getAgent(serverId, agentId));
      } catch (error) {
        console.error("[workspaceTabClose] Failed to close subagent tab", { error, agentId });
        ports.reportError(i18n.t("workspace.tabs.toasts.failedToCloseAgent"));
        return false;
      }
    }

    if (!input.isCurrent()) return false;
    if (closePolicy.kind === "archive-on-close" && unarchiving(serverId, agentId)) {
      ports.reportError("Wait for the agent to finish reopening before closing it.");
      return false;
    }
    const position = captureTabSnapshot(workspaceKey, tabId);
    const agentSnapshot = getAgent(serverId, agentId) ?? undefined;
    bumpAgentRecoveryEpoch(serverId, agentId);
    if (closePolicy.kind === "archive-on-close") {
      try {
        await convergeAgent(serverId, agentId, "archived");
      } catch {
        ports.reportError(i18n.t("workspace.tabs.toasts.failedToCloseAgent"));
        return false;
      }
    }
    if (!input.isCurrent()) return false;
    const target = { kind: "agent" as const, agentId };
    if (!removeTab(workspaceKey, serverId, tabId, target)) return false;
    rememberAgentClose(
      workspaceKey,
      target,
      position,
      agentSnapshot,
      closePolicy.kind === "archive-on-close",
    );
    return true;
  }

  function rememberAgentClose(
    workspaceKey: string,
    target: { kind: "agent"; agentId: string },
    position: ReturnType<typeof captureTabSnapshot>,
    agentSnapshot: ReturnType<typeof getAgent> | undefined,
    archived: boolean,
  ): void {
    const batchId = archived ? `batch-${++nextEntryId}` : undefined;
    closedTabs.push(workspaceKey, [
      {
        id: `closed-${++nextEntryId}`,
        target,
        ...position,
        closeKind: batchId ? "archive" : "layout-only",
        ...(agentSnapshot ? { agentSnapshot } : {}),
        ...(batchId ? { batchId } : {}),
      },
    ]);
    if (batchId) presentArchivedToast(workspaceKey, batchId, 1);
  }

  /** Closes one tab after its guards, then releases what it owns. Resolves true once removed. */
  async function closeTab(workspaceKey: string, tabId: string): Promise<boolean> {
    const workspace = workspaceRefFromKey(workspaceKey);
    const target = currentTarget(workspaceKey, tabId);
    if (!workspace || !target) return false;
    const { serverId } = workspace;
    const identity = { workspace, tabId };
    const instanceRevision =
      useWorkspaceLayoutStore.getState().tabInstanceRevisionsByWorkspace[workspaceKey]?.[tabId];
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
            useWorkspaceLayoutStore.getState().tabInstanceRevisionsByWorkspace[workspaceKey]?.[
              tabId
            ] === instanceRevision &&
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
          const position = captureTabSnapshot(workspaceKey, tabId);
          const removed = removeTab(workspaceKey, serverId, tabId, target);
          if (removed && isRecoverableClosedTabTarget(target)) {
            closedTabs.push(workspaceKey, [
              { id: `closed-${++nextEntryId}`, target, ...position, closeKind: "tab" },
            ]);
          }
          return removed;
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
    const identity = workspaceRefFromKey(workspaceKey);
    if (!identity) {
      return false;
    }
    const { serverId } = identity;
    const classifyTabs = (tabs: WorkspaceTabDescriptor[]) =>
      classifyBulkClosableTabs(
        tabs,
        (agentId) =>
          resolveCloseAgentTabPolicy(getAgent(serverId, agentId)).kind === "layout-only"
            ? "layout-only"
            : "archive",
        (terminalId) => ports.pendingTerminals?.has(workspaceKey, terminalId) ?? false,
      );
    const tabsToConfirm = pickTabs(workspaceKey, tabIds);
    if (tabsToConfirm.length === 0) {
      return true;
    }
    const { titleKey, logLabel } = BULK_CLOSE_PROMPTS[prompt];

    const promptGroups = classifyTabs(tabsToConfirm);
    const instanceRevisions =
      useWorkspaceLayoutStore.getState().tabInstanceRevisionsByWorkspace[workspaceKey];
    const identities = tabsToConfirm.map((tab) => ({ workspace: identity, tabId: tab.tabId }));
    return requestPanelClose({
      identities,
      cancelled: false,
      onPendingChange: (pending) => {
        for (const tab of tabsToConfirm) setClosing(workspaceKey, tab.tabId, pending);
      },
      confirm: (_protectedCount, protectedIdentities) => {
        const protectedTabs = new Set(protectedIdentities.map((panel) => panel.tabId));
        const modifiedCount = tabsToConfirm.filter(
          (tab) => protectedTabs.has(tab.tabId) || isDraftModified(serverId, tab.target),
        ).length;
        const message = buildBulkCloseConfirmationMessage(promptGroups);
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
        // Re-check tabs and pending-vs-live state after confirmation: a starting terminal may have
        // attached while the dialog was open, so it must be killed rather than cancelled.
        const tabsToClose = pickTabs(workspaceKey, tabIds);
        if (tabsToClose.length === 0) {
          return true;
        }
        const groups = classifyTabs(tabsToClose);
        const client = ports.getClient(serverId);
        let allClosed = true;
        const originals = new Map(tabsToClose.map((tab) => [tab.tabId, tab.target]));
        const current = (tabId: string) => {
          const original = originals.get(tabId);
          return (
            !!original &&
            isCurrent({ workspace: identity, tabId }) &&
            useWorkspaceLayoutStore.getState().tabInstanceRevisionsByWorkspace[workspaceKey]?.[
              tabId
            ] === instanceRevisions?.[tabId] &&
            getLayoutTabs(workspaceKey).some((tab) => tab.tabId === tabId) &&
            hasCurrentTarget(workspaceKey, tabId, original)
          );
        };
        if (tabsToClose.some((tab) => !current(tab.tabId))) return false;
        const snapshots = new Map(
          tabsToClose.map((tab) => {
            const { tabState, ...position } = captureTabSnapshot(workspaceKey, tab.tabId);
            return [
              tab.tabId,
              {
                position,
                tabState,
                agent:
                  tab.target.kind === "agent"
                    ? (getAgent(serverId, tab.target.agentId) ?? undefined)
                    : undefined,
              },
            ];
          }),
        );
        for (const tab of tabsToClose) {
          if (tab.target.kind === "agent") bumpAgentRecoveryEpoch(serverId, tab.target.agentId);
        }
        const batchId = `batch-${++nextEntryId}`;
        const archived = new Set(groups.archiveAgentTabs.map((tab) => tab.agentId));
        const entries: ClosedWorkspaceTabEntry[] = [];
        const result = await closeBulkWorkspaceTabs({
          client,
          groups,
          canCloseDestructive: () =>
            !groups.archiveAgentTabs.some(({ agentId }) => unarchiving(serverId, agentId)),
          cancelPendingTerminals: (terminalIds) => {
            for (const terminalId of terminalIds) {
              ports.pendingTerminals?.cancel(workspaceKey, terminalId);
            }
          },
          closeTab: async (tabId, action) => {
            if (!current(tabId)) {
              allClosed = false;
              return;
            }
            await action();
          },
          closeLayoutOnlyAgent: async (agentId) => {
            const agent = getAgent(serverId, agentId);
            if (agent?.parentAgentId && !agent.archivedAt) {
              const labelClient = ports.getClient(serverId);
              if (!labelClient) throw new Error(i18n.t("common.errors.daemonClientUnavailable"));
              await writeAgentTabLabel({ client: labelClient, serverId, agentId, open: false });
            }
            if (
              resolveCloseAgentTabPolicy(getAgent(serverId, agentId)).kind === "archive-on-close"
            ) {
              if (unarchiving(serverId, agentId)) {
                throw new Error("Wait for the agent to finish reopening before closing it.");
              }
              await convergeAgent(serverId, agentId, "archived");
              archived.add(agentId);
            }
          },
          archiveAgentBatch:
            ports.setAgentArchiveDesiredBatch && ports.whenAgentArchiveSettled
              ? async (agentIds) => {
                  const errors = new Set<string>();
                  ports.setAgentArchiveDesiredBatch!(
                    agentIds.map((agentId) => ({
                      serverId,
                      agentId,
                      desired: "archived" as const,
                      onError: () => {
                        errors.add(agentId);
                      },
                    })),
                    { immediate: true },
                  );
                  await Promise.all(
                    agentIds.map((agentId) => ports.whenAgentArchiveSettled!(serverId, agentId)),
                  );
                  return agentIds.flatMap((agentId) => {
                    const agent = getAgent(serverId, agentId);
                    return !errors.has(agentId) && agent?.archivedAt
                      ? [{ agentId, archivedAt: agent.archivedAt.toISOString() }]
                      : [];
                  });
                }
              : undefined,
          onConfirmedAgents:
            ports.setAgentArchiveDesiredBatch && ports.whenAgentArchiveSettled
              ? undefined
              : (agents) =>
                  applyArchivedAgentCloseResults({
                    queryClient: ports.queryClient,
                    serverId,
                    results: [...agents],
                  }),
          closeWorkspaceTabWithCleanup: ({ tabId, target }) => {
            if (!target || !current(tabId) || !removeTab(workspaceKey, serverId, tabId, target)) {
              allClosed = false;
              return;
            }
            const snapshot = snapshots.get(tabId);
            if (snapshot && isRecoverableClosedTabTarget(target)) {
              const isArchived = target.kind === "agent" && archived.has(target.agentId);
              let agentCloseKind: "archive" | "tab" | "layout-only" = "layout-only";
              if (isArchived) {
                agentCloseKind = "archive";
              } else if (snapshot.agent?.archivedAt != null) {
                agentCloseKind = "tab";
              }
              entries.push({
                id: `closed-${++nextEntryId}`,
                target,
                ...snapshot.position,
                ...(snapshot.tabState !== undefined ? { tabState: snapshot.tabState } : {}),
                closeKind: target.kind === "agent" ? agentCloseKind : "tab",
                ...(snapshot.agent ? { agentSnapshot: snapshot.agent } : {}),
                batchId,
              });
            }
            markClosed({ workspace: identity, tabId });
          },
          logLabel,
          warn: (warning, payload) => console.warn(warning, payload),
        });
        // The RPC may close different resource kinds in parallel. Keep the original
        // tab order so a recovered batch is restored in its original order.
        const tabOrder = new Map(
          tabsToClose.map((tab, index) => [panelResourceKey(tab.target), index]),
        );
        entries.sort(
          (a, b) =>
            (tabOrder.get(panelResourceKey(a.target)) ?? 0) -
            (tabOrder.get(panelResourceKey(b.target)) ?? 0),
        );
        const archivedCount = entries.filter((entry) => entry.closeKind === "archive").length;
        if (archivedCount === 0) {
          for (const entry of entries) delete entry.batchId;
        }
        closedTabs.push(workspaceKey, entries);
        if (archivedCount > 0) presentArchivedToast(workspaceKey, batchId, archivedCount);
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

  return {
    closing,
    closedTabs: closedTabs.store,
    closeTab,
    closeTabs,
    closePane,
    reopenClosedTab,
    restoreClosedBatch,
  };
}
