import { useMemo } from "react";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import {
  usePluginCatalogStatus,
  useInstalledPlugins,
  type PluginCatalogStatus,
} from "@/plugins/registry";
import { useSessionStore } from "@/stores/session-store";
import type { PluginFilePanelContribution, InstalledPlugin } from "@/plugins/types";
import { filePanelCatalog, type RenderingFilePanel, type SourceFilePanel } from "./catalog";

/** Props shared by built-in file panels; excludes plugin-owned capabilities such as `openScreen`. */
export type BuiltinFilePanelProps = Omit<PluginFilePanelProps, "openScreen">;

export interface PluginFilePanel {
  id: string;
  builtin: false;
  files: PluginFilePanelContribution["files"];
  plugin: InstalledPlugin;
  contribution: PluginFilePanelContribution;
}
export type FilePanel = RenderingFilePanel | PluginFilePanel | SourceFilePanel;

export function useFilePanels(serverId: string): readonly FilePanel[] {
  const plugins = useInstalledPlugins();
  return useMemo(
    () => hostFilePanels(plugins.filter((plugin) => plugin.serverId === serverId)),
    [plugins, serverId],
  );
}

/** Every host's panels; a plugin installed on several hosts contributes its panels once per host. */
export function useAllHostsFilePanels(): readonly FilePanel[] {
  const plugins = useInstalledPlugins();
  return useMemo(() => hostFilePanels(plugins), [plugins]);
}

function hostFilePanels(plugins: readonly InstalledPlugin[]): readonly FilePanel[] {
  return filePanelCatalog<PluginFilePanel>(
    plugins.flatMap((plugin) =>
      plugin.filePanels.map((contribution) => ({
        id: `plugin:${plugin.id}/${contribution.id}`,
        builtin: false,
        files: contribution.files,
        plugin,
        contribution,
      })),
    ),
  );
}

/**
 * An unsupported host has a complete empty plugin catalogue. A plugin-capable host
 * reports its real catalog status; an error falls back to the built-in panels
 * instead of leaving file opening in a permanent loading state.
 */
export function resolveFilePanelCatalogStatus(input: {
  serverInfo: { features?: { plugins?: boolean } } | null;
  catalogStatus: PluginCatalogStatus;
}): PluginCatalogStatus {
  if (!input.serverInfo) return "loading";
  if (input.serverInfo.features?.plugins !== true) return "ready";
  return input.catalogStatus;
}

export function useFilePanelCatalogStatus(serverId: string): PluginCatalogStatus {
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const catalogStatus = usePluginCatalogStatus(serverId);
  return resolveFilePanelCatalogStatus({ serverInfo, catalogStatus });
}

/** An empty catalog is meaningful only after this connection has loaded it or failed. */
export function useFilePanelCatalogReady(serverId: string): boolean {
  return useFilePanelCatalogStatus(serverId) !== "loading";
}
