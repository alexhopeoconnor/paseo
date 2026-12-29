// File links, path opening and forge references for every Markdown surface in one workspace.
import { useContext, useMemo, type ReactNode } from "react";
import {
  AssistantFileLinkResolverProvider,
  createInlinePathOpener,
  type InlinePathTarget,
} from "@/assistant-file-links";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useOptionalToast } from "@/contexts/toast-context";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useWorkspace } from "@/stores/session-store-hooks";
import { resolveFileOpenSourceForParentTab } from "./workspace-file-open-command";
import { FOCUSED_PANE_PLACEMENT, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import type { OpenFileDisposition, WorkspaceFileLocation } from "@/workspace/file-open";
import { WorkspaceFileDispatchContext } from "@/workspace/file-open/hook";
import { openWorkspaceTargetBeside } from "@/workspace-tabs/open-beside";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { getWorkspaceDirectory } from "./workspace-selectors";

/**
 * Resolves a path written in Markdown against one workspace. The caller says where files open, and
 * how its Explorer comes on screen before a folder is revealed there.
 */
export function useWorkspacePathOpener({
  serverId,
  workspaceId,
  openFile,
  beforeOpenDirectory,
}: {
  serverId: string;
  workspaceId: string;
  /** Pass a stable callback; a new one replaces the opener. */
  openFile: (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => void;
  beforeOpenDirectory?: () => void;
}) {
  const isCompact = useIsCompactFormFactor();
  const client = useHostRuntimeClient(serverId);
  const workspaceDirectory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const openDirectory = useStableEvent((directoryPath: string) => {
    beforeOpenDirectory?.();
    openWorkspaceExplorerDirectory({
      workspace: workspaceRef(serverId, workspaceId),
      workspaceRoot: workspaceDirectory,
      directoryPath,
      isCompact,
      onOutsideDirectory: openOutsideDirectory,
    });
  });
  return useMemo(
    () =>
      createInlinePathOpener({
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile,
        openDirectory,
        openOutsideDirectory,
      }),
    [workspaceDirectory, client, openFile, openDirectory, openOutsideDirectory],
  );
}

/**
 * Opens a path written in Markdown, while the screen is focused. The screen owns the opener so it
 * can cancel a pending lookup when the user moves on.
 */
export function useWorkspaceMarkdownPathOpener({
  isFocused,
  activeTabId,
}: {
  isFocused: boolean;
  /** A file opened from Markdown is a child of this tab. */
  activeTabId: string | null;
}) {
  const { serverId, workspaceId, key: workspaceKey } = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const dispatchConfirmedFile = useContext(WorkspaceFileDispatchContext);
  const openFile = useStableEvent(
    (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
      if (dispatchConfirmedFile) {
        const source = activeTabId
          ? resolveFileOpenSourceForParentTab({
              parentTabId: activeTabId,
              tabs: useWorkspaceLayoutStore.getState().getWorkspaceTabs(workspaceKey),
            })
          : "chat";
        dispatchConfirmedFile({ location, disposition, source }, (resolved) => {
          if (disposition === "side") {
            openWorkspaceTargetBeside({
              workspaceKey,
              target: resolved,
              parentTabId: activeTabId ?? undefined,
            });
          } else if (disposition === "preferred") {
            commands.tabs.openPreview(resolved, "chatFiles");
          } else {
            const tabId = commands.tabs.open(resolved, {
              placement: FOCUSED_PANE_PLACEMENT,
              ...(activeTabId ? { parentTabId: activeTabId } : {}),
            });
            if (tabId) commands.tabs.reveal(tabId);
          }
        });
        return;
      }
      commands.files.openFromPane({
        request: { location, disposition },
        parentTabId: activeTabId,
      });
    },
  );
  const opener = useWorkspacePathOpener({ serverId, workspaceId, openFile });
  const openPath = useStableEvent((target: InlinePathTarget, disposition: OpenFileDisposition) => {
    if (isFocused) void opener.open(target, disposition);
  });
  return { opener, openPath };
}

/** What Markdown needs to resolve file links and forge references against one workspace. */
export function WorkspaceLinkEnvironment({
  serverId,
  workspaceId,
  paneWorkspace,
  onOpenWorkspaceFile,
  onOpenBrowserUrl,
  children,
}: {
  serverId: string;
  workspaceId: string;
  /** Set where the workspace's panes are on screen, to offer the link actions that change them. */
  paneWorkspace?: WorkspaceRef;
  onOpenWorkspaceFile?: (target: InlinePathTarget, disposition: OpenFileDisposition) => void;
  onOpenBrowserUrl?: (url: string) => void;
  children: ReactNode;
}) {
  const client = useHostRuntimeClient(serverId);
  const descriptor = useWorkspace(serverId, workspaceId);
  const toast = useOptionalToast();
  return (
    <AssistantFileLinkResolverProvider
      client={client}
      serverId={serverId}
      workspace={paneWorkspace}
      workspaceRoot={getWorkspaceDirectory(descriptor) ?? undefined}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenBrowserUrl={onOpenBrowserUrl}
      toast={toast}
    >
      <ForgeShorthandProvider
        forge={descriptor?.forge}
        remoteUrl={descriptor?.gitRuntime?.remoteUrl}
        forgeWeb={descriptor?.forgeWeb}
      >
        {children}
      </ForgeShorthandProvider>
    </AssistantFileLinkResolverProvider>
  );
}

export function WorkspaceMarkdownLinks({
  onOpenWorkspaceFile,
  children,
}: {
  onOpenWorkspaceFile: (target: InlinePathTarget, disposition: OpenFileDisposition) => void;
  children: ReactNode;
}) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  return (
    <WorkspaceLinkEnvironment
      serverId={workspace.serverId}
      workspaceId={workspace.workspaceId}
      paneWorkspace={workspace}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenBrowserUrl={commands.create.browserUrl}
    >
      {children}
    </WorkspaceLinkEnvironment>
  );
}
