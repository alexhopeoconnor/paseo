import { pluginComposersSource } from "./composer-items/source";
import { getPluginClientApi } from "./client-state/api";
import { callPluginRpc } from "@getpaseo/plugin/client/host";
import type {
  PluginAgentCommandContext,
  PluginCommandCapabilities,
  PluginOpenPanelOptions,
  PluginPanelLocation,
  PluginScreenParams,
  PluginWorkspaceCommandContext,
} from "@getpaseo/plugin/client";
import type { PluginClientStateSource } from "@getpaseo/plugin/client/host";
import type { WorkspaceTabPlacement } from "@/stores/workspace-layout-store";
import { resolvePluginPanelOpenLocation } from "./workspace-panels/locations";
import { buildPluginPanelTarget } from "./workspace-panels/resolution";
import { parsePluginOpenScreenInput } from "./surface-contribution";
import type { InstalledPlugin } from "./types";
import { pluginWorkspaceLayoutSource } from "./workspace-layout";

export interface PluginPanelOpenPayload {
  params?: Record<string, string | number>;
  identityKey?: string;
}

export interface PluginNavigation {
  openSettings(pluginId: string, screenId: string): void;
  openSurface(pluginId: string, surfaceId: string, params?: PluginScreenParams): void;
  openWorkspacePanel(
    pluginId: string,
    panelId: string,
    location: PluginPanelLocation,
    resolved?: PluginPanelOpenPayload,
    placement?: WorkspaceTabPlacement,
  ): void;
  openAgentPanel(
    pluginId: string,
    panelId: string,
    agentId: string,
    location: PluginPanelLocation,
    resolved?: PluginPanelOpenPayload,
    placement?: WorkspaceTabPlacement,
  ): void;
}

/** Internal open signature: a confirmed file request may add placement to the public options. */
export type PluginOpenPanelAction = (
  panelId: string,
  options?: PluginOpenPanelOptions,
  placement?: WorkspaceTabPlacement,
) => void;

export type PluginAgentActionContext = Omit<PluginAgentCommandContext, "openPanel"> & {
  openPanel: PluginOpenPanelAction;
};

export type PluginWorkspaceActionContext = Omit<PluginWorkspaceCommandContext, "openPanel"> & {
  openPanel: PluginOpenPanelAction;
};

export function openPluginPanelFromLegacyCommand(input: {
  plugin: InstalledPlugin;
  navigation: PluginNavigation;
  panelId: string;
  agentId?: string;
  options?: { location?: PluginPanelLocation; placement?: WorkspaceTabPlacement };
}): void {
  const { plugin, navigation, panelId, agentId, options } = input;
  const panel = plugin.workspacePanels.find(
    (candidate) =>
      candidate.id === panelId && (agentId !== undefined || candidate.context === "workspace"),
  );
  if (!panel) throw new Error(`Workspace panel is unavailable: ${panelId}`);
  const location = resolvePluginPanelOpenLocation(panel, options?.location);
  const rawParams = panel.context === "agent" ? { agentId } : {};
  const target = buildPluginPanelTarget(plugin.id, panel, rawParams);
  if (!target) {
    throw new Error(`Panel "${plugin.id}/${panelId}" does not accept these params`);
  }
  const resolved: PluginPanelOpenPayload | undefined =
    target.params !== undefined || target.identityKey !== undefined
      ? {
          ...(target.params !== undefined ? { params: target.params } : {}),
          ...(target.identityKey !== undefined ? { identityKey: target.identityKey } : {}),
        }
      : undefined;
  if (target.context === "workspace") {
    navigation.openWorkspacePanel(plugin.id, panelId, location, resolved, options?.placement);
    return;
  }
  navigation.openAgentPanel(
    plugin.id,
    panelId,
    target.agentId,
    location,
    resolved,
    options?.placement,
  );
}

export function createPluginCapabilities(
  plugin: InstalledPlugin,
  navigation: PluginNavigation,
): PluginCommandCapabilities {
  function openScreen(input: unknown) {
    const { screenId, params } = parsePluginOpenScreenInput(plugin, input);
    navigation.openSurface(plugin.id, screenId, params);
  }
  return {
    paseo: getPluginClientApi(plugin).paseo,
    rpc: (contract, input) => callPluginRpc(contract, plugin.invoke, input),
    openSettings(screenId) {
      if (!plugin.settingsScreens.some((screen) => screen.id === screenId))
        throw new Error(`Plugin settings screen is unavailable: ${screenId}`);
      navigation.openSettings(plugin.id, screenId);
    },
    openScreen,
    composers: (selector) => pluginComposersSource(plugin).resolve(selector),
    // COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
    openSurface: (screenId) => openScreen({ screenId }),
  };
}

export function createPluginAgentActionContext(input: {
  plugin: InstalledPlugin;
  navigation: PluginNavigation;
  state: PluginClientStateSource;
  workspaceId: string;
  agentId: string;
}): PluginAgentActionContext | null {
  const { plugin, navigation, state, workspaceId, agentId } = input;
  const workspace = state.getWorkspace(workspaceId);
  const agent = state.getAgent(agentId);
  if (!workspace || !agent || agent.workspaceId !== workspace.id) return null;
  return {
    context: "agent",
    ...createPluginCapabilities(plugin, navigation),
    workspace,
    agent,
    workspaceLayout: pluginWorkspaceLayoutSource(plugin).layout(workspace.id),
    openPanel(panelId, options, placement) {
      openPluginPanelFromLegacyCommand({
        plugin,
        navigation,
        panelId,
        agentId: agent.id,
        options: { ...options, placement },
      });
    },
  };
}

export function createPluginWorkspaceActionContext(input: {
  plugin: InstalledPlugin;
  navigation: PluginNavigation;
  state: PluginClientStateSource;
  workspaceId: string;
}): PluginWorkspaceActionContext | null {
  const { plugin, navigation, state, workspaceId } = input;
  const workspace = state.getWorkspace(workspaceId);
  if (!workspace) return null;
  return {
    context: "workspace",
    ...createPluginCapabilities(plugin, navigation),
    workspace,
    workspaceLayout: pluginWorkspaceLayoutSource(plugin).layout(workspace.id),
    openPanel(panelId, options, placement) {
      openPluginPanelFromLegacyCommand({
        plugin,
        navigation,
        panelId,
        options: { ...options, placement },
      });
    },
  };
}
