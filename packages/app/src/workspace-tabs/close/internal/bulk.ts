import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { i18n } from "@/i18n/i18next";

export interface BulkClosableTabGroups {
  archiveAgentTabs: Array<{ tabId: string; agentId: string }>;
  layoutOnlyAgentTabs: Array<{ tabId: string; agentId: string }>;
  terminalTabs: Array<{ tabId: string; terminalId: string }>;
  pendingTerminalTabs: Array<{ tabId: string; terminalId: string }>;
  otherTabs: Array<{ tabId: string; target: WorkspaceTabDescriptor["target"] }>;
}

interface CloseWorkspaceTabWithCleanupInput {
  tabId: string;
  target: WorkspaceTabDescriptor["target"];
}

interface CloseBulkWorkspaceTabsInput {
  client: Pick<DaemonClient, "closeItems"> | null;
  groups: BulkClosableTabGroups;
  closeTab: (tabId: string, action: () => Promise<void>) => Promise<void>;
  closeWorkspaceTabWithCleanup: (input: CloseWorkspaceTabWithCleanupInput) => void;
  closeLayoutOnlyAgent: (agentId: string) => Promise<void>;
  cancelPendingTerminals?: (terminalIds: readonly string[]) => void;
  canCloseDestructive?: () => boolean;
  onConfirmedAgents?: (agents: ReadonlyArray<{ agentId: string; archivedAt: string }>) => void;
  archiveAgentBatch?: (
    agentIds: readonly string[],
  ) => Promise<readonly { agentId: string; archivedAt: string }[]>;
  logLabel: string;
  warn?: (message: string, payload: object) => void;
}

export function classifyBulkClosableTabs(
  tabs: WorkspaceTabDescriptor[],
  resolveAgentCloseKind: (agentId: string) => "archive" | "layout-only" = () => "archive",
  isPendingTerminal: (terminalId: string) => boolean = () => false,
): BulkClosableTabGroups {
  const groups: BulkClosableTabGroups = {
    archiveAgentTabs: [],
    layoutOnlyAgentTabs: [],
    terminalTabs: [],
    pendingTerminalTabs: [],
    otherTabs: [],
  };

  for (const tab of tabs) {
    if (tab.target.kind === "agent") {
      const agentTab = { tabId: tab.tabId, agentId: tab.target.agentId };
      if (resolveAgentCloseKind(tab.target.agentId) === "layout-only") {
        groups.layoutOnlyAgentTabs.push(agentTab);
      } else {
        groups.archiveAgentTabs.push(agentTab);
      }
      continue;
    }
    if (tab.target.kind === "terminal") {
      const entry = { tabId: tab.tabId, terminalId: tab.target.terminalId };
      if (isPendingTerminal(tab.target.terminalId)) {
        groups.pendingTerminalTabs.push(entry);
      } else {
        groups.terminalTabs.push(entry);
      }
      continue;
    }
    groups.otherTabs.push({ tabId: tab.tabId, target: tab.target });
  }

  return groups;
}

export function buildBulkCloseConfirmationMessage(input: BulkClosableTabGroups): string {
  const { archiveAgentTabs, layoutOnlyAgentTabs, terminalTabs, pendingTerminalTabs, otherTabs } =
    input;
  const agentCount = archiveAgentTabs.length;
  const terminalCount = terminalTabs.length;
  const tabCount = layoutOnlyAgentTabs.length + pendingTerminalTabs.length + otherTabs.length;

  const clauses: string[] = [];
  if (agentCount > 0) {
    clauses.push(i18n.t("workspace.tabs.confirmations.bulk.archiveAgents", { count: agentCount }));
  }
  if (terminalCount > 0) {
    clauses.push(
      i18n.t("workspace.tabs.confirmations.bulk.closeTerminals", { count: terminalCount }),
    );
  }
  if (tabCount > 0) {
    clauses.push(i18n.t("workspace.tabs.confirmations.bulk.closeTabs", { count: tabCount }));
  }
  if (clauses.length === 0) {
    clauses.push(i18n.t("workspace.tabs.confirmations.bulk.archiveAgents", { count: 0 }));
  }

  let summary: string;
  if (clauses.length === 1) {
    summary = i18n.t("workspace.tabs.confirmations.bulk.oneItem", { first: clauses[0] });
  } else if (clauses.length === 2) {
    summary = i18n.t("workspace.tabs.confirmations.bulk.twoItems", {
      first: clauses[0],
      second: clauses[1],
    });
  } else {
    summary = i18n.t("workspace.tabs.confirmations.bulk.threeItems", {
      first: clauses[0],
      second: clauses[1],
      third: clauses[2],
    });
  }

  return terminalCount > 0
    ? `${summary} ${i18n.t("workspace.tabs.confirmations.bulk.terminalWarning")}`
    : summary;
}

export interface BulkCloseResult {
  /** Destructive tabs the daemon did not confirm. They stay visible and retryable. */
  failedAgentIds: string[];
  failedTerminalIds: string[];
  failedLayoutOnlyAgentIds: string[];
  /** A transport/daemon failure covering every requested destructive tab. */
  error: unknown | null;
}

function confirmedCloseItemIds(result: {
  agents: readonly { agentId: string }[];
  terminals: readonly { terminalId: string; success: boolean }[];
}): { agents: Set<string>; terminals: Set<string> } {
  return {
    agents: new Set(result.agents.map((agent) => agent.agentId).filter(Boolean)),
    terminals: new Set(
      result.terminals
        .filter((terminal) => terminal.success)
        .map((terminal) => terminal.terminalId)
        .filter(Boolean),
    ),
  };
}

export async function closeBulkWorkspaceTabs(
  input: CloseBulkWorkspaceTabsInput,
): Promise<BulkCloseResult> {
  const {
    client,
    groups,
    closeTab,
    closeWorkspaceTabWithCleanup,
    closeLayoutOnlyAgent,
    cancelPendingTerminals,
    canCloseDestructive,
    onConfirmedAgents,
    logLabel,
    warn,
  } = input;
  const hasDestructiveTabs = groups.archiveAgentTabs.length > 0 || groups.terminalTabs.length > 0;
  const failedLayoutOnlyAgentIds: string[] = [];

  for (const { tabId, agentId } of groups.layoutOnlyAgentTabs) {
    await closeTab(tabId, async () => {
      try {
        await closeLayoutOnlyAgent(agentId);
      } catch (error) {
        failedLayoutOnlyAgentIds.push(agentId);
        warn?.(`[workspaceTabClose] Failed to close subagent tab ${logLabel}`, { error, agentId });
        return;
      }
      closeWorkspaceTabWithCleanup({
        tabId,
        target: { kind: "agent", agentId },
      });
    });
  }

  let error: unknown = null;
  const confirmedAgentIds = new Set<string>();
  const confirmedTerminalIds = new Set<string>();

  if (hasDestructiveTabs) {
    if (canCloseDestructive && !canCloseDestructive()) {
      error = new Error("Wait for the agent to finish reopening before closing it.");
    } else if (!client) {
      error = new Error(i18n.t("common.errors.daemonClientUnavailable"));
      warn?.(`[workspaceTabClose] Failed to bulk close tabs ${logLabel}`, { error });
    } else {
      try {
        const agentIds = groups.archiveAgentTabs.map((tab) => tab.agentId);
        const terminalIds = groups.terminalTabs.map((tab) => tab.terminalId);
        const result = input.archiveAgentBatch
          ? await (async () => {
              const agents = await input.archiveAgentBatch!(agentIds);
              // Retain confirmed agent outcomes even if a later terminal request fails.
              const requested = new Set(agentIds);
              const confirmedAgents = agents.filter((agent) => requested.has(agent.agentId));
              onConfirmedAgents?.(confirmedAgents);
              for (const agent of confirmedAgents) confirmedAgentIds.add(agent.agentId);
              const terminals = terminalIds.length
                ? (await client.closeItems({ agentIds: [], terminalIds })).terminals
                : [];
              return { agents, terminals };
            })()
          : await client.closeItems({ agentIds, terminalIds });
        const confirmed = confirmedCloseItemIds(result);
        const requestedAgentIds = new Set(groups.archiveAgentTabs.map((tab) => tab.agentId));
        if (!input.archiveAgentBatch)
          onConfirmedAgents?.(
            result.agents.filter((agent) => requestedAgentIds.has(agent.agentId)),
          );
        for (const agentId of confirmed.agents) confirmedAgentIds.add(agentId);
        for (const terminalId of confirmed.terminals) confirmedTerminalIds.add(terminalId);
      } catch (caught) {
        error = caught;
        warn?.(`[workspaceTabClose] Failed to bulk close tabs ${logLabel}`, { error: caught });
      }
    }
  }

  const failedAgentIds = groups.archiveAgentTabs
    .filter((tab) => !confirmedAgentIds.has(tab.agentId))
    .map((tab) => tab.agentId);
  const failedTerminalIds = groups.terminalTabs
    .filter((tab) => !confirmedTerminalIds.has(tab.terminalId))
    .map((tab) => tab.terminalId);

  const pendingTerminalIds = groups.pendingTerminalTabs.map((tab) => tab.terminalId);
  if (pendingTerminalIds.length > 0) {
    cancelPendingTerminals?.(pendingTerminalIds);
  }

  await Promise.all([
    ...groups.archiveAgentTabs
      .filter((tab) => confirmedAgentIds.has(tab.agentId))
      .map(({ tabId, agentId }) =>
        closeTab(tabId, async () => {
          closeWorkspaceTabWithCleanup({
            tabId,
            target: { kind: "agent", agentId },
          });
        }),
      ),
    ...groups.terminalTabs
      .filter((tab) => confirmedTerminalIds.has(tab.terminalId))
      .map(({ tabId, terminalId }) =>
        closeTab(tabId, async () => {
          closeWorkspaceTabWithCleanup({
            tabId,
            target: { kind: "terminal", terminalId },
          });
        }),
      ),
    ...groups.pendingTerminalTabs.map(({ tabId, terminalId }) =>
      closeTab(tabId, async () => {
        closeWorkspaceTabWithCleanup({
          tabId,
          target: { kind: "terminal", terminalId },
        });
      }),
    ),
    ...groups.otherTabs.map(({ tabId, target }) =>
      closeTab(tabId, async () => {
        closeWorkspaceTabWithCleanup({ tabId, target });
      }),
    ),
  ]);

  return {
    failedAgentIds,
    failedTerminalIds,
    failedLayoutOnlyAgentIds,
    error,
  };
}
