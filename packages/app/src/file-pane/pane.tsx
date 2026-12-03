import { requestPanelClose } from "@/panels/close-protection";
import { pluginSurfaceKey } from "@/plugins/surface-error-boundary";
import { WorkspaceFileDispatchContext } from "@/workspace/file-open/hook";
import { confirmDialog } from "@/utils/confirm-dialog";
import { usePaneContext } from "@/panels/pane-context";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { PluginFile, PluginTab } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { Download } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  useFileHandle,
  useFileHandleSnapshot,
  type FileHandle,
  type FileHandleSnapshot,
} from "@/file-panels/file";
import { FilePanelLoading } from "@/file-panels/loading";
import { FilePanelPicker, FilePanelView, useFilePanelChoice, type FilePanel } from "@/file-panels";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { useFileDownload } from "@/hooks/use-file-download";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { usePublishPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import { useSheetPaneHostIfAny } from "@/screens/workspace/sheet-pane/host";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useHostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import { formatFileSize } from "@/utils/format-file-size";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

function filePaneShowsHostUnavailable(input: {
  isHostUnavailable: boolean;
  target: unknown | null;
  status: FileHandleSnapshot["status"];
}): boolean {
  return input.isHostUnavailable && input.status !== "ready" && input.target !== null;
}

function filePaneHasHandle(handle: FileHandle | null): handle is FileHandle {
  return handle !== null;
}

function filePaneShowsProblem(
  snapshot: FileHandleSnapshot,
): snapshot is Extract<FileHandleSnapshot, { status: "missing" | "error" }> {
  return snapshot.status === "missing" || snapshot.status === "error";
}

function filePaneAsksForPanel(panel: FilePanel | null, unresolved: boolean): boolean {
  return !panel && unresolved;
}

function filePanelRetarget(
  confirmedPanelId: string | null | undefined,
  target: WorkspaceTabTarget,
): WorkspaceTabTarget | null {
  if (!confirmedPanelId || target.kind !== "file" || target.panelId === confirmedPanelId)
    return null;
  return { ...target, panelId: confirmedPanelId };
}

/**
 * The file tab: stats the file, picks its panel and mounts it. The panel reads, saves and shows
 * its own loading; the tab only knows the file exists, its kind, and whether the panel has
 * unsaved changes.
 */
export function FilePane({
  serverId,
  workspaceId,
  workspaceRoot,
  location,
  navigationRevision,
  panelId,
}: {
  serverId: string;
  workspaceId?: string | null;
  workspaceRoot: string;
  location: WorkspaceFileLocation;
  navigationRevision: number;
  panelId?: string;
}) {
  const { t } = useTranslation();
  const identity = usePaneContext();
  const dispatchFile = useContext(WorkspaceFileDispatchContext);
  const connectionStatus = useHostRuntimeConnectionStatus(serverId);
  const isHostUnavailable = connectionStatus === "offline" || connectionStatus === "error";
  const root = workspaceRoot.trim();
  const path = location.path.trim();
  const target = useMemo(
    () => (path ? resolveFilePreviewReadTarget({ path, workspaceRoot: root }) : null),
    [path, root],
  );
  const downloadFile = useFileDownload({
    serverId,
    workspaceId,
    workspaceRoot: target?.cwd ?? root,
  });
  const handleDownload = useCallback(() => {
    if (target) {
      downloadFile({ fileName: path.split(/[\\/]/).pop() ?? path, path: target.path });
    }
  }, [downloadFile, path, target]);
  const absolutePath = useMemo(
    () => buildAbsoluteExplorerPath({ workspaceRoot: root, entryPath: path }),
    [path, root],
  );
  // A hidden tab or a backgrounded app stops observing; observing again reports what changed.
  const isActive = useRetainedPanelActive();
  const isAppVisible = useAppActivelyVisible();
  const handle = useFileHandle({
    serverId,
    target,
    absolutePath,
    observing: isActive && isAppVisible,
  });
  const snapshot = useFileHandleSnapshot(handle);
  const resourceKey = target ? `${target.cwd}:${target.path}` : null;
  const targetKey = resourceKey ? `${resourceKey}:${panelId ?? ""}` : null;
  const { panel, choice, unresolved, confirmedPanelId } = useFilePanelChoice({
    serverId,
    panelId,
    targetKey,
    path,
    fileKind: snapshot.status === "ready" ? snapshot.kind : null,
    presentable: isActive,
    lineNavigation: location.lineStart ? navigationRevision : null,
    confirm(selectedPanelId) {
      if (dispatchFile)
        return dispatchFile(
          {
            location,
            disposition: "main",
            source: "editor",
            viewer: { kind: "panel", panelId: selectedPanelId },
          },
          () => {},
        );
      return requestPanelClose<"render" | "cancelled">({
        identities: [identity],
        cancelled: "cancelled",
        confirm: (protectedCount) =>
          protectedCount === 0
            ? Promise.resolve(true)
            : confirmDialog({
                title: t("workspace.tabs.confirmations.unsavedTitle"),
                message: t("workspace.tabs.confirmations.unsavedMessage"),
                confirmLabel: t("workspace.tabs.confirmations.closeWithoutSaving"),
                cancelLabel: t("workspace.tabs.confirmations.cancel"),
                destructive: true,
              }),
        apply: () => "render",
        didClose: (outcome) => outcome === "render",
      });
    },
  });
  const [modified, setModified] = useState(false);
  const [retained, setRetained] = useState(false);
  const [resolveCloseProtection, setCloseProtectionResolver] = useState<
    (() => boolean | Promise<boolean>) | null
  >(null);
  usePublishPanelInstanceAttributes({
    modified,
    retained,
    suspendPendingSave: handle?.holdWrites,
    resolveCloseProtection,
  });
  const { target: tabTarget, retargetCurrentTab } = identity;
  useEffect(() => {
    const nextTarget = filePanelRetarget(confirmedPanelId, tabTarget);
    if (nextTarget) retargetCurrentTab(nextTarget);
  }, [confirmedPanelId, tabTarget, retargetCurrentTab]);
  const panelLocation = useMemo(
    () => ({
      lineStart: location.lineStart,
      lineEnd: location.lineEnd,
      path,
    }),
    [location.lineEnd, location.lineStart, path],
  );

  const loadingView = (
    <View style={styles.container} testID="workspace-file-pane">
      <FilePanelLoading />
    </View>
  );
  let body;
  if (filePaneShowsHostUnavailable({ isHostUnavailable, target, status: snapshot.status })) {
    body = <Text style={styles.errorText}>{t("workspace.terminal.hostDisconnected")}</Text>;
  } else if (!filePaneHasHandle(handle)) {
    return loadingView;
  } else if (snapshot.status === "loading") {
    return loadingView;
  } else if (filePaneShowsProblem(snapshot)) {
    body = (
      <>
        <Text style={styles.errorText}>
          {snapshot.status === "error" ? snapshot.error : t("panels.file.notFound")}
        </Text>
        <Button variant="outline" onPress={handle.retry}>
          {t("common.actions.retry")}
        </Button>
      </>
    );
  } else if (filePaneAsksForPanel(panel, unresolved)) {
    return (
      <View style={styles.container} testID="workspace-file-pane">
        <FilePanelPicker choice={choice} />
      </View>
    );
  } else if (!panel) {
    body = (
      <>
        <Text style={styles.mutedText}>{t("panels.file.binaryPreviewUnavailable")}</Text>
        <Text style={styles.mutedText}>{formatFileSize(snapshot.size)}</Text>
        <Button variant="outline" leftIcon={Download} onPress={handleDownload}>
          {t("workspace.fileActions.download")}
        </Button>
      </>
    );
  } else {
    return (
      <View style={styles.container} testID="workspace-file-pane">
        <FilePanelPicker choice={choice} />
        <MountedFilePanel
          key={filePanelMountKey(panel, resourceKey)}
          panel={panel}
          file={handle.file}
          params={panelLocation}
          revision={navigationRevision}
          onModifiedChange={setModified}
          onRetainedChange={setRetained}
          onCloseProtectionResolverChange={setCloseProtectionResolver}
        />
      </View>
    );
  }
  return (
    <View style={styles.container} testID="workspace-file-pane">
      <FilePanelPicker choice={choice} />
      <View style={styles.centerState}>{body}</View>
    </View>
  );
}

function filePanelMountKey(panel: FilePanel, targetKey: string | null): string {
  const installation = panel.builtin
    ? "builtin"
    : pluginSurfaceKey(panel.plugin.lifetime, panel.contribution.Component);
  return `${panel.id}:${installation}:${targetKey}`;
}

/** One panel mount owns its attributes until close or installation replacement. */
function MountedFilePanel({
  panel,
  file,
  params,
  revision,
  onModifiedChange,
  onRetainedChange,
  onCloseProtectionResolverChange,
}: {
  panel: FilePanel;
  file: PluginFile;
  params: { path: string; lineStart?: number; lineEnd?: number };
  revision: number;
  onModifiedChange: (modified: boolean) => void;
  onRetainedChange: (retained: boolean) => void;
  onCloseProtectionResolverChange: (resolver: (() => boolean | Promise<boolean>) | null) => void;
}) {
  const { tabId, state, setCurrentTabState } = usePaneContext();
  const retainedVisible = useRetainedPanelActive();
  const sheetHost = useSheetPaneHostIfAny();
  const isTopSheet = useWorkspaceLayoutStore((store) => {
    if (!sheetHost) return true;
    const sheets = store.sheetsByWorkspace[sheetHost.workspaceKey] ?? [];
    const containing = sheets.findIndex((sheet) => sheet.tab.tabId === tabId);
    return containing === -1 || containing === sheets.length - 1;
  });
  const visible = retainedVisible && isTopSheet;
  const tab = useMemo<PluginTab>(
    () => ({
      id: tabId,
      state,
      setState: setCurrentTabState,
      setModified: onModifiedChange,
      setRetained: onRetainedChange,
      setCloseProtectionResolver: onCloseProtectionResolverChange,
      visible,
    }),
    [
      tabId,
      state,
      setCurrentTabState,
      onModifiedChange,
      onRetainedChange,
      onCloseProtectionResolverChange,
      visible,
    ],
  );
  useEffect(
    () => () => {
      onModifiedChange(false);
      onRetainedChange(false);
      onCloseProtectionResolverChange(null);
    },
    [onModifiedChange, onRetainedChange, onCloseProtectionResolverChange],
  );
  return <FilePanelView panel={panel} file={file} tab={tab} params={params} revision={revision} />;
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
  },
  errorText: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  mutedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
