import type { PluginTab } from "@getpaseo/plugin/client";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { usePaneContext } from "@/panels/pane-context";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

export interface PanelInstanceIdentity {
  serverId: string;
  workspaceId: string;
  tabId: string;
}

export interface PanelInstanceAttributes {
  modified: boolean;
  retained?: boolean;
  title?: string;
  suspendPendingSave?: () => () => void;
  resolveCloseProtection?: (() => boolean | Promise<boolean>) | null;
}

export interface PanelInstanceSnapshot {
  attributes: PanelInstanceAttributes;
  currentAttributes(): PanelInstanceAttributes;
  isCurrent(): boolean;
}

const DEFAULT_ATTRIBUTES: PanelInstanceAttributes = { modified: false };
const attributesByPanel = new Map<string, PanelInstanceAttributes>();
const listenersByPanel = new Map<string, Set<() => void>>();
const workspaceByPanel = new Map<string, string>();
const publisherByPanel = new Map<string, symbol>();
const allListeners = new Set<() => void>();
let attributesRevision = 0;

export function normalizePanelTitle(title: string | null | undefined): string | undefined {
  const trimmed = title?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizePanelAttributes(attributes: PanelInstanceAttributes): PanelInstanceAttributes {
  const next: PanelInstanceAttributes = { modified: attributes.modified };
  const title = normalizePanelTitle(attributes.title);
  if (title !== undefined) next.title = title;
  if (attributes.modified && attributes.suspendPendingSave !== undefined) {
    next.suspendPendingSave = attributes.suspendPendingSave;
  }
  if (attributes.retained) next.retained = true;
  if (attributes.resolveCloseProtection) {
    next.resolveCloseProtection = attributes.resolveCloseProtection;
  }
  return next;
}

function buildWorkspacePanelKey(workspaceKey: string, tabId: string): string {
  return `${workspaceKey}:${tabId}`;
}

export function buildPanelInstanceKey(identity: PanelInstanceIdentity): string {
  return buildWorkspacePanelKey(buildWorkspaceTabPersistenceKey(identity) ?? "", identity.tabId);
}

/** Looks a panel up by the workspace key the layout store uses. */
export function getWorkspacePanelAttributes(
  workspaceKey: string,
  tabId: string,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildWorkspacePanelKey(workspaceKey, tabId)) ?? DEFAULT_ATTRIBUTES;
}

export function getPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildPanelInstanceKey(identity)) ?? DEFAULT_ATTRIBUTES;
}

/** A completed async close check must never discard a replacement plugin or viewer. */
export function capturePanelInstanceAttributes(
  identity: PanelInstanceIdentity,
): PanelInstanceSnapshot {
  const key = buildPanelInstanceKey(identity);
  const owner = publisherByPanel.get(key);
  const attributes = getPanelInstanceAttributes(identity);
  return {
    attributes,
    currentAttributes: () => getPanelInstanceAttributes(identity),
    isCurrent: () =>
      publisherByPanel.get(key) === owner &&
      getPanelInstanceAttributes(identity).resolveCloseProtection ===
        attributes.resolveCloseProtection,
  };
}

export function setPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  attributes: PanelInstanceAttributes,
): void {
  const key = buildPanelInstanceKey(identity);
  const previous = attributesByPanel.get(key) ?? DEFAULT_ATTRIBUTES;
  const next = normalizePanelAttributes(attributes);
  if (
    previous.modified === next.modified &&
    previous.retained === next.retained &&
    previous.title === next.title &&
    previous.suspendPendingSave === next.suspendPendingSave &&
    previous.resolveCloseProtection === next.resolveCloseProtection
  ) {
    return;
  }
  if (next.modified || next.retained || next.title !== undefined || next.resolveCloseProtection) {
    attributesByPanel.set(key, next);
  } else {
    attributesByPanel.delete(key);
  }
  if (next.modified || next.retained) {
    workspaceByPanel.set(key, buildWorkspaceTabPersistenceKey(identity) ?? "");
  } else {
    workspaceByPanel.delete(key);
  }
  attributesRevision += 1;
  for (const listener of listenersByPanel.get(key) ?? []) listener();
  for (const listener of allListeners) listener();
}

/** Calls back when any panel's attributes change. */
export function subscribeAllPanelInstanceAttributes(listener: () => void): () => void {
  allListeners.add(listener);
  return () => {
    allListeners.delete(listener);
  };
}

export function useModifiedPanelTabIds(input: {
  serverId: string;
  workspaceId: string;
  tabIds: string[];
}): Set<string> {
  return usePanelTabIds(input, false);
}

export function useRetainedPanelTabIds(input: {
  serverId: string;
  workspaceId: string;
  tabIds: string[];
}): Set<string> {
  return usePanelTabIds(input, true);
}

function usePanelTabIds(
  input: {
    serverId: string;
    workspaceId: string;
    tabIds: string[];
  },
  includeRetained: boolean,
): Set<string> {
  const revision = useSyncExternalStore(
    subscribeAllPanelInstanceAttributes,
    () => attributesRevision,
    () => attributesRevision,
  );
  return useMemo(() => {
    void revision;
    return new Set(
      input.tabIds.filter((tabId) => {
        const attributes = getPanelInstanceAttributes({
          serverId: input.serverId,
          workspaceId: input.workspaceId,
          tabId,
        });
        return attributes.modified || (includeRetained && attributes.retained);
      }),
    );
  }, [input.serverId, input.tabIds, input.workspaceId, includeRetained, revision]);
}

export function subscribePanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  listener: () => void,
): () => void {
  const key = buildPanelInstanceKey(identity);
  const listeners = listenersByPanel.get(key) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByPanel.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByPanel.delete(key);
  };
}

export function usePanelInstanceAttributes({
  serverId,
  workspaceId,
  tabId,
}: PanelInstanceIdentity): PanelInstanceAttributes {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribePanelInstanceAttributes({ serverId, workspaceId, tabId }, listener),
    [serverId, tabId, workspaceId],
  );
  const getSnapshot = useCallback(
    () => getPanelInstanceAttributes({ serverId, workspaceId, tabId }),
    [serverId, tabId, workspaceId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Workspace keys protected by mounted panels; dirty state also must survive workspace eviction. */
export function useRetainedPanelWorkspaceKeys(): ReadonlySet<string> {
  const revision = useSyncExternalStore(
    useCallback((listener: () => void) => {
      allListeners.add(listener);
      return () => allListeners.delete(listener);
    }, []),
    () => attributesRevision,
    () => attributesRevision,
  );
  return useMemo(() => {
    void revision;
    return new Set(workspaceByPanel.values());
  }, [revision]);
}

/**
 * Publishes the current panel's runtime attributes. The imperative updater applies an
 * event before React's next render, and a replaced mount cannot publish into its
 * successor because ownership is checked synchronously.
 */
export function usePublishPanelInstanceAttributes(
  attributes: PanelInstanceAttributes,
): (update: Partial<PanelInstanceAttributes>) => void {
  const { serverId, workspaceId, tabId } = usePaneContext();
  const owner = useRef(Symbol("panel attributes")).current;
  const modified = attributes.modified;
  const retained = attributes.retained;
  const title = attributes.title;
  const suspendPendingSave = attributes.suspendPendingSave;
  const resolveCloseProtection = attributes.resolveCloseProtection;
  useLayoutEffect(() => {
    const identity = { serverId, workspaceId, tabId };
    const key = buildPanelInstanceKey(identity);
    publisherByPanel.set(key, owner);
    return () => {
      if (publisherByPanel.get(key) !== owner) return;
      publisherByPanel.delete(key);
      setPanelInstanceAttributes(identity, DEFAULT_ATTRIBUTES);
    };
  }, [owner, serverId, tabId, workspaceId]);
  useLayoutEffect(() => {
    const identity = { serverId, workspaceId, tabId };
    if (publisherByPanel.get(buildPanelInstanceKey(identity)) === owner) {
      setPanelInstanceAttributes(identity, {
        modified,
        retained,
        title,
        suspendPendingSave,
        resolveCloseProtection,
      });
    }
  }, [
    modified,
    retained,
    title,
    owner,
    resolveCloseProtection,
    serverId,
    suspendPendingSave,
    tabId,
    workspaceId,
  ]);
  return useCallback(
    (update: Partial<PanelInstanceAttributes>) => {
      const identity = { serverId, workspaceId, tabId };
      if (publisherByPanel.get(buildPanelInstanceKey(identity)) !== owner) return;
      setPanelInstanceAttributes(identity, { ...getPanelInstanceAttributes(identity), ...update });
    },
    [owner, serverId, tabId, workspaceId],
  );
}

const componentMountKeys = new WeakMap<object, number>();
let nextComponentMountKey = 1;

/** Returns a stable numeric React key for a component function/object identity. */
export function getComponentMountKey(component: object): number {
  let key = componentMountKeys.get(component);
  if (key === undefined) {
    key = nextComponentMountKey++;
    componentMountKeys.set(component, key);
  }
  return key;
}

/**
 * Publishes tab state (`modified`, `title`, retention and close protection) for the
 * current pane tab and resets it on unmount.
 *
 * The returned tab is a new object only when `tabId`, `state` or host visibility
 * changes, so a component that reads `tab.state` re-renders on every write.
 * `setTitle`, `setModified`, `setRetained`, `setCloseProtectionResolver` and
 * `setState` never change identity.
 */
export function usePanelTab(options?: {
  suspendPendingSave?: () => () => void;
  visible?: boolean;
}): PluginTab {
  const { tabId, state, setCurrentTabState } = usePaneContext();
  const setState = useStableEvent(setCurrentTabState);
  const [modified, setModifiedState] = useState(false);
  const [retained, setRetainedState] = useState(false);
  const [title, setTitleState] = useState<string | undefined>(undefined);
  const [resolveCloseProtection, setResolverState] = useState<
    (() => boolean | Promise<boolean>) | null
  >(null);
  const publishAttributes = usePublishPanelInstanceAttributes({
    modified,
    retained,
    title,
    suspendPendingSave: options?.suspendPendingSave,
    resolveCloseProtection,
  });
  const setModified = useCallback(
    (value: boolean) => {
      publishAttributes({ modified: value });
      setModifiedState(value);
    },
    [publishAttributes],
  );
  const setRetained = useCallback(
    (value: boolean) => {
      publishAttributes({ retained: value });
      setRetainedState(value);
    },
    [publishAttributes],
  );
  const setTitle = useCallback(
    (nextTitle: string | null) => {
      const next = normalizePanelTitle(nextTitle);
      publishAttributes({ title: next });
      setTitleState(next);
    },
    [publishAttributes],
  );
  const setCloseProtectionResolver = useCallback(
    (resolver: (() => boolean | Promise<boolean>) | null) => {
      publishAttributes({ resolveCloseProtection: resolver });
      setResolverState(() => resolver);
    },
    [publishAttributes],
  );
  const visible = options?.visible;
  return useMemo<PluginTab>(
    () => ({
      id: tabId,
      setModified,
      setRetained,
      setCloseProtectionResolver,
      setTitle,
      state,
      setState,
      ...(visible !== undefined ? { visible } : {}),
    }),
    [
      setState,
      setTitle,
      setModified,
      setRetained,
      setCloseProtectionResolver,
      state,
      tabId,
      visible,
    ],
  );
}
