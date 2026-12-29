import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  AgentQueueCollection,
  type CollectionState,
  type PaseoAgentQueueItem,
  type SyncSnapshot,
  type SyncStore,
} from "@getpaseo/client";

const { flushDraftPersistStorageOrThrowMock } = vi.hoisted(() => ({
  flushDraftPersistStorageOrThrowMock: vi.fn(),
}));
const dictationTestState = vi.hoisted(() => ({
  isRecording: false,
  transcript: "",
  onTranscript: null as ((text: string, meta: { autoSend: boolean }) => void) | null,
}));
const hostRuntimeTestState = vi.hoisted(() => ({
  client: null as unknown,
  isConnected: false,
  waitForArchive: null as (() => Promise<void>) | null,
  acceptSnapshot: null as ((agent: unknown) => void) | null,
}));

vi.mock("@/contexts/toast-context", () => ({
  ToastApiProvider: ({ children }: { children: React.ReactNode }) => children,
  useToast: () => ({ show: vi.fn(), copied: vi.fn(), error: vi.fn() }),
  useOptionalToast: () => null,
}));
vi.mock("@/hooks/use-archive-agent", () => ({
  applyArchivedAgentCloseResults: vi.fn(),
  archiveAgent: vi.fn(async () => undefined),
  clearArchiveAgentPending: vi.fn(),
}));
// Fork navigation is outside this mounted submission/stream boundary.
vi.mock("@/hooks/use-fork-agent", () => ({
  useForkAgent: () => async () => undefined,
}));
vi.mock("react-native-unistyles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-native-unistyles")>();
  return {
    ...actual,
    useUnistyles: () => {
      const { theme, ...rest } = actual.useUnistyles();
      return {
        ...rest,
        theme: {
          ...theme,
          colors: {
            ...theme.colors,
            palette: { ...theme.colors.palette, zinc: { 600: "#52525b" } },
          },
        },
      };
    },
  };
});
vi.mock("@/stores/draft-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/draft-store")>()),
  flushDraftPersistStorageOrThrow: flushDraftPersistStorageOrThrowMock,
}));
vi.mock("@/composer/dictation-recipient", () => ({
  DictationRecipient: ({
    onTranscript,
  }: {
    onTranscript: (text: string, meta: { autoSend: boolean }) => void;
  }) => {
    React.useLayoutEffect(() => {
      dictationTestState.onTranscript = onTranscript;
      return () => {
        dictationTestState.onTranscript = null;
      };
    }, [onTranscript]);
    return null;
  },
}));
vi.mock("@/hooks/use-dictation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-dictation")>()),
  useDictation: () => {
    return {
      isRecording: dictationTestState.isRecording,
      isRecordingActive: () => dictationTestState.isRecording,
      isProcessing: false,
      partialTranscript: "",
      volume: 0,
      duration: 0,
      error: null,
      status: { kind: dictationTestState.isRecording ? "recording" : "idle" },
      canSaveRecording: false,
      startError: null,
      clearStartError: () => undefined,
      startDictation: async () => undefined,
      cancelDictation: async () => undefined,
      confirmDictation: async () => {
        dictationTestState.onTranscript?.(dictationTestState.transcript, { autoSend: false });
      },
      confirmDictationAndSend: async () => {
        dictationTestState.onTranscript?.(dictationTestState.transcript, { autoSend: true });
      },
      retryDictation: () => undefined,
      saveDictationRecording: async () => undefined,
      retryFailedDictation: async () => undefined,
      discardFailedDictation: () => undefined,
      reset: () => undefined,
    };
  },
}));
vi.mock("@/runtime/host-runtime", () => {
  const connectionStatuses = new Map();
  const hosts: never[] = [];
  const runtime = {
    accounts: { replace: () => undefined },
    readCachedSyncRowSync: () => null,
    readCachedSyncRow: async () => null,
    tryAcceptAgentSnapshot: (_serverId: string, agent: unknown) => {
      hostRuntimeTestState.acceptSnapshot?.(agent);
      return agent;
    },
    beginAgentCancellation: () => "test-cancellation",
    settleAgentCancellation: () => undefined,
    whenAgentArchiveSettled: () => hostRuntimeTestState.waitForArchive?.() ?? Promise.resolve(),
    getClient: () => {
      const client = hostRuntimeTestState.client as Record<string, unknown> | null;
      if (!client) return null;
      // The host sync/queue store asks the runtime client for server info.
      // Fixture clients only implement the send/upload surface they need.
      return { getLastServerInfoMessage: () => null, ...client };
    },
    subscribe: (_serverId: string, _listener: () => void) => () => undefined,
    fetchAgentTimeline: async () => {
      throw new Error("Unexpected timeline fetch in submission fixture");
    },
  };
  return {
    HostRuntimeStore: function HostRuntimeStore() {
      throw new Error("Unexpected host runtime construction in fixture");
    },
    HostRuntimeStoreProvider: ({ children }: { children: React.ReactNode }) => children,
    getHostRuntimeStore: () => runtime,
    useHostRuntimeStore: () => runtime,
    hasConfiguredLocalDaemonOverride: () => false,
    isHostRuntimeDirectoryLoading: () => false,
    useHostConfirmation: () => ({ pending: null, answer: () => undefined }),
    useHostMutations: () => ({}),
    useHostRegistryStatus: () => "ready",
    useHostRemovalRevokesAccess: () => false,
    useHostRuntimeClient: () => hostRuntimeTestState.client,
    useHostRuntimeIsConnected: () => hostRuntimeTestState.isConnected,
    isHostRuntimeConnected: () => hostRuntimeTestState.isConnected,
    useHostRuntimeAgentDirectoryStatus: () => null,
    useHostRuntimeConnectionStatus: () => "offline",
    useHostRuntimeConnectionStatuses: () => connectionStatuses,
    useHostRuntimeSnapshot: () => null,
    useHostRuntimeLastError: () => null,
    useHostRuntimeHelloRejection: () => null,
    useHostRuntimeIsDirectoryLoading: () => false,
    useHosts: () => hosts,
    useHostsOnFirstConnection: () => new Set<string>(),
    useHostRegistryLoaded: () => true,
  };
});
vi.mock("@/git/use-status-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/git/use-status-query")>()),
  useCheckoutStatusQuery: () => ({
    status: null,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
  }),
}));
vi.mock("@/git/use-pr-status-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/git/use-pr-status-query")>()),
  useCheckoutPrStatusQuery: () => ({
    status: null,
    githubFeaturesEnabled: true,
    authState: null,
    forge: "github",
    resolvedForge: null,
    payloadError: null,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
  }),
}));

import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CommandCenterProvider } from "@/command-center/provider";
import { ActionRegistryProvider } from "@/actions";
import { createCoreRegistries } from "@/core-actions";
import { KeybindingRegistryProvider } from "@/keyboard";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import type {
  AttachmentStore,
  ChatHistoryContextAttachment,
  ComposerAttachment,
  SaveAttachmentInput,
  UserComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { ComposerTextSource } from "@/composer/text-source";
import {
  __setSubmissionRecoveryStoreForTests,
  createIndexedDbSubmissionRecoveryStore,
  createSubmissionRecoveryRecord,
  type SubmissionRecoveryInspection,
  retainUnsentSubmissionDecision,
  type SubmissionRecoveryLease,
  type SubmissionRecoveryDismissResult,
  type SubmissionRecoveryReceiptSettlement,
  type SubmissionRecoveryRecord,
  type SubmissionRecoveryRetainedPage,
  type SubmissionRecoveryRetireResult,
  type SubmissionRecoveryStore,
  type SubmissionRecoveryUnreadableRecord,
} from "@/stores/workspace-draft-submission-recovery";
import { resolveComposerSubmissionIdentity } from "@/composer/submission/recovery";
import { Composer } from "./index";
import { ComposerEditingSession } from "./editing-session";
import { captureStagedProviderSwitch, useStagedProviderSwitchStore } from "./provider-switch/store";
import { persistPastedTextAttachment } from "./pasted-text-attachment";
import { useAgentInputDraft } from "./draft/input-draft";
import {
  __setDraftPersistFlushForTests,
  __setDraftPersistReleaseAcceptedDraftForTests,
  CANDIDATE_DRAFT_PERSISTENCE_KEY,
  LEGACY_DRAFT_PERSISTENCE_KEY,
  useDraftStore,
} from "@/stores/draft-store";
import { DRAFT_STORE_VERSION, releaseAcceptedDraftRecord } from "@/stores/draft-store/state";
import { selectAgentTurnPresentation, useSessionStore, type Agent } from "@/stores/session-store";
import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import { i18n } from "@/i18n/i18next";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { AgentStreamView } from "@/agent-stream/view";
import { RetainedPanel } from "@/components/retained-panel";
import { PaneFocusProvider, createPaneFocusContextValue } from "@/panels/pane-context";
import {
  getActiveMessageSubmissions,
  getPreparingClientMessageIds,
} from "@/composer/submission/model";
import { selectAgentTimelineTurnPresentation } from "@/stores/session-store";
import { applyStreamEvent, type StreamItem } from "@/types/stream";

interface MutableTextSource {
  textSource: ComposerTextSource;
  set: (text: string) => void;
}

interface MutableAttachmentSource {
  getSnapshot: () => UserComposerAttachment[];
  subscribe: (listener: () => void) => () => void;
  set: (attachments: UserComposerAttachment[]) => void;
}

function createTextSource(initial: string): MutableTextSource {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    textSource: {
      getSnapshot: () => value,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    set: (next) => {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

function createAttachmentSource(initial: UserComposerAttachment[] = []): MutableAttachmentSource {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

function createRunningAgent(agentId: string): Agent {
  return {
    serverId: "server",
    id: agentId,
    provider: "codex",
    status: "running",
    turn: {
      phase: "open",
      turnId: "running-turn",
      startedAt: new Date(0),
      cancellationRequestId: null,
    },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastUserMessageAt: null,
    lastActivityAt: new Date(0),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

function replaceOpenAgentTurn(
  agents: Map<string, Agent>,
  agentId: string,
  turnId: string,
): Map<string, Agent> {
  const current = agents.get(agentId);
  if (!current || current.turn.phase !== "open") return agents;
  const next = new Map(agents);
  next.set(agentId, { ...current, turn: { ...current.turn, turnId } });
  return next;
}

function setOpenAgentTurn(agentId: string, turnId: string): void {
  useSessionStore
    .getState()
    .setAgents("server", (agents) => replaceOpenAgentTurn(agents, agentId, turnId));
}

function makeAgentRunning(agentId: string): void {
  const store = useSessionStore.getState();
  store.initializeSession("server", null as never);
  store.setAgents("server", new Map([[agentId, createRunningAgent(agentId)]]));
}

function makeAgentIdle(agentId: string): void {
  useSessionStore.getState().setAgents("server", (agents) => {
    const agent = agents.get(agentId);
    if (!agent) throw new Error("Missing fixture agent");
    const next = new Map(agents);
    next.set(agentId, {
      ...agent,
      status: "idle",
      turn: { phase: "idle", cancellationRequestId: null },
    });
    return next;
  });
}

function acceptFixtureAgent(agent: Agent): void {
  useSessionStore.getState().setAgents("server", (agents) => new Map(agents).set(agent.id, agent));
}

function enableAgentMessageQueue(): void {
  useSessionStore.getState().updateSessionServerInfo("server", {
    features: { agentMessageQueue: true, providerSwitching: true },
  } as never);
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

/** In-memory SDK transport; the real queue model, Edit action and composer remain mounted. */
function createDelayedEditClient(item: PaseoAgentQueueItem, dispatchWins: boolean) {
  type QueueState = CollectionState<PaseoAgentQueueItem, { held: boolean }>;
  const acknowledgement = createDeferred<void>();
  let withdrawn = false;
  const listeners = new Set<() => void>();
  const queueState = (items: readonly PaseoAgentQueueItem[]): QueueState => ({
    items: [...items],
    byId: new Map(items.map((entry) => [entry.id, entry])),
    meta: { held: false },
  });
  let snapshot: SyncSnapshot<QueueState> = {
    status: "ready",
    data: queueState([item]),
    hasOlder: false,
    loadingOlder: false,
    error: null,
    pending: new Set(),
  };
  const publish = (data: QueueState | null) => {
    snapshot = { ...snapshot, data };
    for (const listener of listeners) listener();
  };
  const store: SyncStore<QueueState> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retry: () => undefined,
    loadOlder: async () => undefined,
    read: async () => {
      if (!snapshot.data) throw new Error("Queue fixture lost its snapshot");
      return snapshot.data;
    },
    optimistic: (overlay) => {
      const previous = snapshot.data;
      publish(overlay.apply(previous));
      return { commit: () => undefined, rollback: () => publish(previous) };
    },
  };
  // DaemonClient.sync is generic over all resources. This fixture admits only
  // this agent's queue and keeps the real collection's state and overlay types.
  const sync = ((resource: unknown, args: unknown) => {
    if (
      resource !== AgentQueueCollection ||
      !args ||
      typeof args !== "object" ||
      !("agentId" in args) ||
      args.agentId !== "agent-a"
    )
      throw new Error("Unexpected sync resource in mounted Edit fixture");
    return store;
  }) as DaemonClient["sync"];
  const withdrawAgentQueueItem = vi.fn<DaemonClient["withdrawAgentQueueItem"]>(
    async (agentId, messageId) => {
      expect([agentId, messageId]).toEqual(["agent-a", item.id]);
      await acknowledgement.promise;
      if (dispatchWins) {
        publish(queueState([{ ...item, state: "dispatching" }]));
        return { withdrawn: false, reason: "already_dispatching" };
      }
      if (withdrawn) return { withdrawn: false, reason: "not_found" };
      withdrawn = true;
      publish(queueState([]));
      return { withdrawn: true, item };
    },
  );
  const client = {
    sync,
    getLastServerInfoMessage: () => ({
      serverId: "server",
      hostname: null,
      version: "0.22.4",
      features: { agentMessageQueue: true },
    }),
    withdrawAgentQueueItem,
  };
  return { client, acknowledge: () => acknowledgement.resolve(), withdrawAgentQueueItem };
}

function queueMicrotaskTurns(remaining: number, callback: () => void): void {
  if (remaining <= 0) {
    callback();
    return;
  }
  queueMicrotask(() => queueMicrotaskTurns(remaining - 1, callback));
}

function createAttachmentStoreForPaste(): {
  store: AttachmentStore;
  saved: SaveAttachmentInput[];
} {
  const saved: SaveAttachmentInput[] = [];
  const dataById = new Map<string, string>();
  let sequence = 0;
  return {
    saved,
    store: {
      storageType: "web-indexeddb",
      save: async (input) => {
        saved.push(input);
        if (input.source.kind !== "bytes") throw new Error("Expected pasted text bytes");
        const id = input.id ?? `pasted-${++sequence}`;
        dataById.set(id, btoa(String.fromCharCode(...input.source.bytes)));
        return {
          id,
          mimeType: input.mimeType ?? "text/plain",
          storageType: "web-indexeddb",
          storageKey: id,
          fileName: input.fileName ?? null,
          byteSize: input.source.bytes.byteLength,
          createdAt: 1,
        };
      },
      encodeBase64: async ({ attachment }) => {
        const data = dataById.get(attachment.storageKey);
        if (!data) throw new Error("Missing pasted attachment bytes");
        return data;
      },
      readBytes: async ({ attachment }) => {
        const data = dataById.get(attachment.storageKey);
        if (!data) throw new Error("Missing pasted attachment bytes");
        return Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      },
      resolvePreviewUrl: async () => "blob:test",
      delete: async () => undefined,
      garbageCollect: async () => undefined,
    },
  };
}

function createRecoveryStore(input: {
  putGate: Promise<void>;
  onPut: (record: SubmissionRecoveryRecord) => void;
  onClaim?: () => void;
  markNeedsReviewGate?: Promise<void>;
  onMarkNeedsReview?: (record: SubmissionRecoveryRecord) => void;
  /** Simulates another tab completing a durable transition before our CAS discard. */
  onDiscardInspected?: (record: SubmissionRecoveryRecord) => SubmissionRecoveryRecord | void;
  initialRecords?: SubmissionRecoveryRecord[];
  unreadable?: SubmissionRecoveryUnreadableRecord[];
  listError?: Error;
}): SubmissionRecoveryStore {
  const records = new Map<string, SubmissionRecoveryRecord>(
    input.initialRecords?.map((record): [string, SubmissionRecoveryRecord] => [record.id, record]),
  );
  return {
    putIfAbsent: async (record) => {
      input.onPut(record);
      await input.putGate;
      const existing = records.get(record.id);
      if (existing) return existing;
      records.set(record.id, record);
      return record;
    },
    get: async (id) => {
      if (typeof id !== "string" || id.length === 0) {
        // Match IndexedDB's DataError for an invalid key, so a press event
        // passed as a record id fails this test instead of being ignored.
        throw new Error("DataError: The parameter is not a valid key.");
      }
      return records.get(id) ?? null;
    },
    list: async () => {
      if (input.listError) throw input.listError;
      return Array.from(records.values());
    },
    inspectOwner: async (scope): Promise<SubmissionRecoveryInspection> => {
      if (input.listError) throw input.listError;
      const owned = Array.from(records.values()).filter(
        (record) =>
          record.submission.serverId === scope.serverId &&
          record.submission.agentId === scope.agentId &&
          record.submission.workspaceId === scope.workspaceId &&
          record.submission.cwd === scope.cwd,
      );
      return { records: owned, unreadable: input.unreadable ?? [] };
    },
    listRetainedPage: async ({
      afterId,
      limit = 200,
    } = {}): Promise<SubmissionRecoveryRetainedPage> => {
      const ids = Array.from(records.values())
        .filter((record) => record.state !== "settled")
        .map((record) => record.id)
        .sort()
        .filter((id) => afterId === undefined || id > afterId);
      const page = ids.slice(0, limit);
      return {
        records: page
          .map((id) => records.get(id))
          .filter((record): record is SubmissionRecoveryRecord => record !== undefined),
        nextAfterId: page.length === limit ? (page[page.length - 1] ?? null) : null,
      };
    },
    listUnreadable: async (): Promise<SubmissionRecoveryUnreadableRecord[]> =>
      input.unreadable ?? [],
    retainUnsent: async (retainInput) => {
      const decision = retainUnsentSubmissionDecision(
        records.get(retainInput.id) ?? null,
        retainInput,
      );
      if (decision.status === "retained") records.set(retainInput.id, decision.record);
      return decision;
    },
    retireBeforeWrite: async ({
      id,
      expectedRevision,
      expectedClientMessageId,
      lease,
      now,
    }): Promise<SubmissionRecoveryRetireResult> => {
      const record = records.get(id);
      if (!record) return { status: "missing" };
      const decision = retainUnsentSubmissionDecision(record, {
        id,
        expectedRevision,
        expectedClientMessageId,
        lease,
        now,
        errorMessage: "",
      });
      if (decision.status !== "retained") {
        return { status: "changed", record };
      }
      const retired: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        state: "retired",
        lease: null,
        dispatchLease: record.dispatchLease ?? lease,
        errorMessage: undefined,
        retiredAt: now,
        retirementReason: "pre-write",
        updatedAt: now,
      };
      records.set(id, retired);
      return { status: "retired", record: retired };
    },
    dismiss: async ({
      id,
      expectedRevision,
      expectedClientMessageId,
      now,
    }): Promise<SubmissionRecoveryDismissResult> => {
      const record = records.get(id);
      if (!record) return { status: "missing" };
      if (
        record.revision !== expectedRevision ||
        record.clientMessageId !== expectedClientMessageId
      ) {
        return { status: "changed", record };
      }
      const dismissed: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        dismissedAt: now,
        updatedAt: now,
      };
      records.set(id, dismissed);
      return { status: "dismissed", record: dismissed };
    },
    markSettledFromReceipt: async ({
      id,
      clientMessageId,
      draftOccurrenceKey,
      acceptanceLevel,
      now,
    }): Promise<SubmissionRecoveryReceiptSettlement> => {
      const record = records.get(id);
      if (!record) return { status: "missing" };
      if (
        record.clientMessageId !== clientMessageId ||
        (draftOccurrenceKey !== undefined && record.draftOccurrenceKey !== draftOccurrenceKey)
      ) {
        return { status: "mismatch", record };
      }
      if (record.state === "settled") return { status: "settled", record };
      if (record.state === "retired" || !record.dispatchLease) {
        return { status: "not-dispatched", record };
      }
      const settled: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        state: "settled",
        lease: null,
        errorMessage: undefined,
        acceptanceLevel,
        acceptedAt: now,
        updatedAt: now,
      };
      records.set(id, settled);
      return { status: "settled", record: settled };
    },
    discardQueued: async ({ id, clientMessageId, submission }) => {
      const record = records.get(id);
      if (!record) return { status: "missing" };
      if (record.state !== "queued") return { status: "not_queued", record };
      if (
        record.clientMessageId !== clientMessageId ||
        record.submission.text !== submission.text ||
        record.submission.attachments !== submission.attachments
      ) {
        return { status: "mismatch", record };
      }
      records.delete(id);
      return { status: "removed" };
    },
    claimForDispatch: async ({ id, ownerId, now, leaseMs }) => {
      input.onClaim?.();
      const record = records.get(id);
      if (!record) return { status: "missing" };
      if (record.state === "settled") return { status: "settled", record };
      if (record.state === "retired") return { status: "retired", record };
      if (record.state === "needs_review") return { status: "needs_review", record };
      if (record.state === "dispatching") return { status: "busy", record };
      const lease: SubmissionRecoveryLease = {
        ownerId,
        fence: `fence:${id}`,
        expiresAt: now + leaseMs,
      };
      const claimed: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        state: "dispatching",
        lease,
        dispatchLease: lease,
        updatedAt: now,
      };
      records.set(id, claimed);
      return { status: "acquired", record: claimed, lease };
    },
    markNeedsReview: async ({ id, lease, errorMessage, now }) => {
      if (input.markNeedsReviewGate) await input.markNeedsReviewGate;
      const record = records.get(id) ?? null;
      if (
        !record ||
        record.state === "settled" ||
        record.state === "retired" ||
        !lease ||
        record.lease?.ownerId !== lease.ownerId ||
        record.lease.fence !== lease.fence
      ) {
        return record;
      }
      const next: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        state: "needs_review",
        lease: null,
        dispatchLease: record.dispatchLease ?? lease,
        errorMessage,
        updatedAt: now,
      };
      records.set(id, next);
      input.onMarkNeedsReview?.(next);
      return next;
    },
    markSettled: async ({ id, lease, now }) => {
      const record = records.get(id) ?? null;
      if (
        !record ||
        record.state === "settled" ||
        record.state === "retired" ||
        !lease ||
        (record.lease?.fence !== lease.fence && record.dispatchLease?.fence !== lease.fence)
      ) {
        return record;
      }
      const next: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        state: "settled",
        lease: null,
        acceptedAt: now,
        updatedAt: now,
      };
      records.set(id, next);
      return next;
    },
    discardInspected: async ({ id, expectedRevision, expectedClientMessageId, now }) => {
      let record = records.get(id);
      if (!record) return { status: "missing" };
      const raced = input.onDiscardInspected?.(record);
      if (raced) {
        record = raced;
        records.set(id, record);
      }
      if (
        record.revision !== expectedRevision ||
        record.clientMessageId !== expectedClientMessageId ||
        record.state !== "queued" ||
        record.lease !== null ||
        record.dispatchLease
      ) {
        return { status: "changed", record };
      }
      const retired: SubmissionRecoveryRecord = {
        ...record,
        revision: record.revision + 1,
        state: "retired",
        lease: null,
        dispatchLease: record.dispatchLease ?? null,
        errorMessage: undefined,
        retiredAt: now,
        retirementReason: "discard-inspected",
        updatedAt: now,
      };
      records.set(id, retired);
      return { status: "removed" };
    },
  };
}

interface ComposerRenderInput {
  agentId: string;
  persistedDraftKey?: string;
  source: MutableTextSource;
  attachmentSource?: MutableAttachmentSource;
  onSubmit: (payload: { text: string; attachments: ComposerAttachment[] }) => Promise<void>;
  clearDraft?: () => void;
  allowEmptySubmit?: boolean;
  hasExternalContent?: boolean;
  isSubmitBlocked?: boolean;
  attachmentScopeKeys?: readonly string[];
  sendBehavior?: "interrupt" | "steer" | "queue";
  editingSession?: ComposerEditingSession;
  /** Exercise the actual host client path instead of the controlled parent submitter. */
  runtimeSubmit?: boolean;
  withStream?: boolean;
  streamActive?: boolean;
  holdStreamTuple?: boolean;
}

interface MountedComposer {
  root: Root;
  container: HTMLDivElement;
  render: (input: ComposerRenderInput) => void;
}

const mounted: MountedComposer[] = [];
const DICTATION_TARGET = { key: "test-draft", sendsTo: "draft", open: null };

function PersistedDraftComposer({
  agentId,
  draftKey,
  onSubmit,
  allowEmptySubmit = false,
  hasExternalContent = false,
  isSubmitBlocked,
  attachmentScopeKeys,
  editingSession,
  runtimeSubmit = false,
}: Pick<
  ComposerRenderInput,
  | "agentId"
  | "onSubmit"
  | "allowEmptySubmit"
  | "hasExternalContent"
  | "isSubmitBlocked"
  | "attachmentScopeKeys"
  | "editingSession"
  | "runtimeSubmit"
> & { draftKey: string }) {
  const draft = useAgentInputDraft({ draftKey });
  return (
    <Composer
      isPaneFocused
      dictationTarget={DICTATION_TARGET}
      serverId="server"
      agentId={agentId}
      workspaceId="workspace"
      cwd="/repo"
      textSource={draft.textSource}
      onChangeText={draft.editText}
      textReplacement={draft.textReplacement}
      attachments={draft.attachments}
      onChangeAttachments={draft.setAttachments}
      getDraftRevision={draft.getRevision}
      clearDraft={draft.clear}
      submissionBinding={draft.submissionBinding}
      submissionSnapshot={draft.submissionSnapshot}
      isDraftHydrated={draft.isHydrated}
      {...(runtimeSubmit ? {} : { onSubmitMessage: onSubmit })}
      allowEmptySubmit={allowEmptySubmit}
      hasExternalContent={hasExternalContent}
      isSubmitBlocked={isSubmitBlocked}
      attachmentScopeKeys={attachmentScopeKeys}
      editingSession={editingSession}
      submitButtonTestID="submit"
    />
  );
}
const testToastApi = {
  show: () => () => undefined,
  copied: () => undefined,
  error: () => undefined,
};

function disposeComposer(entry: MountedComposer): void {
  const index = mounted.indexOf(entry);
  if (index < 0) return;
  mounted.splice(index, 1);
  act(() => entry.root.unmount());
  entry.container.remove();
}

function blockThenLeaveHeldOrigin(
  entry: MountedComposer,
  draftKey: string,
  unmount: boolean,
): void {
  entry.render({
    agentId: "agent-a",
    persistedDraftKey: draftKey,
    source: createTextSource(""),
    onSubmit: vi.fn(),
    runtimeSubmit: true,
    isSubmitBlocked: true,
  });
  if (unmount) {
    disposeComposer(entry);
    return;
  }
  useDraftStore.getState().saveDraftInput({
    draftKey: `${draftKey}:other`,
    draft: { text: "other target D", attachments: [] },
  });
  entry.render({
    agentId: "agent-b",
    persistedDraftKey: `${draftKey}:other`,
    source: createTextSource(""),
    onSubmit: vi.fn(),
    runtimeSubmit: true,
    isSubmitBlocked: false,
  });
}

function ControlledComposer({
  agentId,
  source,
  attachmentSource,
  onSubmit,
  clearDraft,
  allowEmptySubmit = false,
  hasExternalContent = false,
  isSubmitBlocked,
  attachmentScopeKeys,
  editingSession,
  runtimeSubmit = false,
}: ComposerRenderInput) {
  const fallbackAttachmentSource = React.useMemo(() => createAttachmentSource(), []);
  const resolvedAttachmentSource = attachmentSource ?? fallbackAttachmentSource;
  const attachments = React.useSyncExternalStore(
    resolvedAttachmentSource.subscribe,
    resolvedAttachmentSource.getSnapshot,
    resolvedAttachmentSource.getSnapshot,
  );
  const textReplacement = React.useMemo(
    () => ({
      kind: "initial" as const,
      key: `${agentId}:initial`,
      documentKey: agentId,
      text: source.textSource.getSnapshot(),
    }),
    [agentId, source],
  );
  const handleChangeAttachments = React.useCallback(
    (
      updater:
        | UserComposerAttachment[]
        | ((current: UserComposerAttachment[]) => UserComposerAttachment[]),
    ) => {
      const current = resolvedAttachmentSource.getSnapshot();
      resolvedAttachmentSource.set(typeof updater === "function" ? updater(current) : updater);
    },
    [resolvedAttachmentSource],
  );
  const handleClearDraft = React.useCallback(() => {
    if (clearDraft) {
      clearDraft();
      return;
    }
    source.set("");
  }, [clearDraft, source]);
  const handleSubmitMessage = React.useCallback(
    (
      payload: Parameters<NonNullable<React.ComponentProps<typeof Composer>["onSubmitMessage"]>>[0],
    ) => onSubmit(payload),
    [onSubmit],
  );
  return (
    <Composer
      isPaneFocused
      dictationTarget={DICTATION_TARGET}
      serverId="server"
      agentId={agentId}
      workspaceId="workspace"
      cwd="/repo"
      textSource={source.textSource}
      onChangeText={source.set}
      textReplacement={textReplacement}
      attachments={attachments}
      onChangeAttachments={handleChangeAttachments}
      getDraftRevision={TEST_DRAFT_REVISION}
      clearDraft={handleClearDraft}
      {...(runtimeSubmit ? {} : { onSubmitMessage: handleSubmitMessage })}
      allowEmptySubmit={allowEmptySubmit}
      hasExternalContent={hasExternalContent}
      isSubmitBlocked={isSubmitBlocked}
      attachmentScopeKeys={attachmentScopeKeys}
      editingSession={editingSession}
      submitButtonTestID="submit"
    />
  );
}

const EMPTY_TEST_STREAM: StreamItem[] = [];
const TEST_DRAFT_REVISION = () => 0;
const TEST_PANE_FOCUS = createPaneFocusContextValue({
  isWorkspaceFocused: true,
  isPaneFocused: true,
});
const EMPTY_TEST_PERMISSIONS = new Map();
const TEST_STREAM_STYLE = { height: 320, width: 720 };

/** Real stream view fed from one session snapshot, beside the real composer. */
function MountedSubmissionStream({
  agentId,
  active,
  hold,
}: {
  agentId: string;
  active: boolean;
  hold: boolean;
}) {
  const context = React.useMemo(
    () => ({
      serverId: "server",
      id: agentId,
      status: "idle" as const,
      cwd: "/repo",
      workspaceId: "workspace",
    }),
    [agentId],
  );
  const session = useSessionStore((state) => state.sessions.server);
  const submissions = session?.messageSubmissions.get(agentId);
  const tail = session?.agentStreamTail.get(agentId) ?? EMPTY_TEST_STREAM;
  const head = session?.agentStreamHead.get(agentId) ?? EMPTY_TEST_STREAM;
  const current = {
    tail,
    head,
    pending: getActiveMessageSubmissions(submissions),
    preparing: getPreparingClientMessageIds(submissions),
    turn: selectAgentTimelineTurnPresentation(session, agentId),
  };
  const held = React.useRef(current);
  if (!hold) held.current = current;
  const shown = hold ? held.current : current;
  return (
    <PaneFocusProvider value={TEST_PANE_FOCUS}>
      <RetainedPanel active={active} style={TEST_STREAM_STYLE} testID="submission-test-stream">
        <AgentStreamView
          agentId={agentId}
          serverId="server"
          context={context}
          streamItems={shown.tail}
          streamHead={shown.head}
          pendingPermissions={EMPTY_TEST_PERMISSIONS}
          pendingMessageSubmissions={shown.pending}
          preparingClientMessageIds={shown.preparing}
          turnPresentation={shown.turn}
        />
      </RetainedPanel>
    </PaneFocusProvider>
  );
}

function mountComposer(): MountedComposer {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const core = createCoreRegistries();
  const render: MountedComposer["render"] = ({
    agentId,
    persistedDraftKey,
    source,
    attachmentSource,
    onSubmit,
    clearDraft,
    allowEmptySubmit,
    hasExternalContent,
    isSubmitBlocked,
    attachmentScopeKeys,
    sendBehavior,
    editingSession,
    runtimeSubmit,
    withStream,
    streamActive = true,
    holdStreamTuple = false,
  }) => {
    if (sendBehavior) {
      queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
        ...DEFAULT_CLIENT_SETTINGS,
        sendBehavior,
      });
    }
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CommandCenterProvider>
            <ActionRegistryProvider actions={core.actions} scopes={core.scopes}>
              <KeybindingRegistryProvider keybindings={core.keybindings}>
                <KeyboardShiftProvider>
                  <ToastApiProvider api={testToastApi}>
                    {withStream ? (
                      <MountedSubmissionStream
                        agentId={agentId}
                        active={streamActive}
                        hold={holdStreamTuple}
                      />
                    ) : null}
                    {persistedDraftKey ? (
                      <PersistedDraftComposer
                        agentId={agentId}
                        draftKey={persistedDraftKey}
                        onSubmit={onSubmit}
                        allowEmptySubmit={allowEmptySubmit}
                        hasExternalContent={hasExternalContent}
                        isSubmitBlocked={isSubmitBlocked}
                        attachmentScopeKeys={attachmentScopeKeys}
                        editingSession={editingSession}
                        runtimeSubmit={runtimeSubmit}
                      />
                    ) : (
                      <ControlledComposer
                        agentId={agentId}
                        source={source}
                        attachmentSource={attachmentSource}
                        onSubmit={onSubmit}
                        clearDraft={clearDraft}
                        allowEmptySubmit={allowEmptySubmit}
                        hasExternalContent={hasExternalContent}
                        isSubmitBlocked={isSubmitBlocked}
                        attachmentScopeKeys={attachmentScopeKeys}
                        editingSession={editingSession}
                        runtimeSubmit={runtimeSubmit}
                      />
                    )}
                  </ToastApiProvider>
                </KeyboardShiftProvider>
              </KeybindingRegistryProvider>
            </ActionRegistryProvider>
          </CommandCenterProvider>
        </QueryClientProvider>,
      );
    });
  };
  const result = { root, container, render };
  mounted.push(result);
  return result;
}

async function settleReact(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/**
 * The real draft persistence compares the origin-shared raw bytes during a
 * durability barrier. Browser tests write the store directly, so make that raw
 * snapshot match the current in-memory drafts before exercising a real flush.
 */
async function syncDraftPersistenceSnapshot(): Promise<void> {
  const state = useDraftStore.getState();
  localStorage.setItem(
    CANDIDATE_DRAFT_PERSISTENCE_KEY,
    JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: { drafts: state.drafts, createModalDraft: state.createModalDraft },
    }),
  );
  await useDraftStore.persist.rehydrate();
}

async function waitForStreamPaint(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = performance.now();
  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for composer browser condition");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

async function waitForReact(predicate: () => boolean): Promise<void> {
  await act(async () => {
    await waitFor(predicate);
  });
}

async function waitForRecoveryState(
  store: SubmissionRecoveryStore,
  id: string,
  state: SubmissionRecoveryRecord["state"],
): Promise<void> {
  await act(async () => {
    await vi.waitFor(async () => expect((await store.get(id))?.state).toBe(state));
  });
}

function expectFrozenSubmissionCalls(
  kind: "direct" | "queue" | "switch",
  clientMessageId: string,
  sendAgentMessage: unknown,
  switchAgentProvider: unknown,
): void {
  const switchesProvider = kind === "switch";
  expect(sendAgentMessage).toHaveBeenCalledTimes(switchesProvider ? 0 : 1);
  expect(switchAgentProvider).toHaveBeenCalledTimes(switchesProvider ? 1 : 0);
  if (switchesProvider) {
    expect(switchAgentProvider).toHaveBeenCalledWith(
      "agent-a",
      expect.objectContaining({ text: "frozen request A", model: "original-model" }),
    );
  } else {
    expect(sendAgentMessage).toHaveBeenCalledWith(
      "agent-a",
      "frozen request A",
      expect.objectContaining({ messageId: clientMessageId }),
    );
  }
}

function expectNewerProviderChoice(
  kind: "direct" | "queue" | "switch",
  newerSwitch: {
    provider: "claude";
    model: string;
    modeId: null;
    thinkingOptionId: null;
    providerOptions: object;
  },
  applyAgentConfig: unknown,
): void {
  if (kind === "switch") {
    expect(applyAgentConfig).toHaveBeenCalledWith(
      "agent-a",
      { modelId: "newer-model" },
      { expectedProvider: "claude" },
    );
    expect(captureStagedProviderSwitch("server", "agent-a")).toBeNull();
  } else {
    expect(captureStagedProviderSwitch("server", "agent-a")?.snapshot).toEqual(newerSwitch);
  }
}

async function queueWithKeyboard(textarea: HTMLElement): Promise<void> {
  act(() => textarea.focus());
  await act(async () => {
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
  });
}

async function sendWithKeyboard(textarea: HTMLElement): Promise<void> {
  act(() => textarea.focus());
  await act(async () => {
    await userEvent.keyboard("{Enter}");
  });
}

function submitButton(container: HTMLElement): HTMLElement {
  const button = container.querySelector('[data-testid="submit"]');
  if (!(button instanceof HTMLElement)) throw new Error("submit button not found");
  return button;
}

function inspectRecoveryPill(pill: HTMLElement): void {
  const button = pill.matches('button,[role="button"]')
    ? pill
    : pill.querySelector<HTMLElement>('button,[role="button"]');
  if (!button) throw new Error("Recovery attachment inspection button not found");
  button.click();
}

function dictationInsertAndSendButton(container: HTMLElement): HTMLElement {
  const label = i18n.t("message.dictation.insertAndSend");
  const button = Array.from(container.querySelectorAll<HTMLElement>('[role="button"]')).find(
    (candidate) => candidate.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error("dictation insert-and-send button not found");
  return button;
}

function pasteFile(container: HTMLElement, file: File): ClipboardEvent {
  const textarea = container.querySelector<HTMLElement>("[data-prompt-editor]");
  if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  const event = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
  });
  // Firefox ignores ClipboardEventInit.clipboardData; Chromium honors it.
  // Attach the same real DataTransfer explicitly so both browsers exercise
  // the product's actual paste listener and file classification.
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  act(() => textarea.dispatchEvent(event));
  return event;
}

function pasteText(container: HTMLElement, text: string): ClipboardEvent {
  const textarea = container.querySelector<HTMLElement>("[data-prompt-editor]");
  if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  const event = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
  });
  // See pasteFile(): Firefox needs the real DataTransfer attached explicitly.
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  act(() => textarea.dispatchEvent(event));
  return event;
}

function editorSelectionOffset(editor: HTMLElement, edge: "start" | "end"): number | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const selected = selection.getRangeAt(0);
  const node = edge === "start" ? selected.startContainer : selected.endContainer;
  const offset = edge === "start" ? selected.startOffset : selected.endOffset;
  if (!editor.contains(node)) return null;
  const preceding = document.createRange();
  preceding.selectNodeContents(editor);
  preceding.setEnd(node, offset);
  return preceding.toString().length;
}

async function replaceInputText(container: HTMLElement, text: string): Promise<void> {
  const editor = container.querySelector<HTMLElement>("[data-prompt-editor]");
  if (!editor) throw new Error("composer editor not found");
  await act(async () => {
    if (editor.getAttribute("aria-readonly") === "true") {
      await userEvent.click(editor);
      await userEvent.keyboard(text);
    } else {
      await userEvent.fill(editor, text);
    }
  });
}

/** Read the editor's source text, including paragraph breaks and token source text. */
function readEditorText(container: HTMLElement): string | null {
  const editor = container.querySelector<HTMLElement>("[data-prompt-editor]");
  if (!editor) return null;
  const textOf = (node: Node): string => {
    if (node instanceof Element) {
      const token = node.getAttribute("data-token-source");
      if (token !== null) return token;
    }
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    return Array.from(node.childNodes, textOf).join("");
  };
  return Array.from(editor.children, textOf).join("\n");
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  flushDraftPersistStorageOrThrowMock.mockReset();
  flushDraftPersistStorageOrThrowMock.mockResolvedValue(undefined);
  __setDraftPersistFlushForTests(flushDraftPersistStorageOrThrowMock);
  dictationTestState.isRecording = false;
  dictationTestState.transcript = "";
  dictationTestState.onTranscript = null;
  hostRuntimeTestState.client = null;
  hostRuntimeTestState.isConnected = false;
  hostRuntimeTestState.waitForArchive = null;
  hostRuntimeTestState.acceptSnapshot = null;
  useStagedProviderSwitchStore.getState().clearForServer("server");
  useDraftStore.setState({
    drafts: {},
    createModalDraft: null,
    metadataByDraftKey: {},
    textReplacementRequestByDraftKey: {},
    attachmentFocusRequestByDraftKey: {},
  });
  localStorage.removeItem(CANDIDATE_DRAFT_PERSISTENCE_KEY);
  localStorage.removeItem(LEGACY_DRAFT_PERSISTENCE_KEY);
  useSessionStore.getState().clearSession("server");
  useWorkspaceAttachmentsStore.setState({ attachmentsByScope: {} });
});

afterEach(async ({ task }) => {
  if (task.result?.state === "fail") {
    console.error(
      "[Submission fixture failure state]",
      JSON.stringify({
        test: task.name,
        html: document.body.innerHTML,
        drafts: useDraftStore.getState().drafts,
        stagedProvider: captureStagedProviderSwitch("server", "agent-a")?.snapshot ?? null,
      }),
    );
    try {
      await browserPage.screenshot({
        path: `/work/packages/app/.vitest-screenshots/failure-${task.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.png`,
      });
    } catch (error) {
      console.error("[Failure screenshot unavailable]", String(error));
    }
  }
  __setSubmissionRecoveryStoreForTests(null);
  __setAttachmentStoreForTests(null);
  __setDraftPersistReleaseAcceptedDraftForTests(null);
  useStagedProviderSwitchStore.getState().clearForServer("server");
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("Composer submission lifecycle", () => {
  it.each(["blocked", "callback", "disconnected", "send-timeout"] as const)(
    "retains the switched provider and a review-only occurrence after %s",
    async (failure) => {
      const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
      __setSubmissionRecoveryStoreForTests(recoveryStore);
      makeAgentRunning("agent-a");
      makeAgentIdle("agent-a");
      enableAgentMessageQueue();
      const original = createRunningAgent("agent-a");
      const switched = {
        ...original,
        provider: "claude",
        status: "idle",
        turn: { phase: "idle", cancellationRequestId: null },
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      } as unknown as AgentSnapshotPayload;
      const observed = vi.fn((value: unknown) => {
        const agent = value as Agent;
        acceptFixtureAgent(agent);
        if (failure === "callback") throw new Error("settlement callback failed");
      });
      hostRuntimeTestState.acceptSnapshot = observed;
      const gate = createDeferred<{ agent: AgentSnapshotPayload }>();
      const switchAgentProvider = vi.fn(async () => await gate.promise);
      const sendAgentMessage = vi.fn(async () => {
        if (failure === "disconnected") {
          throw new DaemonConnectionError("disconnected", "DAEMON_CONNECTION_LOST", {
            outcome: "not-written",
          });
        }
        if (failure === "send-timeout") {
          throw new DaemonConnectionError("timeout", "DAEMON_REQUEST_TIMEOUT", {
            outcome: "unknown",
          });
        }
      });
      hostRuntimeTestState.client = {
        getLastServerInfoMessage: () => ({ features: { imperativeProviderSwitch: true } }),
        listAgentQueue: async () => ({ items: [] }),
        switchAgentProvider,
        sendAgentMessage,
      };
      hostRuntimeTestState.isConnected = true;
      useStagedProviderSwitchStore.getState().stage("server", "agent-a", {
        provider: "claude",
        model: null,
        modeId: null,
        thinkingOptionId: null,
        providerOptions: {},
      });
      const draftKey = `test:switch-review:${failure}`;
      const text = "retain this switched-provider prompt";
      useDraftStore.getState().saveDraftInput({ draftKey, draft: { text, attachments: [] } });
      const composer = mountComposer();
      const render = (blocked: boolean) =>
        composer.render({
          agentId: "agent-a",
          persistedDraftKey: draftKey,
          source: createTextSource(""),
          onSubmit: vi.fn(),
          runtimeSubmit: true,
          isSubmitBlocked: blocked,
        });
      render(false);
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      act(() => submitButton(composer.container).click());
      await waitForReact(() => switchAgentProvider.mock.calls.length === 1);
      const record = (await recoveryStore.list())[0]!;
      if (failure === "blocked") render(true);
      await act(async () => gate.resolve({ agent: switched }));
      await waitForRecoveryState(recoveryStore, record.id, "needs_review");
      expect(observed).toHaveBeenCalledOnce();
      expect(useSessionStore.getState().sessions.server?.agents.get("agent-a")?.provider).toBe(
        "claude",
      );
      expect(sendAgentMessage).toHaveBeenCalledTimes(
        failure === "disconnected" || failure === "send-timeout" ? 1 : 0,
      );
      expect(await recoveryStore.get(record.id)).toMatchObject({
        clientMessageId: record.clientMessageId,
        originalDraft: { text },
        state: "needs_review",
        errorMessage: expect.stringContaining(
          failure === "send-timeout" ? "outcome is unknown" : "prompt was not sent",
        ),
      });
    },
  );

  it.each(["button", "enter", "queue"] as const)(
    "keeps the draft editable without admitting a submission while rewind is blocked (%s)",
    async (trigger) => {
      const onPut = vi.fn();
      __setSubmissionRecoveryStoreForTests(
        createRecoveryStore({ putGate: Promise.resolve(), onPut }),
      );
      makeAgentRunning("agent-a");
      enableAgentMessageQueue();
      const enqueueAgentMessage = vi.fn(async () => undefined);
      hostRuntimeTestState.client = { enqueueAgentMessage };
      hostRuntimeTestState.isConnected = true;
      const source = createTextSource("draft during rewind");
      const onSubmit = vi.fn(async () => undefined);
      const composer = mountComposer();
      const render = (isSubmitBlocked: boolean) =>
        composer.render({
          agentId: "agent-a",
          source,
          onSubmit,
          isSubmitBlocked,
        });
      render(true);
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      await replaceInputText(composer.container, "editable while rewind is blocked");
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(textarea.getAttribute("aria-readonly")).not.toBe("true");
      if (trigger === "enter") await sendWithKeyboard(textarea);
      else if (trigger === "queue") await queueWithKeyboard(textarea);
      else act(() => submitButton(composer.container).click());
      await settleReact();
      expect(onPut).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(enqueueAgentMessage).not.toHaveBeenCalled();
      expect(source.textSource.getSnapshot()).toBe(
        "editable while rewind is blocked" + (trigger === "enter" ? "\n" : ""),
      );
      render(false);
      await sendWithKeyboard(textarea);
      await waitForReact(() => onSubmit.mock.calls.length === 1);
      expect(onPut).toHaveBeenCalledTimes(1);
      expect(enqueueAgentMessage).not.toHaveBeenCalled();
    },
  );

  it("does not admit a prepared submission if rewind becomes blocked before durable reservation completes", async () => {
    const reservation = createDeferred<void>();
    const onPut = vi.fn();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: reservation.promise, onPut }),
    );
    const source = createTextSource("keep the draft when rewind starts");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    const render = (isSubmitBlocked: boolean) =>
      composer.render({ agentId: "agent-a", source, onSubmit, isSubmitBlocked });
    render(false);
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onPut.mock.calls.length === 1);
    render(true);
    await act(async () => reservation.resolve());
    await settleReact();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(source.textSource.getSnapshot()).toBe("keep the draft when rewind starts");
  });

  it.each(
    (["direct", "queue", "switch"] as const).flatMap((kind) =>
      (
        [
          "blocked",
          "remounted-block",
          "blocked-then-away",
          "blocked-then-unmount",
          "newer-draft",
          "other-target",
        ] as const
      ).map((scenario) => ({
        kind,
        scenario,
        blocksOrigin: scenario !== "newer-draft" && scenario !== "other-target",
      })),
    ),
  )(
    "final transport admission keeps $kind bound to its target after archive waits ($scenario)",
    async ({ kind, scenario, blocksOrigin }) => {
      const gate = createDeferred<void>();
      const entered = vi.fn();
      const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
      __setSubmissionRecoveryStoreForTests(recoveryStore);
      const sendAgentMessage = vi.fn(async () => undefined);
      const switchAgentProvider = vi.fn(async () => ({}));
      const applyAgentConfig = vi.fn(async () => undefined);
      const client = {
        sendAgentMessage,
        switchAgentProvider,
        applyAgentConfig,
        switchAgentProviderAndSendLegacy: switchAgentProvider,
        getLastServerInfoMessage: () => ({ features: { providerSwitching: true } }),
      };
      hostRuntimeTestState.client = client;
      hostRuntimeTestState.isConnected = true;
      hostRuntimeTestState.waitForArchive = async () => {
        entered();
        await gate.promise;
      };
      makeAgentRunning("agent-a");
      enableAgentMessageQueue();
      useSessionStore.getState().updateSessionServerInfo("server", {
        features: {
          agentMessageQueue: true,
          providerSwitching: true,
          canonicalSubmittedPrompts: true,
        },
      } as never);
      if (kind !== "queue") makeAgentIdle("agent-a");
      const originalSwitch = {
        provider: "claude" as const,
        model: "original-model",
        modeId: null,
        thinkingOptionId: null,
        providerOptions: {},
      };
      if (kind === "switch")
        useStagedProviderSwitchStore.getState().stage("server", "agent-a", originalSwitch);
      const draftKey = `test:final-admission:${kind}:${scenario}`;
      useDraftStore
        .getState()
        .saveDraftInput({ draftKey, draft: { text: "frozen request A", attachments: [] } });
      let composer = mountComposer();
      const render = (agentId: string, key: string, blocked: boolean) =>
        composer.render({
          agentId,
          persistedDraftKey: key,
          source: createTextSource(""),
          onSubmit: vi.fn(),
          runtimeSubmit: true,
          isSubmitBlocked: blocked,
        });
      render("agent-a", draftKey, false);
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      if (kind === "queue") {
        const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
        if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
        await queueWithKeyboard(textarea);
      } else act(() => submitButton(composer.container).click());
      await waitForReact(() => entered.mock.calls.length === 1);
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(switchAgentProvider).not.toHaveBeenCalled();
      const reserved = (await recoveryStore.list())[0]!;
      expect(reserved.state).toBe("dispatching");
      const newerSwitch = { ...originalSwitch, model: "newer-model" };
      const isBlockedScenario = blocksOrigin;
      if (scenario === "blocked-then-away" || scenario === "blocked-then-unmount") {
        blockThenLeaveHeldOrigin(composer, draftKey, scenario === "blocked-then-unmount");
      } else if (scenario === "remounted-block") {
        disposeComposer(composer);
        composer = mountComposer();
        render("agent-a", draftKey, true);
      } else if (scenario === "blocked") render("agent-a", draftKey, true);
      else if (scenario === "newer-draft") {
        // A fresh owner can author D while A's transport remains held. Verify
        // the real input edit reached the draft before releasing A's gate.
        const next = mountComposer();
        next.render({
          agentId: "agent-a",
          persistedDraftKey: draftKey,
          source: createTextSource(""),
          onSubmit: vi.fn(),
          runtimeSubmit: true,
        });
        await waitForReact(
          () => next.container.querySelector<HTMLElement>("[data-prompt-editor]") !== null,
        );
        expect(
          next.container
            .querySelector<HTMLElement>("[data-prompt-editor]")
            ?.getAttribute("aria-readonly"),
        ).not.toBe("true");
        await replaceInputText(next.container, "newer draft D");
        act(() => useDraftStore.getState().flushDraftText(draftKey));
        expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("newer draft D");
        act(() => useStagedProviderSwitchStore.getState().stage("server", "agent-a", newerSwitch));
      } else {
        useDraftStore.getState().saveDraftInput({
          draftKey: `${draftKey}:other`,
          draft: { text: "other target D", attachments: [] },
        });
        render("agent-b", `${draftKey}:other`, true);
      }
      await act(async () => gate.resolve());
      await waitForRecoveryState(
        recoveryStore,
        reserved.id,
        isBlockedScenario ? "queued" : "settled",
      );
      if (isBlockedScenario) {
        expect(sendAgentMessage).not.toHaveBeenCalled();
        expect(switchAgentProvider).not.toHaveBeenCalled();
        expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("frozen request A");
        expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(reserved.id);
        expect(await recoveryStore.get(reserved.id)).toMatchObject({
          state: "queued",
          lease: null,
          dispatchLease: null,
          originalDraft: { text: "frozen request A" },
        });
        disposeComposer(composer);
        const fresh = mountComposer();
        fresh.render({
          agentId: "agent-a",
          persistedDraftKey: draftKey,
          source: createTextSource(""),
          onSubmit: vi.fn(),
          runtimeSubmit: true,
          isSubmitBlocked: true,
        });
        await waitForReact(
          () =>
            fresh.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent ===
            "frozen request A",
        );
        expect(sendAgentMessage).not.toHaveBeenCalled();
        expect(switchAgentProvider).not.toHaveBeenCalled();
      } else {
        expectFrozenSubmissionCalls(
          kind,
          reserved.clientMessageId,
          sendAgentMessage,
          switchAgentProvider,
        );
        if (scenario === "newer-draft") {
          expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("newer draft D");
          // Upstream applies a newer setting for the provider that just
          // became live, rather than leaving a redundant switch staged.
          expectNewerProviderChoice(kind, newerSwitch, applyAgentConfig);
        } else
          expect(useDraftStore.getState().getDraftInput(`${draftKey}:other`)?.text).toBe(
            "other target D",
          );
      }
    },
  );

  it.each(
    (["mounted", "remount"] as const).flatMap((lifetime) =>
      [
        { change: "draft-and-provider", nextText: "newer D", attachment: true, provider: true },
        { change: "draft-only", nextText: "newer D", attachment: false, provider: false },
        { change: "attachment-only", nextText: "", attachment: true, provider: false },
        { change: "provider-only", nextText: "", attachment: false, provider: true },
      ].map((change) => ({
        lifetime,
        change: change.change,
        nextText: change.nextText,
        attachment: change.attachment,
        provider: change.provider,
      })),
    ),
  )(
    "retains withdrawn Edit Q beside newer input across $lifetime ($change)",
    async ({ lifetime, change, nextText, attachment, provider }) => {
      let recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
      __setSubmissionRecoveryStoreForTests(recoveryStore);
      makeAgentRunning("agent-a");
      enableAgentMessageQueue();
      const item: PaseoAgentQueueItem = {
        id: "owned-edit-Q",
        seq: 1,
        enqueuedAt: "2026-12-27T00:00:00Z",
        sender: { kind: "user" },
        held: false,
        state: "queued",
        text: "  withdrawn Q\n ",
        attachments: [{ type: "text", mimeType: "text/plain", text: "Q attachment\n" }],
        providerSwitch: { provider: "claude", model: "Q-model" },
      };
      const queue = createDelayedEditClient(item, false);
      hostRuntimeTestState.client = queue.client;
      hostRuntimeTestState.isConnected = true;
      const draftKey = `test:guarded-edit:${lifetime}:${change}`;
      useDraftStore.getState().saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
      const onSubmit = vi.fn(async () => undefined);
      const render = () => {
        const result = mountComposer();
        result.render({
          agentId: "agent-a",
          persistedDraftKey: draftKey,
          source: createTextSource(""),
          onSubmit,
        });
        return result;
      };
      let composer = render();
      const edit = () =>
        Array.from(composer.container.querySelectorAll<HTMLElement>("[aria-label]")).find(
          (element) => element.getAttribute("aria-label") === i18n.t("composer.queue.edit"),
        );
      await waitForReact(() => edit() !== undefined);
      act(() => {
        edit()!.click();
        edit()!.click();
      });
      await waitForReact(() => queue.withdrawAgentQueueItem.mock.calls.length === 1);
      expect(await recoveryStore.list()).toHaveLength(1);
      const newerAttachment: UserComposerAttachment = {
        kind: "agent_attachment",
        attachment: { type: "text", mimeType: "text/plain", text: "D attachment" },
      };
      const newerProvider = {
        provider: "claude" as const,
        model: "D-model",
        modeId: null,
        thinkingOptionId: null,
        providerOptions: { reasoning: "new" },
      };
      if (nextText) {
        await replaceInputText(composer.container, nextText);
        act(() => useDraftStore.getState().flushDraftText(draftKey));
      }
      if (attachment) {
        act(() =>
          useDraftStore.getState().updateDraftInput({
            draftKey,
            update: (draft) => ({ ...draft, attachments: [newerAttachment] }),
          }),
        );
      }
      if (provider)
        act(() =>
          useStagedProviderSwitchStore.getState().stage("server", "agent-a", newerProvider),
        );
      if (lifetime === "remount") {
        disposeComposer(composer);
        composer = render();
      }
      await act(async () => queue.acknowledge());
      const savedQ = (await recoveryStore.list())[0]!;
      await waitForRecoveryState(recoveryStore, savedQ.id, "queued");
      expect(useDraftStore.getState().getDraftInput(draftKey)).toMatchObject({
        text: nextText,
        attachments: attachment ? [newerAttachment] : [],
      });
      expect(captureStagedProviderSwitch("server", "agent-a")?.snapshot ?? null).toEqual(
        provider ? newerProvider : null,
      );
      const records = JSON.parse(
        JSON.stringify(await recoveryStore.list()),
      ) as SubmissionRecoveryRecord[];
      const draftBytes = JSON.stringify(useDraftStore.getState().drafts);
      disposeComposer(composer);
      recoveryStore = createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: () => {},
        initialRecords: records,
      });
      __setSubmissionRecoveryStoreForTests(recoveryStore);
      act(() => useDraftStore.setState({ drafts: JSON.parse(draftBytes) }));
      const fresh = render();
      await waitForReact(
        () => fresh.container.textContent?.includes("Queued submission retained") === true,
      );
      expect(await recoveryStore.get(savedQ.id)).toMatchObject({
        state: "queued",
        originalDraft: {
          text: item.text,
          attachments: [{ kind: "agent_attachment", attachment: item.attachments![0] }],
        },
        submission: { providerSwitch: { provider: "claude", model: "Q-model" } },
      });
      expect(fresh.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent).toBe(
        nextText,
      );
      expect(onSubmit).not.toHaveBeenCalled();
      expect(queue.withdrawAgentQueueItem).toHaveBeenCalledTimes(1);
    },
  );

  it("retains one confirmed Edit after parallel owner withdrawals without sending", async () => {
    const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const item: PaseoAgentQueueItem = {
      id: "parallel-edit",
      seq: 1,
      enqueuedAt: "2026-12-27T00:00:00Z",
      sender: { kind: "user" },
      held: false,
      state: "queued",
      text: "parallel Q",
      attachments: [{ type: "text", mimeType: "text/plain", text: "Q bytes" }],
    };
    const queue = createDelayedEditClient(item, false);
    hostRuntimeTestState.client = queue.client;
    hostRuntimeTestState.isConnected = true;
    const draftKey = "test:parallel-edit";
    useDraftStore.getState().saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const first = mountComposer();
    const second = mountComposer();
    first.render({
      agentId: "agent-a",
      persistedDraftKey: draftKey,
      source: createTextSource(""),
      onSubmit,
    });
    second.render({
      agentId: "agent-a",
      persistedDraftKey: draftKey,
      source: createTextSource(""),
      onSubmit,
    });
    const editFor = (entry: MountedComposer) =>
      Array.from(entry.container.querySelectorAll<HTMLElement>("[aria-label]")).find(
        (element) => element.getAttribute("aria-label") === i18n.t("composer.queue.edit"),
      );
    await waitForReact(() => editFor(first) !== undefined && editFor(second) !== undefined);
    act(() => {
      editFor(first)!.click();
      editFor(second)!.click();
    });
    await waitForReact(() => queue.withdrawAgentQueueItem.mock.calls.length === 2);
    await act(async () => queue.acknowledge());
    await waitForReact(
      () =>
        first.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent ===
        "parallel Q",
    );
    await settleReact();
    const records = await recoveryStore.list();
    const active = records.filter((record) => record.state !== "retired");
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      state: "queued",
      originalDraft: {
        text: "parallel Q",
        attachments: [{ kind: "agent_attachment", attachment: item.attachments![0] }],
      },
    });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(active[0]!.id);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(
    (["remount", "reload"] as const).flatMap((lifetime) =>
      ([false, true] as const).map((dispatchWins) => ({ lifetime, dispatchWins })),
    ),
  )(
    "restores a delayed Edit only after confirmation across $lifetime (dispatch wins: $dispatchWins)",
    async ({ lifetime, dispatchWins }) => {
      __setSubmissionRecoveryStoreForTests(
        createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
      );
      makeAgentRunning("agent-a");
      enableAgentMessageQueue();
      const text = "  Withdrawn prompt 🧪\nwith exact trailing whitespace\t ";
      const attachment = {
        type: "text" as const,
        mimeType: "text/plain" as const,
        title: "Queued text",
        text: "\uFEFF original attachment\n",
      };
      const providerSwitch = {
        provider: "claude",
        model: "claude-sonnet-4-5",
        providerOptions: {},
      };
      const item: PaseoAgentQueueItem = {
        id: "delayed-edit",
        seq: 1,
        enqueuedAt: "2026-12-01T00:00:00.000Z",
        sender: { kind: "user" },
        held: false,
        state: "queued",
        text,
        attachments: [attachment],
        providerSwitch,
      };
      const queue = createDelayedEditClient(item, dispatchWins);
      hostRuntimeTestState.client = queue.client;
      hostRuntimeTestState.isConnected = true;
      const draftKey = `test:delayed-edit:${lifetime}:${dispatchWins}`;
      useDraftStore.getState().saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
      const onSubmit = vi.fn(async () => undefined);
      const render = () => {
        const composer = mountComposer();
        composer.render({
          agentId: "agent-a",
          source: createTextSource(""),
          persistedDraftKey: draftKey,
          onSubmit,
        });
        return composer;
      };
      const first = render();
      const edit = () =>
        Array.from(first.container.querySelectorAll<HTMLElement>("[aria-label]")).find(
          (element) => element.getAttribute("aria-label") === i18n.t("composer.queue.edit"),
        );
      await waitForReact(() => edit() !== undefined);
      act(() => edit()!.click());
      await waitForReact(() => queue.withdrawAgentQueueItem.mock.calls.length === 1);
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("");
      expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([]);
      expect(captureStagedProviderSwitch("server", "agent-a")).toBeNull();

      const savedDrafts = JSON.stringify(useDraftStore.getState().drafts);
      disposeComposer(first);
      if (lifetime === "reload") {
        // As in the accepted-release fixture below, rehydrate the persisted draft
        // records into a fresh mounted owner while the old transport reply waits.
        act(() => useDraftStore.setState({ drafts: JSON.parse(savedDrafts) }));
      }
      const next = render();
      await waitForReact(
        () => next.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent === "",
      );
      expect(onSubmit).not.toHaveBeenCalled();
      await act(async () => queue.acknowledge());
      if (dispatchWins) {
        await settleReact();
        expect(next.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent).toBe(
          "",
        );
        expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([]);
        expect(captureStagedProviderSwitch("server", "agent-a")).toBeNull();
        expect(next.container.textContent).toContain(text.trim());
      } else {
        await waitForReact(() => readEditorText(next.container) === text);
        expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([
          { kind: "agent_attachment", attachment },
        ]);
        expect(captureStagedProviderSwitch("server", "agent-a")?.snapshot).toMatchObject(
          providerSwitch,
        );
        const restored = JSON.stringify(useDraftStore.getState().drafts);
        disposeComposer(next);
        act(() => useDraftStore.setState({ drafts: JSON.parse(restored) }));
        const reopened = render();
        await waitForReact(() => readEditorText(reopened.container) === text);
        expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([
          { kind: "agent_attachment", attachment },
        ]);
        expect(captureStagedProviderSwitch("server", "agent-a")?.snapshot).toMatchObject(
          providerSwitch,
        );
      }
      expect(queue.withdrawAgentQueueItem).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it("keeps a Ctrl+Enter queue draft until its durable reservation is accepted", async () => {
    const reservation = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: reservation.promise,
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const stagedProviderSwitch = {
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: { reasoning: "high" },
    };
    useStagedProviderSwitchStore.getState().stage("server", "agent-a", stagedProviderSwitch);
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    const source = createTextSource("queue after durable reservation");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();

    try {
      composer.render({ agentId: "agent-a", source, onSubmit });
      await settleReact();
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");

      // This is the keyboard route used by Ctrl/Cmd+Enter while a turn runs.
      // The durable put is intentionally held so a premature input clear would
      // invalidate the snapshot before the host queue handoff.
      await queueWithKeyboard(textarea);
      await waitForReact(() => records.length === 1);
      expect(records[0]?.submission.providerSwitch).toEqual(stagedProviderSwitch);
      expect(source.textSource.getSnapshot()).toBe("queue after durable reservation");
      expect(textarea.textContent).toBe("queue after durable reservation");
      expect(sendAgentMessage).not.toHaveBeenCalled();

      await act(async () => reservation.resolve());
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      expect(sendAgentMessage).toHaveBeenCalledWith("agent-a", "queue after durable reservation", {
        messageId: records[0]?.clientMessageId,
        activeTurnBehavior: "queue",
        attachments: [],
        providerSwitch: stagedProviderSwitch,
      });
      expect(source.textSource.getSnapshot()).toBe("");
      expect(textarea.textContent).toBe("");
      await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({
        state: "settled",
        acceptedAt: expect.any(Number),
      });
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      useStagedProviderSwitchStore.getState().clear("server", "agent-a");
      useSessionStore.getState().clearSession("server");
    }
  });

  it("keeps the queued checkpoint and provider dispatch bound to the original staged choice", async () => {
    const reservation = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: reservation.promise,
        onPut: (record) => records.push(record),
      }),
    );
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const original = {
      provider: "claude" as const,
      model: "claude-sonnet-4-5",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: { reasoning: "high" },
    };
    const newer = { ...original, model: "claude-opus-4-5" };
    useStagedProviderSwitchStore.getState().stage("server", "agent-a", original);
    const switchAgentProvider = vi.fn(async () => ({}));
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage, switchAgentProvider };
    hostRuntimeTestState.isConnected = true;
    const source = createTextSource("captured provider choice");
    const composer = mountComposer();
    try {
      composer.render({ agentId: "agent-a", source, onSubmit: vi.fn() });
      await settleReact();
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      await queueWithKeyboard(textarea);
      await waitForReact(() => records.length === 1);
      expect(records[0]?.submission.providerSwitch).toEqual(original);
      act(() => {
        useStagedProviderSwitchStore.getState().stage("server", "agent-a", newer);
      });
      await act(async () => reservation.resolve());
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      expect(sendAgentMessage).toHaveBeenCalledWith(
        "agent-a",
        "captured provider choice",
        expect.objectContaining({
          providerSwitch: original,
          activeTurnBehavior: "queue",
          messageId: records[0]?.clientMessageId,
        }),
      );
      expect(switchAgentProvider).not.toHaveBeenCalled();
      expect(captureStagedProviderSwitch("server", "agent-a")?.snapshot).toEqual(newer);
    } finally {
      useStagedProviderSwitchStore.getState().clear("server", "agent-a");
      useSessionStore.getState().clearSession("server");
    }
  });

  it("keeps an Insert-and-send dictation transcript until its queued checkpoint is durable", async () => {
    const reservation = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: reservation.promise,
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:dictation-queue-durable";
    const initialText = "typed context";
    const transcript = "spoken queue follow-up";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: initialText, attachments: [] } });
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    dictationTestState.isRecording = true;
    dictationTestState.transcript = transcript;
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();

    try {
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
        sendBehavior: "queue",
      });
      await settleReact();

      await act(async () => {
        dictationInsertAndSendButton(composer.container).click();
      });
      await waitForReact(() => records.length === 1);

      const queuedText = `${initialText} ${transcript}`;
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(queuedText);
      expect(textarea.textContent).toBe(queuedText);
      expect(sendAgentMessage).not.toHaveBeenCalled();

      await act(async () => reservation.resolve());
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);

      expect(sendAgentMessage).toHaveBeenCalledWith("agent-a", queuedText, {
        messageId: records[0]?.clientMessageId,
        activeTurnBehavior: "queue",
        attachments: [],
      });
      expect(useDraftStore.getState().drafts[draftKey]).toEqual(
        expect.objectContaining({ lifecycle: "sent", input: { text: "", attachments: [] } }),
      );
      expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
      expect(textarea.textContent).toBe("");
      await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({
        state: "settled",
        acceptedAt: expect.any(Number),
      });
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      useSessionStore.getState().clearSession("server");
    }
  });

  it("keeps an Insert-and-send dictation transcript visible when its queued reservation fails", async () => {
    const reservation = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: reservation.promise,
        onPut: (record) => records.push(record),
      }),
    );
    const draftKey = "test:dictation-queue-reservation-failure";
    const initialText = "typed context";
    const transcript = "spoken queue follow-up";
    const queuedText = `${initialText} ${transcript}`;
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: initialText, attachments: [] } });
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    dictationTestState.isRecording = true;
    dictationTestState.transcript = transcript;
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();

    try {
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
        sendBehavior: "queue",
      });
      await settleReact();

      await act(async () => {
        dictationInsertAndSendButton(composer.container).click();
      });
      await waitForReact(() => records.length === 1);

      const heldTextarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(heldTextarea instanceof HTMLElement)) {
        throw new Error("composer editor not found");
      }
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(queuedText);
      expect(heldTextarea.textContent).toBe(queuedText);
      expect(sendAgentMessage).not.toHaveBeenCalled();

      await act(async () =>
        reservation.reject(new Error("dictation queue reservation unavailable")),
      );
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.textContent?.includes("dictation queue reservation unavailable") ?? false,
      );

      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(queuedText);
      expect(textarea.textContent).toBe(queuedText);
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      useSessionStore.getState().clearSession("server");
    }
  });

  it("keeps accepted queue provenance when local draft clearing fails", async () => {
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    flushDraftPersistStorageOrThrowMock.mockRejectedValue(
      new Error("draft clear storage unavailable"),
    );
    const source = createTextSource("accepted despite a clear failure");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();

    try {
      composer.render({ agentId: "agent-a", source, onSubmit });
      await settleReact();
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      await queueWithKeyboard(textarea);

      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      await waitForReact(() => source.textSource.getSnapshot() === "");
      await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({
        state: "settled",
        acceptedAt: expect.any(Number),
      });
      expect(flushDraftPersistStorageOrThrowMock).toHaveBeenCalled();
      expect(sendAgentMessage).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      useSessionStore.getState().clearSession("server");
    }
  });

  it("restores an editable draft and retires the attempt after a typed pre-write failure", async () => {
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const sendAgentMessage = vi.fn(async (): Promise<void> => {
      throw new DaemonConnectionError("offline before write", "DAEMON_CONNECTION_LOST", {
        outcome: "not-written",
      });
    });
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    const draftKey = "test:pre-write-retirement";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "retry this pre-write message", attachments: [] },
    });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent ===
        "retry this pre-write message",
    );
    const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
    act(() => textarea.focus());
    await queueWithKeyboard(textarea);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 1);

    await waitForReact(
      () =>
        useDraftStore.getState().getDraftInput(draftKey)?.text === "retry this pre-write message",
    );
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({
      state: "retired",
      retirementReason: "pre-write",
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);

    sendAgentMessage.mockResolvedValueOnce(undefined);
    await queueWithKeyboard(textarea);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 2);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("blocks a second window's same occurrence before it can reach the host queue", async () => {
    const draftKey = "test:cross-window-queue-occurrence";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "one occurrence only", attachments: [] } });
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!snapshot?.draftOccurrenceKey) throw new Error("draft occurrence missing");
    const lease = {
      ownerId: "other-window",
      fence: "other-window-fence",
      expiresAt: Date.now() + 60_000,
    };
    const base = createSubmissionRecoveryRecord({
      id: "cross-window-queue-record",
      clientMessageId: "cross-window-queue-record",
      draftOccurrenceKey: snapshot.draftOccurrenceKey,
      now: 100,
      submission: {
        kind: "agent_message",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "workspace",
        draftId: null,
        cwd: "/repo",
        text: "one occurrence only",
        attachments: [],
      },
      originalDraft: {
        ownerKey: "cross-window",
        text: "one occurrence only",
        attachments: [],
        selection: { start: 0, end: 0 },
      },
    });
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: () => {},
        initialRecords: [
          { ...base, state: "dispatching", lease, dispatchLease: lease, revision: 2 },
        ],
      }),
    );
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    const composer = mountComposer();

    try {
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit: async () => undefined,
      });
      await waitForReact(
        () => useDraftStore.getState().getDraftInput(draftKey)?.text === "one occurrence only",
      );
      act(() => submitButton(composer.container).click());

      await waitForReact(
        () =>
          composer.container
            .querySelector('[role="alert"]')
            ?.textContent?.includes("recovery checkpoint") ?? false,
      );
      expect(sendAgentMessage).not.toHaveBeenCalled();
      await expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a"),
      ).toBeUndefined();
    } finally {
      useSessionStore.getState().clearSession("server");
      useDraftStore.getState().clearDraftInput({ draftKey });
    }
  });

  it.each([
    { turn: "open" as const, label: "an active turn and captured force-send" },
    { turn: "idle" as const, label: "a host running with idle turn presentation" },
  ])("queues a staged switch with $label", async ({ turn }) => {
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession("server", null as never);
    const runningAgent = createRunningAgent("agent-a");
    sessionStore.setAgents(
      "server",
      new Map([
        [
          "agent-a",
          {
            ...runningAgent,
            turn:
              turn === "open"
                ? runningAgent.turn
                : { phase: "idle" as const, cancellationRequestId: null },
          },
        ],
      ]),
    );
    enableAgentMessageQueue();
    const stagedProviderSwitch = {
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: {},
    };
    useStagedProviderSwitchStore.getState().stage("server", "agent-a", stagedProviderSwitch);
    const sendAgentMessage = vi.fn(async () => undefined);
    const switchAgentProvider = vi.fn(async () => ({}));
    hostRuntimeTestState.client = { sendAgentMessage, switchAgentProvider };
    hostRuntimeTestState.isConnected = true;
    const source = createTextSource("queue the staged switch");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();

    try {
      composer.render({ agentId: "agent-a", source, onSubmit });
      await settleReact();
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      act(() => {
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      expect(sendAgentMessage).toHaveBeenCalledWith("agent-a", "queue the staged switch", {
        providerSwitch: stagedProviderSwitch,
        messageId: records[0]?.clientMessageId,
        activeTurnBehavior: "queue",
        attachments: [],
      });
      expect(switchAgentProvider).not.toHaveBeenCalled();
      await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({
        state: "settled",
        submission: { providerSwitch: stagedProviderSwitch },
      });
      await waitForReact(() => source.textSource.getSnapshot() === "");
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      useStagedProviderSwitchStore.getState().clear("server", "agent-a");
      useSessionStore.getState().clearSession("server");
    }
  });

  it("keeps overlapping host-queue outcomes independent across composer instances", async () => {
    const firstReply = createDeferred<void>();
    const secondReply = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi
      .fn()
      .mockImplementationOnce(() => firstReply.promise)
      .mockImplementationOnce(() => secondReply.promise);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    const firstSource = createTextSource("first queued occurrence");
    const secondSource = createTextSource("second queued occurrence");
    const first = mountComposer();
    const second = mountComposer();
    const submit = async (container: HTMLElement) => {
      const textarea = container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor missing");
      await queueWithKeyboard(textarea);
    };
    first.render({ agentId: "agent-a", source: firstSource, onSubmit: async () => undefined });
    second.render({ agentId: "agent-a", source: secondSource, onSubmit: async () => undefined });
    await settleReact();
    await submit(first.container);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
    await submit(second.container);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 2);
    expect(records).toHaveLength(2);
    expect(records[0]!.clientMessageId).not.toBe(records[1]!.clientMessageId);
    expect(sendAgentMessage.mock.calls.map((call) => call[1])).toEqual([
      "first queued occurrence",
      "second queued occurrence",
    ]);

    // A later queue admission may finish before an earlier connection failure.
    await act(async () => secondReply.resolve());
    await settleReact();
    await expect(recoveryStore.get(records[1]!.id)).resolves.toMatchObject({ state: "settled" });
    await act(async () =>
      firstReply.reject(
        new DaemonConnectionError("lost after enqueue", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    );
    await settleReact();
    await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({
      state: "needs_review",
      submission: { text: "first queued occurrence" },
    });
    await expect(recoveryStore.get(records[1]!.id)).resolves.toMatchObject({
      state: "settled",
      submission: { text: "second queued occurrence" },
    });
    expect(firstSource.textSource.getSnapshot()).toBe("");
    expect(secondSource.textSource.getSnapshot()).toBe("");
    expect(sendAgentMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps the full upload error readable beside the retry action", async () => {
    const fileName = "large-evidence-attachment-for-the-upload-error.txt";
    const message = i18n.t("composer.errors.fileTooLarge", { size: "50MB", fileName });
    const uploadFile = vi.fn(async () => ({ error: message }));
    hostRuntimeTestState.client = {
      isConnected: true,
      uploadFile,
      subscribeRawMessages: () => () => undefined,
      subscribeConnectionStatus: () => () => undefined,
      on: () => () => undefined,
    };
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      onSubmit: vi.fn(async () => undefined),
    });
    await settleReact();
    pasteFile(composer.container, new File(["fixture"], fileName, { type: "text/plain" }));
    await waitForReact(() => uploadFile.mock.calls.length === 1);
    await settleReact();
    const error = composer.container.querySelector(
      '[data-testid="composer-file-attachment-error"]',
    );
    if (!(error instanceof HTMLElement)) throw new Error("Full upload error not found");
    expect(error.textContent).toBe(message);
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.scrollHeight).toBeLessThanOrEqual(error.clientHeight + 1);
    expect(error.scrollWidth).toBeLessThanOrEqual(error.clientWidth + 1);
    expect(error.getBoundingClientRect().height).toBeGreaterThan(24);
    expect(
      composer.container
        .querySelector('[data-testid="composer-failed-file-attachment"] button')
        ?.getAttribute("aria-label"),
    ).toBe(`Retry ${fileName}: ${message}`);
  });

  it("keeps a newly added attachment while an accepted send is awaiting acknowledgement", async () => {
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const { store } = createAttachmentStoreForPaste();
    __setAttachmentStoreForTests(store);
    const pasted = await persistPastedTextAttachment({
      text: "same payload",
      codePointCount: 12,
      logicalLineCount: 1,
    });
    const draftKey = "test:retain-newer-attachment";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "first message", attachments: [pasted] } });
    const gate = createDeferred<void>();
    const onSubmit = vi.fn(() => gate.promise);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);
    expect(useDraftStore.getState().drafts[draftKey]?.input.attachments).toEqual([]);
    // A distinct occurrence of even the same bytes belongs to the next draft.
    const newerAttachment = { ...pasted };
    act(() =>
      useDraftStore
        .getState()
        .saveDraftInput({ draftKey, draft: { text: "", attachments: [newerAttachment] } }),
    );
    await settleReact();
    await act(async () => gate.resolve());
    await settleReact();
    expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toEqual([
      newerAttachment,
    ]);
  });

  it("clears sent images and pasted text through the real draft hook before the next send", async () => {
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const { store } = createAttachmentStoreForPaste();
    __setAttachmentStoreForTests(store);
    const image: UserComposerAttachment = {
      kind: "image",
      metadata: await store.save({
        mimeType: "image/png",
        source: { kind: "bytes", bytes: new Uint8Array([1, 2, 3]) },
      }),
    };
    const pasted = await persistPastedTextAttachment({
      text: "pasted context",
      codePointCount: 14,
      logicalLineCount: 1,
    });
    const draftKey = "test:clear-sent-attachments";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "first message", attachments: [image, pasted] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);
    await settleReact();
    expect(onSubmit).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ text: "first message", attachments: [image, pasted] }),
    );
    expect(useDraftStore.getState().drafts[draftKey]?.lifecycle).toBe("sent");
    expect(useDraftStore.getState().drafts[draftKey]?.input.attachments).toEqual([]);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-pasted-text-attachment-pill"]'),
    ).toHaveLength(0);

    await replaceInputText(composer.container, "second message");
    await settleReact();
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 2);
    expect(onSubmit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ text: "second message", attachments: [] }),
    );
  });

  it("accepts only one same-tick caller submit while durable preparation is pending", async () => {
    const gate = createDeferred<void>();
    const onPut = vi.fn();
    __setSubmissionRecoveryStoreForTests(createRecoveryStore({ putGate: gate.promise, onPut }));
    const source = createTextSource("send once");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({ agentId: "agent-a", source, onSubmit });
    await settleReact();

    const button = submitButton(composer.container);
    act(() => {
      button.click();
      button.click();
    });
    await settleReact();
    expect(onPut).toHaveBeenCalledTimes(1);

    gate.resolve();
    await settleReact();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ text: "send once" }));
  });

  it("presents a direct plain submission immediately but keeps its source until durable reservation", async () => {
    const reservation = createDeferred<void>();
    const onPut = vi.fn();
    const sendAgentMessage = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const source = createTextSource("show before durable reservation");
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: reservation.promise, onPut }),
    );

    try {
      composer.render({
        agentId: "agent-a",
        source,
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
        withStream: true,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => onPut.mock.calls.length === 1);
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions.length === 1 && submissions[0]?.presentation?.phase === "preparing";
      });

      expect(
        selectAgentTurnPresentation(useSessionStore.getState().sessions.server, "agent-a").isActive,
      ).toBe(false);

      const visibleRow =
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [];
      expect(visibleRow).toMatchObject([
        { kind: "user_message", text: "show before durable reservation" },
      ]);
      expect(source.textSource.getSnapshot()).toBe("show before durable reservation");
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(textarea.textContent).toBe("");
      expect(textarea.getAttribute("aria-readonly")).toBe("true");
      expect(submitButton(composer.container).querySelector('[role="progressbar"]')).not.toBeNull();
      await waitForStreamPaint();
      expect(composer.container.querySelector('[aria-label="Stop agent"]')).toBeNull();
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(composer.container.querySelector('[data-testid="user-message"]')).toBeNull();

      await act(async () => reservation.reject(new Error("reservation unavailable")));
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions.length === 0;
      });

      expect(source.textSource.getSnapshot()).toBe("show before durable reservation");
      expect(textarea.textContent).toBe("show before durable reservation");
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [],
      ).toEqual([]);
      expect(sendAgentMessage).not.toHaveBeenCalled();

      // No canonical A was admitted during this failed preflight. Replacing
      // the transiently unavailable recovery backend must permit the same
      // retained source to make a normal new attempt rather than treating the
      // old aborted preparation as a permanent collision.
      const retryPut = vi.fn();
      __setSubmissionRecoveryStoreForTests(
        createRecoveryStore({ putGate: Promise.resolve(), onPut: retryPut }),
      );
      act(() => submitButton(composer.container).click());
      await waitForReact(() => retryPut.mock.calls.length === 1);
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      expect(source.textSource.getSnapshot()).toBe("");
    } finally {
      expectedError.mockRestore();
      useSessionStore.getState().clearSession("server");
    }
  });

  it("reveals a durably promoted row and working state after a retained preflight", async () => {
    const reservation = createDeferred<void>();
    const sent = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const onClaim = vi.fn();
    const sendAgentMessage = vi.fn(async () => await sent.promise);
    const client = { sendAgentMessage };
    const source = createTextSource("promote after retained preflight");
    const composer = mountComposer();
    const store = useSessionStore.getState();
    store.clearSession("server");
    store.initializeSession("server", client as never);
    store.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    const recoveryStore = createRecoveryStore({
      putGate: reservation.promise,
      onPut: (record) => records.push(record),
      onClaim,
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const render = (streamActive: boolean, holdStreamTuple = false) =>
      composer.render({
        agentId: "agent-a",
        source,
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
        withStream: true,
        streamActive,
        holdStreamTuple,
      });

    try {
      render(true);
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      act(() => submitButton(composer.container).click());
      await waitForReact(() => records.length === 1);
      await waitForReact(
        () =>
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a")?.[0]
            ?.presentation?.phase === "preparing",
      );
      const row = useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a")?.[0];
      expect(row).toMatchObject({ kind: "user_message", text: "promote after retained preflight" });
      expect(records[0].clientMessageId).toBe(
        row?.kind === "user_message" ? row.clientMessageId : null,
      );
      expect(source.textSource.getSnapshot()).toBe("promote after retained preflight");
      expect(submitButton(composer.container).querySelector('[role="progressbar"]')).not.toBeNull();
      await waitForStreamPaint();
      expect(composer.container.querySelector('[aria-label="Stop agent"]')).toBeNull();
      expect(onClaim).not.toHaveBeenCalled();
      expect(await recoveryStore.get(records[0].id)).toBeNull();
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(composer.container.querySelector('[data-testid="user-message"]')).toBeNull();

      // Hold the last coherent preparing tuple, then promote while hidden.
      render(false, true);
      await act(async () => reservation.resolve());
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      expect(onClaim).toHaveBeenCalledTimes(1);
      expect(await recoveryStore.get(records[0].id)).toMatchObject({
        state: "dispatching",
        clientMessageId: records[0].clientMessageId,
      });
      expect(useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a")?.[0]).toBe(
        row,
      );
      expect(composer.container.querySelector('[data-testid="user-message"]')).toBeNull();
      render(true, true);
      await settleReact();
      expect(composer.container.querySelector('[data-testid="user-message"]')).toBeNull();
      // Deliver fresh promoted props while inactive: the view must retain the
      // previous hidden snapshot until the panel is actually revealed.
      render(false);
      await settleReact();
      expect(composer.container.querySelector('[data-testid="user-message"]')).toBeNull();
      render(true);
      await waitForReact(
        () => composer.container.querySelectorAll('[data-testid="user-message"]').length === 1,
      );
      expect(
        composer.container.querySelector('[data-testid="user-message"]')?.textContent,
      ).toContain("promote after retained preflight");
      expect(
        composer.container.querySelector('[data-testid="turn-working-indicator"]'),
      ).not.toBeNull();
      expect(composer.container.querySelector('[aria-label="Stop agent"]')).not.toBeNull();
      expect(sendAgentMessage).toHaveBeenCalledTimes(1);
      await act(async () => sent.resolve());
    } finally {
      useSessionStore.getState().clearSession("server");
    }
  });

  it("clears the native editor after durable bind when a controlled owner publishes its target next turn", async () => {
    const source = createTextSource("controlled source publishes later");
    let pendingText: string | undefined;
    const delayedSource: MutableTextSource & { publish: () => void } = {
      textSource: source.textSource,
      set: (text) => {
        pendingText = text;
      },
      publish: () => {
        if (pendingText === undefined) throw new Error("Expected a controlled publication");
        source.set(pendingText);
        pendingText = undefined;
      },
    };
    const submitted = createDeferred<void>();
    const onSubmit = vi.fn(async () => await submitted.promise);
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const composer = mountComposer();

    try {
      composer.render({ agentId: "agent-a", source: delayedSource, onSubmit });
      await settleReact();
      act(() => submitButton(composer.container).click());
      await waitForReact(() => onSubmit.mock.calls.length === 1);

      // The raw owner callback has not published yet, but the exact durable
      // CAS has. The native surface must clear without going through the
      // public source-lock callback.
      expect(source.textSource.getSnapshot()).toBe("controlled source publishes later");
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(textarea.textContent).toBe("");

      act(() => delayedSource.publish());
      await act(async () => submitted.resolve());
      await waitForReact(() => pendingText === "");
      act(() => delayedSource.publish());
    } finally {
      // Keep a failed assertion from leaking an intentionally deferred owner
      // publication into the next mounted test composer.
      if (pendingText !== undefined) act(() => delayedSource.publish());
    }
  });

  it("clears a synchronously publishing controlled owner after durable bind", async () => {
    const source = createTextSource("controlled source publishes immediately");
    const submitted = createDeferred<void>();
    const onSubmit = vi.fn(async () => await submitted.promise);
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const composer = mountComposer();

    composer.render({ agentId: "agent-a", source, onSubmit });
    await settleReact();
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);

    expect(source.textSource.getSnapshot()).toBe("");
    const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
    expect(textarea.textContent).toBe("");

    await act(async () => submitted.resolve());
  });

  it("refuses an old attempt's native clear and reconciles distinct controlled text", async () => {
    const source = createTextSource("B outgoing source");
    const publish = source.set;
    let nativeTextWhenOwnerPublishedC: string | undefined;
    let nativeInput: HTMLElement | null = null;
    source.set = (text) => {
      if (text === "") nativeTextWhenOwnerPublishedC = nativeInput?.textContent ?? undefined;
      publish(text === "" ? "C newer controlled source" : text);
    };
    const submitted = createDeferred<void>();
    const onSubmit = vi.fn(async () => await submitted.promise);
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const composer = mountComposer();

    composer.render({ agentId: "agent-a", source, onSubmit });
    await settleReact();
    const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
    nativeInput = textarea;
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ text: "B outgoing source" }));
    expect(source.textSource.getSnapshot()).toBe("C newer controlled source");
    // The old B executor may not clear C. A subsequent controlled-source
    // render must instead reconcile the DOM-owned input to C; otherwise the
    // logical next draft and native surface would remain split indefinitely.
    await waitForReact(() => textarea.textContent === "C newer controlled source");
    expect(nativeTextWhenOwnerPublishedC).toBe("B outgoing source");

    await act(async () => submitted.resolve());
  });

  it("keeps captured steer behavior while only the canonical echo assigns the visual row's runtime turn", async () => {
    const reservation = createDeferred<void>();
    const onPut = vi.fn();
    const sendAgentMessage = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const source = createTextSource("steer against the original turn");
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    sessionStore.setAgents("server", new Map([["agent-a", createRunningAgent("agent-a")]]));
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: reservation.promise, onPut }),
    );

    try {
      composer.render({
        agentId: "agent-a",
        source,
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
        sendBehavior: "steer",
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => onPut.mock.calls.length === 1);
      const rows = () =>
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [];
      expect(rows()).toMatchObject([{ text: "steer against the original turn" }]);
      expect(rows()[0]?.turnId).toBeUndefined();

      // A host runtime turn can change during durable binding. Keep the wire
      // behavior captured without assigning that runtime turn to the visual row.
      act(() => setOpenAgentTurn("agent-a", "later-turn"));

      await act(async () => reservation.resolve());
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      expect(sendAgentMessage).toHaveBeenCalledWith(
        "agent-a",
        "steer against the original turn",
        expect.objectContaining({ activeTurnBehavior: "steer" }),
      );
      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.turnId).toBeUndefined();
      const row = rows()[0];
      if (row?.kind !== "user_message" || !row.clientMessageId)
        throw new Error("Expected the submitted occurrence's user row");
      const canonical = applyStreamEvent({
        tail: rows(),
        head: useSessionStore.getState().sessions.server?.agentStreamHead.get("agent-a") ?? [],
        event: {
          type: "timeline",
          provider: "codex",
          turnId: "canonical-turn",
          item: {
            type: "user_message",
            text: row.text,
            clientMessageId: row.clientMessageId,
            messageId: "canonical-message",
          },
        },
        timestamp: new Date(),
      });
      act(() => sessionStore.setAgentStreamState("server", "agent-a", canonical));
      expect(rows()).toMatchObject([
        { clientMessageId: row.clientMessageId, turnId: "canonical-turn" },
      ]);
      expect(rows()).toHaveLength(1);
    } finally {
      expectedError.mockRestore();
      sessionStore.clearSession("server");
    }
  });

  it("blocks an unchanged persisted retry after an aborted preparation admits its canonical occurrence", async () => {
    const reservation = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const sendAgentMessage = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const draftKey = "test:canonical-after-abort";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "B must not resend after canonical A", attachments: [] },
    });
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: reservation.promise,
        onPut: (record) => records.push(record),
      }),
    );

    try {
      composer.render({
        agentId: "agent-a",
        persistedDraftKey: draftKey,
        source: createTextSource(""),
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => records.length === 1);
      const record = records[0];
      if (!record) throw new Error("Expected the aborted preparation record");
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions[0]?.presentation?.phase === "preparing";
      });
      act(() =>
        sessionStore.setAgentStreamState("server", "agent-a", {
          deferredCanonicalItems: [
            {
              key: "canonical-a-after-abort",
              protectedClientMessageId: record.clientMessageId,
              item: {
                kind: "user_message",
                id: "canonical-a-after-abort",
                messageId: "canonical-a-after-abort",
                clientMessageId: record.clientMessageId,
                text: "A canonical prompt",
                timestamp: new Date(0),
              },
            },
          ],
        }),
      );

      await act(async () => reservation.reject(new Error("reservation unavailable")));
      await waitForReact(() => {
        const tail =
          useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [];
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return tail[0]?.id === "canonical-a-after-abort" && submissions.length === 0;
      });
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
        "B must not resend after canonical A",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(
        () =>
          composer.container
            .querySelector('[role="alert"]')
            ?.textContent?.includes("already observed") === true,
      );
      expect(records).toHaveLength(1);
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a"),
      ).toMatchObject([{ id: "canonical-a-after-abort", text: "A canonical prompt" }]);
    } finally {
      expectedError.mockRestore();
      sessionStore.clearSession("server");
      useDraftStore.getState().clearDraftInput({ draftKey });
    }
  });

  it("keeps the bound source and suppresses transport when deferred canonical input wins promotion", async () => {
    const reservation = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const marked: SubmissionRecoveryRecord[] = [];
    const sendAgentMessage = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const parentSubmit = vi.fn(async () => undefined);
    const recoveryStore = createRecoveryStore({
      putGate: reservation.promise,
      onPut: (record) => records.push(record),
      onMarkNeedsReview: (record) => marked.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:canonical-promotion-collision";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "B source remains reviewable", attachments: [] },
    });
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;

    try {
      composer.render({
        agentId: "agent-a",
        persistedDraftKey: draftKey,
        source: createTextSource(""),
        onSubmit: parentSubmit,
        runtimeSubmit: true,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => records.length === 1);
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions[0]?.presentation?.phase === "preparing";
      });
      const record = records[0];
      if (!record) throw new Error("Expected durable record for the preparation");

      act(() =>
        sessionStore.setAgentStreamState("server", "agent-a", {
          deferredCanonicalItems: [
            {
              key: "canonical-a",
              protectedClientMessageId: record.clientMessageId,
              item: {
                kind: "user_message",
                id: "canonical-a",
                messageId: "canonical-a",
                clientMessageId: record.clientMessageId,
                text: "A canonical message",
                timestamp: new Date(0),
              },
            },
          ],
        }),
      );
      expect(
        useSessionStore.getState().sessions.server?.deferredCanonicalAdmissions.get("agent-a"),
      ).toHaveLength(1);

      await act(async () => reservation.resolve());
      await waitForReact(() => marked.length === 1);

      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(parentSubmit).not.toHaveBeenCalled();
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
        "B source remains reviewable",
      );
      expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(record.id);
      expect(await recoveryStore.get(record.id)).toMatchObject({ state: "needs_review" });
      const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(textarea.textContent).toBe("B source remains reviewable");
      expect(editorSelectionOffset(textarea, "start")).toBe("B source remains reviewable".length);
      expect(editorSelectionOffset(textarea, "end")).toBe("B source remains reviewable".length);
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a"),
      ).toMatchObject([{ id: "canonical-a", text: "A canonical message" }]);
      expect(composer.container.querySelector('[role="alert"]')?.textContent).toContain(
        "already observed",
      );
    } finally {
      expectedError.mockRestore();
      sessionStore.clearSession("server");
      useDraftStore.getState().clearDraftInput({ draftKey });
    }
  });

  it("unmasks current bound source after a canonical collision even when review persistence rejects", async () => {
    const reservation = createDeferred<void>();
    const reviewWrite = createDeferred<void>();
    const records: SubmissionRecoveryRecord[] = [];
    const sendAgentMessage = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const parentSubmit = vi.fn(async () => undefined);
    const recoveryStore = createRecoveryStore({
      putGate: reservation.promise,
      markNeedsReviewGate: reviewWrite.promise,
      onPut: (record) => records.push(record),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:canonical-promotion-review-write-failure";
    const editingSession = new ComposerEditingSession();
    const retainedEditor = vi.spyOn(editingSession, "retainEditor");
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "B survives failed review write", attachments: [] },
    });
    let composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const expectedWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;

    try {
      composer.render({
        agentId: "agent-a",
        persistedDraftKey: draftKey,
        source: createTextSource(""),
        onSubmit: parentSubmit,
        editingSession,
        runtimeSubmit: true,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      act(() => submitButton(composer.container).click());
      await waitForReact(() => records.length === 1);
      const record = records[0];
      if (!record) throw new Error("Expected durable record for the preparation");
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions[0]?.presentation?.phase === "preparing";
      });
      act(() =>
        sessionStore.setAgentStreamState("server", "agent-a", {
          deferredCanonicalItems: [
            {
              key: "canonical-a-write-failure",
              protectedClientMessageId: record.clientMessageId,
              item: {
                kind: "user_message",
                id: "canonical-a-write-failure",
                messageId: "canonical-a-write-failure",
                clientMessageId: record.clientMessageId,
                text: "A canonical message",
                timestamp: new Date(0),
              },
            },
          ],
        }),
      );

      await act(async () => reservation.resolve());
      await waitForReact(() => {
        const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
        return (
          textarea instanceof HTMLElement &&
          textarea.textContent === "B survives failed review write"
        );
      });
      const unmaskedTextarea =
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(unmaskedTextarea instanceof HTMLElement)) {
        throw new Error("composer editor not found");
      }
      expect(editorSelectionOffset(unmaskedTextarea, "start")).toBe(
        "B survives failed review write".length,
      );
      expect(editorSelectionOffset(unmaskedTextarea, "end")).toBe(
        "B survives failed review write".length,
      );
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(parentSubmit).not.toHaveBeenCalled();

      await act(async () => reviewWrite.reject(new Error("review storage unavailable")));
      await waitForReact(
        () =>
          composer.container
            .querySelector('[role="alert"]')
            ?.textContent?.includes("could not be marked") ?? false,
      );
      expect(await recoveryStore.get(record.id)).toMatchObject({ state: "dispatching" });
      expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(record.id);

      // A DOM selection only exists in the focused rich editor. Keep a real active caret
      // through the remount, as the editing session does during a layout transition.
      await userEvent.click(unmaskedTextarea);
      await userEvent.keyboard("{End}");
      expect(editorSelectionOffset(unmaskedTextarea, "start")).toBe(30);
      expect(editorSelectionOffset(unmaskedTextarea, "end")).toBe(30);
      disposeComposer(composer);
      expect(retainedEditor.mock.calls.at(-1)?.[0].selection).toEqual({ start: 30, end: 30 });
      composer = mountComposer();
      composer.render({
        agentId: "agent-a",
        persistedDraftKey: draftKey,
        source: createTextSource(""),
        onSubmit: parentSubmit,
        editingSession,
        runtimeSubmit: true,
      });
      await waitForReact(() => {
        const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
        return (
          textarea instanceof HTMLElement &&
          textarea.textContent === "B survives failed review write"
        );
      });
      const remountedTextarea =
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(remountedTextarea instanceof HTMLElement)) {
        throw new Error("composer editor not found");
      }
      // Headless browsers can report no fine pointer, so restore focus through the same
      // editing-session API used by the app without opening a touch keyboard automatically.
      act(() => editingSession.focus());
      await waitForReact(() => document.activeElement === remountedTextarea);
      expect(editorSelectionOffset(remountedTextarea, "start")).toBe(
        "B survives failed review write".length,
      );
      expect(editorSelectionOffset(remountedTextarea, "end")).toBe(
        "B survives failed review write".length,
      );
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(parentSubmit).not.toHaveBeenCalled();
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a"),
      ).toMatchObject([{ id: "canonical-a-write-failure", text: "A canonical message" }]);
    } finally {
      expectedError.mockRestore();
      expectedWarn.mockRestore();
      sessionStore.clearSession("server");
      useDraftStore.getState().clearDraftInput({ draftKey });
    }
  });

  it("keeps a legacy direct presentation masked across remount and rejects only its exact token", async () => {
    const transport = createDeferred<void>();
    const onPut = vi.fn();
    const sendAgentMessage = vi.fn(async () => await transport.promise);
    const client = { sendAgentMessage };
    const source = createTextSource("legacy source must survive remount");
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.5",
      features: { canonicalSubmittedPrompts: false },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut }),
    );

    let initialComposer = mountComposer();
    try {
      initialComposer.render({
        agentId: "agent-a",
        source,
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
      });
      await waitForReact(
        () =>
          initialComposer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );

      act(() => submitButton(initialComposer.container).click());
      await waitForReact(() => onPut.mock.calls.length === 1);
      await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions[0]?.presentation?.phase === "dispatching";
      });

      // The durable handoff has now physically cleared the source. The
      // in-flight callback retains its exact token, and the next composer
      // must recover the same owner-scoped lock from SessionState rather than
      // exposing an editable duplicate during a host remount.
      disposeComposer(initialComposer);
      initialComposer = mountComposer();
      initialComposer.render({
        agentId: "agent-a",
        source,
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
      });
      await waitForReact(() => {
        const textarea =
          initialComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
        return textarea instanceof HTMLElement && textarea.textContent === "";
      });
      expect(source.textSource.getSnapshot()).toBe("");
      await replaceInputText(initialComposer.container, "unsafe remount edit");
      await settleReact();
      expect(source.textSource.getSnapshot()).toBe("");
      const lockedTextarea =
        initialComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(lockedTextarea instanceof HTMLElement)) {
        throw new Error("composer editor not found");
      }
      expect(lockedTextarea.textContent).toBe("");
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [],
      ).toMatchObject([{ kind: "user_message", text: "legacy source must survive remount" }]);

      await act(async () => transport.reject(new Error("legacy transport rejected")));
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        const textarea =
          initialComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
        return (
          submissions.length === 0 &&
          source.textSource.getSnapshot() === "legacy source must survive remount" &&
          textarea instanceof HTMLElement &&
          textarea.textContent === "legacy source must survive remount"
        );
      });

      const textarea = initialComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
      if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
      expect(textarea.textContent).toBe("legacy source must survive remount");
      expect(source.textSource.getSnapshot()).toBe("legacy source must survive remount");
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [],
      ).toEqual([]);
    } finally {
      expectedError.mockRestore();
      useSessionStore.getState().clearSession("server");
    }
  });

  it("locks pasted text before its bytes exist and delays the row until the real payload is prepared", async () => {
    const encoding = createDeferred<string>();
    const reservation = createDeferred<void>();
    const onPut = vi.fn();
    const sendAgentMessage = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const attachmentStore = createAttachmentStoreForPaste();
    const encodeBase64 = vi.fn(async () => await encoding.promise);
    attachmentStore.store.encodeBase64 = encodeBase64;
    __setAttachmentStoreForTests(attachmentStore.store);
    const pasted = await persistPastedTextAttachment({
      text: "pasted bytes must be truthful",
      codePointCount: 29,
      logicalLineCount: 1,
    });
    const attachments = createAttachmentSource([pasted]);
    const source = createTextSource("");
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: reservation.promise, onPut }),
    );

    try {
      composer.render({
        agentId: "agent-a",
        source,
        attachmentSource: attachments,
        onSubmit: vi.fn(async () => undefined),
        runtimeSubmit: true,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => encodeBase64.mock.calls.length === 1);

      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a") ?? [],
      ).toEqual([]);
      expect(
        useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [],
      ).toEqual([]);
      expect(attachments.getSnapshot()).toEqual([pasted]);
      expect(
        composer.container.querySelectorAll('[data-testid="composer-pasted-text-attachment-pill"]'),
      ).toHaveLength(1);
      expect(sendAgentMessage).not.toHaveBeenCalled();

      await act(async () => encoding.resolve(btoa("pasted bytes must be truthful")));
      await waitForReact(() => onPut.mock.calls.length === 1);
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions.length === 1 && submissions[0]?.presentation?.phase === "preparing";
      });

      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a"),
      ).toMatchObject([
        {
          kind: "user_message",
          attachments: [
            expect.objectContaining({ type: "text", text: "pasted bytes must be truthful" }),
          ],
        },
      ]);
      expect(
        composer.container.querySelectorAll('[data-testid="composer-pasted-text-attachment-pill"]'),
      ).toHaveLength(0);

      await act(async () => reservation.reject(new Error("reservation unavailable")));
      await waitForReact(() => {
        const submissions =
          useSessionStore.getState().sessions.server?.messageSubmissions.get("agent-a") ?? [];
        return submissions.length === 0;
      });

      expect(attachments.getSnapshot()).toEqual([pasted]);
      expect(
        composer.container.querySelectorAll('[data-testid="composer-pasted-text-attachment-pill"]'),
      ).toHaveLength(1);
      expect(sendAgentMessage).not.toHaveBeenCalled();
    } finally {
      expectedError.mockRestore();
      useSessionStore.getState().clearSession("server");
    }
  });

  it("blocks a pasted-text send when the same occurrence becomes canonical during byte preparation", async () => {
    const encoding = createDeferred<string>();
    const onPut = vi.fn();
    const sendAgentMessage = vi.fn(async () => undefined);
    const parentSubmit = vi.fn(async () => undefined);
    const client = { sendAgentMessage };
    const attachmentStore = createAttachmentStoreForPaste();
    const encodeBase64 = vi.fn(async () => await encoding.promise);
    attachmentStore.store.encodeBase64 = encodeBase64;
    __setAttachmentStoreForTests(attachmentStore.store);
    const exactPastedText = "canonical arrives before pasted bytes";
    const pasted = await persistPastedTextAttachment({
      text: exactPastedText,
      codePointCount: Array.from(exactPastedText).length,
      logicalLineCount: 1,
    });
    const draftKey = "test:pasted-canonical-before-begin";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "", attachments: [pasted] },
    });
    const draftSnapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!draftSnapshot) throw new Error("Expected pasted draft snapshot");
    const identity = resolveComposerSubmissionIdentity({
      clientMessageId: "unused-local-id",
      draftOccurrenceKey: draftSnapshot.draftOccurrenceKey,
      kind: "agent_message",
      serverId: "server",
      agentId: "agent-a",
      workspaceId: "workspace",
      draftId: null,
      cwd: "/repo",
    });
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sessionStore = useSessionStore.getState();
    sessionStore.clearSession("server");
    sessionStore.initializeSession("server", client as never);
    sessionStore.updateSessionServerInfo("server", {
      serverId: "server",
      hostname: null,
      version: "0.2.6",
      features: { canonicalSubmittedPrompts: true },
    });
    hostRuntimeTestState.client = client;
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut }),
    );

    try {
      composer.render({
        agentId: "agent-a",
        persistedDraftKey: draftKey,
        source: createTextSource(""),
        onSubmit: parentSubmit,
        runtimeSubmit: true,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      act(() => submitButton(composer.container).click());
      await waitForReact(() => encodeBase64.mock.calls.length === 1);

      act(() =>
        sessionStore.setAgentStreamState("server", "agent-a", {
          tail: [
            {
              kind: "user_message",
              id: "canonical-pasted-a",
              messageId: "canonical-pasted-a",
              clientMessageId: identity.clientMessageId,
              text: "A observed canonical prompt",
              timestamp: new Date(0),
            },
          ],
        }),
      );
      await act(async () => encoding.resolve(btoa(exactPastedText)));
      await waitForReact(
        () =>
          composer.container
            .querySelector('[role="alert"]')
            ?.textContent?.includes("already observed") === true,
      );

      expect(onPut).not.toHaveBeenCalled();
      expect(sendAgentMessage).not.toHaveBeenCalled();
      expect(parentSubmit).not.toHaveBeenCalled();
      expect(useDraftStore.getState().getDraftInput(draftKey)).toMatchObject({
        text: "",
        attachments: [pasted],
      });
      expect(
        useSessionStore.getState().sessions.server?.agentStreamTail.get("agent-a"),
      ).toMatchObject([{ id: "canonical-pasted-a", text: "A observed canonical prompt" }]);
    } finally {
      expectedError.mockRestore();
      sessionStore.clearSession("server");
      useDraftStore.getState().clearDraftInput({ draftKey });
    }
  });

  it("retains an ambiguous parent-create outcome instead of submitting it a second time", async () => {
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const draftKey = "test:ambiguous-parent-create";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "create this workspace agent", attachments: [] },
    });
    const onCreate = vi.fn(async () => {
      throw new Error("The create request may have reached the provider.");
    });
    const composer = mountComposer();
    composer.render({
      agentId: "workspace-create",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: onCreate,
    });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await settleReact();
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
      "create this workspace agent",
    );
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeTruthy();
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(1);

    // Recovery records never auto-retry uncertain creates. The identical
    // snapshot remains blocked until the user explicitly inspects it.
    act(() => submitButton(composer.container).click());
    await settleReact();
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(1);
  });

  it("dispatches a prepared snapshot through its captured origin after an agent switch", async () => {
    const gate = createDeferred<void>();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: gate.promise, onPut: () => {} }),
    );
    const firstSource = createTextSource("send to first");
    const secondSource = createTextSource("second draft");
    const firstSubmit = vi.fn(async () => undefined);
    const secondSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({ agentId: "agent-a", source: firstSource, onSubmit: firstSubmit });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await settleReact();
    composer.render({ agentId: "agent-b", source: secondSource, onSubmit: secondSubmit });

    gate.resolve();
    await settleReact();

    expect(firstSubmit).toHaveBeenCalledWith(expect.objectContaining({ text: "send to first" }));
    expect(secondSubmit).not.toHaveBeenCalled();
  });

  it("keeps a newer origin attachment when an older prepared send completes after a switch", async () => {
    const gate = createDeferred<void>();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: gate.promise, onPut: () => {} }),
    );
    const originalAttachment: UserComposerAttachment = {
      kind: "file",
      attachment: {
        type: "uploaded_file",
        id: "original-file",
        fileName: "original.txt",
        mimeType: "text/plain",
        size: 1,
        path: "/uploads/original.txt",
      },
    };
    const newerAttachment: UserComposerAttachment = {
      kind: "file",
      attachment: {
        type: "uploaded_file",
        id: "newer-file",
        fileName: "newer.txt",
        mimeType: "text/plain",
        size: 1,
        path: "/uploads/newer.txt",
      },
    };
    const firstSource = createTextSource("send original attachment");
    const firstAttachments = createAttachmentSource([originalAttachment]);
    const secondSource = createTextSource("second draft");
    const secondAttachments = createAttachmentSource();
    const firstSubmit = vi.fn(async () => undefined);
    const secondSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: firstSource,
      attachmentSource: firstAttachments,
      onSubmit: firstSubmit,
    });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await settleReact();
    composer.render({
      agentId: "agent-b",
      source: secondSource,
      attachmentSource: secondAttachments,
      onSubmit: secondSubmit,
    });
    act(() => firstAttachments.set([originalAttachment, newerAttachment]));

    gate.resolve();
    await settleReact();

    expect(firstSubmit).toHaveBeenCalledTimes(1);
    expect(secondSubmit).not.toHaveBeenCalled();
    expect(firstAttachments.getSnapshot()).toEqual([newerAttachment]);
    expect(secondAttachments.getSnapshot()).toEqual([]);
  });

  it("exposes reload-hydrated queued and stale records for manual inspection without claiming them", async () => {
    const attachmentStore = createAttachmentStoreForPaste();
    __setAttachmentStoreForTests(attachmentStore.store);
    const exactPastedText = "attachment-only recoverable text";
    const pastedText = await persistPastedTextAttachment({
      text: exactPastedText,
      codePointCount: Array.from(exactPastedText).length,
      logicalLineCount: 1,
    });
    const queued = createSubmissionRecoveryRecord({
      id: "queued-after-reload",
      clientMessageId: "queued-after-reload",
      now: 100,
      submission: {
        kind: "agent_message",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "workspace",
        draftId: null,
        cwd: "/repo",
        text: "",
        attachments: [pastedText],
      },
      originalDraft: {
        ownerKey: "server:agent-a",
        text: "",
        attachments: [pastedText],
        selection: { start: 0, end: 0 },
      },
    });
    const staleLease: SubmissionRecoveryLease = {
      ownerId: "closed-window",
      fence: "expired-fence",
      expiresAt: Date.now() - 1,
    };
    const stale = {
      ...createSubmissionRecoveryRecord({
        id: "stale-after-reload",
        clientMessageId: "stale-after-reload",
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text: "possibly sent",
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text: "possibly sent",
          attachments: [],
          selection: { start: 13, end: 13 },
        },
      }),
      state: "dispatching" as const,
      lease: staleLease,
      dispatchLease: staleLease,
    };
    const onClaim = vi.fn();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: () => {},
        onClaim,
        initialRecords: [queued, stale],
      }),
    );
    const source = createTextSource("");
    const composer = mountComposer();
    composer.render({ agentId: "agent-a", source, onSubmit: vi.fn(async () => undefined) });
    await settleReact();

    const recoveryPills = Array.from(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    );
    expect(recoveryPills).toHaveLength(2);
    expect(onClaim).not.toHaveBeenCalled();

    const [queuedPill] = recoveryPills;
    if (!(queuedPill instanceof HTMLElement)) throw new Error("Queued recovery pill not found");
    act(() => inspectRecoveryPill(queuedPill));
    await settleReact();
    expect(
      document.querySelector('[data-testid="composer-submission-recovery-pasted-text-preview"]')
        ?.textContent,
    ).toContain(exactPastedText);
  });

  it("keeps fresh repeated text separate from a historical accepted checkpoint", async () => {
    const text = "ok proceed";
    const historicalClientMessageId = "accepted-ok-proceed";
    const historicalRecord: SubmissionRecoveryRecord = {
      ...createSubmissionRecoveryRecord({
        id: historicalClientMessageId,
        clientMessageId: historicalClientMessageId,
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text,
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text,
          attachments: [],
          selection: { start: text.length, end: text.length },
        },
      }),
      state: "settled",
      acceptedAt: 101,
    };
    const reservedRecords: SubmissionRecoveryRecord[] = [];
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: (record) => reservedRecords.push(record),
        initialRecords: [historicalRecord],
      }),
    );
    const draftKey = "test:fresh-ok-proceed-after-accepted-history";
    useDraftStore.getState().clearDraftInput({ draftKey });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();

    // The draft hook creates a new local draft. It deliberately has the same
    // bytes as a historical accepted submission, but has never been sent.
    await replaceInputText(composer.container, text);
    await waitForReact(() => useDraftStore.getState().getDraftInput(draftKey)?.text === text);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(reservedRecords).toHaveLength(0);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);

    // Deliberately sending that fresh draft, then typing the same text again,
    // reserves two new identities rather than claiming the accepted history.
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");
    await replaceInputText(composer.container, text);
    await waitForReact(() => useDraftStore.getState().getDraftInput(draftKey)?.text === text);
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 2);

    expect(reservedRecords).toHaveLength(2);
    expect(reservedRecords[0]?.clientMessageId).not.toBe(historicalClientMessageId);
    expect(reservedRecords[1]?.clientMessageId).not.toBe(historicalClientMessageId);
    expect(reservedRecords[1]?.clientMessageId).not.toBe(reservedRecords[0]?.clientMessageId);
  });

  it.each(
    (["unchanged", "edited", "unmounted", "accepted", "read-error"] as const).flatMap((action) =>
      (["button", "enter"] as const).map((trigger) => ({ action, trigger })),
    ),
  )(
    "checks a new occurrence before honoring one explicit send ($action via $trigger)",
    async ({ action, trigger }) => {
      const gate = createDeferred<void>();
      const onPut = vi.fn();
      const onSubmit = vi.fn(async () => undefined);
      const store = createRecoveryStore({ putGate: Promise.resolve(), onPut });
      const inspect = store.inspectOwner.bind(store);
      vi.spyOn(store, "inspectOwner").mockImplementation(async (scope, options) => {
        const occurrence = options?.includeDraftOccurrenceKey;
        if (!occurrence) return inspect(scope, options);
        await gate.promise;
        if (action === "read-error") throw new Error("draft inspection failed");
        if (action === "accepted") {
          const record = createSubmissionRecoveryRecord({
            id: "known-attempt",
            clientMessageId: "known-message",
            draftOccurrenceKey: occurrence,
            originalDraft: {
              ownerKey: "server:agent-a",
              text: "original",
              attachments: [],
              selection: { start: 0, end: 0 },
            },
            submission: {
              ...scope,
              kind: "agent_message",
              draftId: null,
              text: "original",
              attachments: [],
            },
          });
          return { records: [{ ...record, state: "settled", acceptedAt: 100 }], unreadable: [] };
        }
        return inspect(scope, options);
      });
      __setSubmissionRecoveryStoreForTests(store);
      const draftKey = "test:immediate-submit-" + action;
      const composer = mountComposer();
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
      });
      const state = () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state");
      await settleReact();
      expect(state()).toBe("ready");
      await replaceInputText(composer.container, "Send after checking this occurrence");
      act(() => useDraftStore.getState().flushDraftText(draftKey));
      await settleReact();
      expect(state()).toBe("loading");
      if (trigger === "enter") {
        const textarea = composer.container.querySelector<HTMLElement>("[data-prompt-editor]");
        if (!(textarea instanceof HTMLElement)) throw new Error("composer editor not found");
        await sendWithKeyboard(textarea);
      } else {
        act(() => submitButton(composer.container).click());
      }
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onPut).not.toHaveBeenCalled();
      if (action === "edited") await replaceInputText(composer.container, "Keep this newer text");
      if (action === "unmounted") disposeComposer(composer);
      await act(async () => gate.resolve());
      if (action === "unchanged") {
        await waitForReact(() => onSubmit.mock.calls.length === 1);
        expect(onPut).toHaveBeenCalledTimes(1);
      } else {
        await settleReact();
        expect(onPut).not.toHaveBeenCalled();
        expect(onSubmit).not.toHaveBeenCalled();
        if (action === "edited")
          expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
            "Keep this newer text",
          );
        if (action === "read-error")
          expect(composer.container.textContent).toContain("Could not check previous submissions");
        if (action === "accepted")
          expect(composer.container.textContent).toContain("already accepted");
      }
    },
  );

  it("keeps an unbound draft usable when another recovery record is malformed or future", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const records: SubmissionRecoveryRecord[] = [];
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: (record) => records.push(record),
      initialRecords: [],
      unreadable: [
        { id: "future-submission", schemaVersion: 99, reason: "future" },
        { id: "malformed-submission", schemaVersion: 3, reason: "malformed" },
      ],
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:unreadable-other-owner";
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();
    await replaceInputText(composer.container, "send beside a quarantined record");
    await waitForReact(
      () =>
        useDraftStore.getState().getDraftInput(draftKey)?.text ===
        "send beside a quarantined record",
    );
    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");
    await expect(recoveryStore.get(records[0]!.id)).resolves.toMatchObject({ state: "settled" });
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);
  });

  it("rechecks a failed recovery read before reserving an unbound send", async () => {
    const onPut = vi.fn();
    const onSubmit = vi.fn(async () => undefined);
    const store = createRecoveryStore({ putGate: Promise.resolve(), onPut });
    const inspect = store.inspectOwner.bind(store);
    let blocked = true;
    vi.spyOn(store, "inspectOwner").mockImplementation((scope, options) => {
      if (blocked) return Promise.reject(new Error("recovery database upgrade blocked"));
      return inspect(scope, options);
    });
    __setSubmissionRecoveryStoreForTests(store);
    const draftKey = "test:retry-failed-recovery-read";
    const text = "Keep this message until recovery is readable";
    const expectedWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const composer = mountComposer();
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
      });
      await vi.waitFor(async () => {
        await settleReact();
        expect(
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state"),
        ).toBe("error");
      });
      await replaceInputText(composer.container, text);
      act(() => useDraftStore.getState().flushDraftText(draftKey));
      await settleReact();
      expect(
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
      ).toBe(text);
      act(() => submitButton(composer.container).click());
      await settleReact();
      expect(onPut).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(composer.container.textContent).toContain("Could not check previous submissions");
      expect(submitButton(composer.container).getAttribute("aria-disabled")).not.toBe("true");
      expect(
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
      ).toBe(text);

      blocked = false;
      act(() => submitButton(composer.container).click());
      await vi.waitFor(async () => {
        await settleReact();
        expect(onSubmit).toHaveBeenCalledTimes(1);
      });
      expect(onPut).toHaveBeenCalledTimes(1);
    } finally {
      expectedWarning.mockRestore();
    }
  });

  it("keeps pending checkpoint inspection out of the attachment tray while preserving typed text", async () => {
    const draftKey = "test:pending-checkpoint-inspection";
    const checkpointId = "pending-checkpoint";
    const onPut = vi.fn();
    const onClaim = vi.fn();
    const onSubmit = vi.fn(async () => undefined);
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "previous draft", attachments: [] },
    });
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!snapshot) throw new Error("Expected active draft snapshot");
    const record = createSubmissionRecoveryRecord({
      id: checkpointId,
      clientMessageId: checkpointId,
      draftOccurrenceKey: snapshot.draftOccurrenceKey,
      submission: {
        kind: "workspace_create",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "workspace",
        draftId: "agent-a",
        cwd: "/repo",
        text: "previous draft",
        attachments: [],
      },
      originalDraft: {
        ownerKey: "server:agent-a",
        text: "previous draft",
        attachments: [],
        selection: { start: 0, end: 0 },
      },
    });
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: snapshot.version,
      submissionCheckpointId: checkpointId,
    });
    if (!bound) throw new Error("Expected checkpoint binding");
    const store = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut,
      onClaim,
      initialRecords: [record],
    });
    const inspect = store.inspectOwner.bind(store);
    const gate = createDeferred<void>();
    vi.spyOn(store, "inspectOwner").mockImplementation(async (scope, options) => {
      await gate.promise;
      return inspect(scope, options);
    });
    __setSubmissionRecoveryStoreForTests(store);
    const composer = mountComposer();
    const inspectionState = () =>
      composer.container
        .querySelector('[data-testid="composer-root"]')
        ?.getAttribute("data-submission-recovery-state");
    try {
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
      });
      await settleReact();
      expect(inspectionState()).toBe("loading");
      expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(checkpointId);
      expect(
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
      ).toBe("previous draft");
      expect(composer.container.textContent).not.toContain("Checking the previous submission");
      await replaceInputText(composer.container, "test");
      act(() => useDraftStore.getState().flushDraftText(draftKey));
      await act(async () => gate.resolve());
      await waitForReact(() => inspectionState() === "ready");
      expect(
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
      ).toBe("test");
      expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("test");
      expect(await store.get(checkpointId)).toEqual(record);
      expect(
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
      ).toHaveLength(1);
      expect(onPut).not.toHaveBeenCalled();
      expect(onClaim).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      await act(async () => gate.resolve());
    }
  });

  it("explains a blocked browser database upgrade and sends once after the old connection closes", async () => {
    const databaseName = "test-composer-blocked-upgrade";
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 2);
      request.addEventListener("upgradeneeded", () => {
        request.result.createObjectStore("submissions", { keyPath: "id" });
      });
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
    // Keep the real v2 handle open, as an older Paseo document does on versionchange.
    const store = createIndexedDbSubmissionRecoveryStore({ databaseName });
    const reserve = vi.spyOn(store, "putIfAbsent");
    __setSubmissionRecoveryStoreForTests(store);
    const draftKey = "test:browser-blocked-upgrade";
    const text = "Send after refreshing the older window";
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    const expectedWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
      });
      await vi.waitFor(async () => {
        await settleReact();
        expect(
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state"),
        ).toBe("error");
      });
      await replaceInputText(composer.container, text);
      act(() => useDraftStore.getState().flushDraftText(draftKey));
      await settleReact();
      expect(
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
      ).toBe(text);
      act(() => submitButton(composer.container).click());
      await settleReact();
      expect(composer.container.textContent).toContain("Refresh your other Paseo windows");
      act(() => submitButton(composer.container).click());
      await settleReact();
      expect(
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
      ).toBe(text);
      expect(submitButton(composer.container).getAttribute("aria-disabled")).not.toBe("true");
      expect(reserve).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();

      legacy.close();
      // This read queues behind the pending native upgrade, without requesting another version.
      const version = await new Promise<number>((resolve, reject) => {
        const request = indexedDB.open(databaseName);
        request.addEventListener("success", () => {
          resolve(request.result.version);
          request.result.close();
        });
        request.addEventListener("error", () => reject(request.error));
      });
      expect(version).toBe(4);
      act(() => submitButton(composer.container).click());
      await vi.waitFor(async () => {
        await settleReact();
        expect(onSubmit).toHaveBeenCalledTimes(1);
      });
      expect(reserve).toHaveBeenCalledTimes(1);
      await vi.waitFor(async () => {
        await settleReact();
        expect(useDraftStore.getState().drafts[draftKey]?.lifecycle).toBe("sent");
      });
    } finally {
      disposeComposer(composer);
      legacy.close();
      expectedWarning.mockRestore();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(databaseName);
        request.addEventListener("success", () => resolve());
        request.addEventListener("error", () => reject(request.error));
      });
    }
  });

  it("keeps a bound draft blocked when recovery inspection fails", async () => {
    const checkpointId = "unreadable-bound-checkpoint";
    const draftKey = "test:unreadable-bound-checkpoint";
    const onPut = vi.fn();
    const onClaim = vi.fn();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut,
        onClaim,
        listError: new Error("corrupt recovery index"),
      }),
    );
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "must remain linked", attachments: [] },
    });
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!snapshot) throw new Error("Expected active draft snapshot");
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: snapshot.version,
      submissionCheckpointId: checkpointId,
    });
    if (!bound) throw new Error("Expected checkpoint binding");

    const onSubmit = vi.fn(async () => undefined);
    const expectedWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const composer = mountComposer();
      composer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "error",
      );

      expect(
        composer.container.querySelectorAll(
          '[data-testid="composer-submission-checkpoint-unresolved"]',
        ),
      ).toHaveLength(1);
      act(() => submitButton(composer.container).click());
      await settleReact();

      expect(onPut).not.toHaveBeenCalled();
      expect(onClaim).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      expectedWarning.mockRestore();
    }
  });

  it("blocks submission but allows a fresh draft without dismissing a different workspace’s reminder", async () => {
    const checkpointId = "bound-checkpoint-in-other-workspace";
    const foreignRecord = createSubmissionRecoveryRecord({
      id: checkpointId,
      clientMessageId: checkpointId,
      now: 100,
      submission: {
        kind: "agent_message",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "other-workspace",
        draftId: null,
        cwd: "/repo",
        text: "foreign scope source",
        attachments: [],
      },
      originalDraft: {
        ownerKey: "server:agent-a",
        text: "foreign scope source",
        attachments: [],
        selection: { start: 20, end: 20 },
      },
    });
    const onPut = vi.fn();
    const onClaim = vi.fn();
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut,
      onClaim,
      initialRecords: [foreignRecord],
    });
    const dismiss = vi.spyOn(recoveryStore, "dismiss");
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:bound-checkpoint-in-other-workspace";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "local draft must not replace checkpoint", attachments: [] },
    });
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!snapshot) throw new Error("Expected active draft snapshot");
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: snapshot.version,
      submissionCheckpointId: checkpointId,
    });
    if (!bound) throw new Error("Expected checkpoint binding");

    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );

    expect(
      composer.container.querySelectorAll(
        '[data-testid="composer-submission-checkpoint-unresolved"]',
      ),
    ).toHaveLength(1);
    act(() => submitButton(composer.container).click());
    await settleReact();

    expect(onPut).not.toHaveBeenCalled();
    expect(onClaim).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    const notice = composer.container.querySelector(
      '[data-testid="composer-submission-checkpoint-unresolved"]',
    );
    const fresh = [...(notice?.querySelectorAll<HTMLElement>('[role="button"],button') ?? [])].find(
      (button) => button.textContent === "Start a fresh draft",
    );
    if (!fresh) throw new Error("Expected a fresh draft action");
    act(() => fresh.click());
    await waitForReact(
      () =>
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent === "",
    );
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    expect(await recoveryStore.get(checkpointId)).toEqual(foreignRecord);
    expect(dismiss).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("starts fresh from an unverified checkpoint without reading a press event as a record", async () => {
    const checkpointId = "unverified-start-fresh-checkpoint";
    const onPut = vi.fn();
    const onClaim = vi.fn();
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut,
      onClaim,
      listError: new Error("corrupt recovery index"),
    });
    const requestedIds: unknown[] = [];
    const read = recoveryStore.get.bind(recoveryStore);
    recoveryStore.get = async (id) => {
      requestedIds.push(id);
      return read(id);
    };
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:unverified-start-fresh-press";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "unverified old draft", attachments: [] },
    });
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!snapshot) throw new Error("Expected active draft snapshot");
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: snapshot.version,
      submissionCheckpointId: checkpointId,
    });
    if (!bound) throw new Error("Expected checkpoint binding");

    const onSubmit = vi.fn(async () => undefined);
    const editingSession = new ComposerEditingSession();
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      editingSession,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "error",
    );
    act(() => editingSession.setFullscreen(true));
    await waitForReact(
      () =>
        composer.container.querySelector(
          '[data-testid="composer-fullscreen-submission-recovery-tray"]',
        ) !== null,
    );
    const unresolved = composer.container.querySelector(
      '[data-testid="composer-submission-checkpoint-unresolved"]',
    );
    if (!(unresolved instanceof HTMLElement)) {
      throw new Error("Fullscreen unresolved checkpoint notice not found");
    }
    const startFresh = [...unresolved.querySelectorAll<HTMLElement>('[role="button"],button')].find(
      (button) => button.textContent === "Start a fresh draft",
    );
    if (!(startFresh instanceof HTMLElement)) {
      throw new Error("Unresolved Start fresh button not found");
    }

    act(() => startFresh.click());
    await waitForReact(
      () =>
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent === "",
    );

    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: "",
      attachments: [],
    });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    expect(requestedIds).toEqual([]);
    expect(
      composer.container.querySelectorAll(
        '[data-testid="composer-submission-checkpoint-unresolved"]',
      ),
    ).toHaveLength(0);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("allows an unbound fresh draft to send after recovery inspection fails", async () => {
    const onPut = vi.fn();
    const onClaim = vi.fn();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut,
        onClaim,
        listError: new Error("historic recovery index unavailable"),
      }),
    );
    const onSubmit = vi.fn(async () => undefined);
    const expectedWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const composer = mountComposer();
      composer.render({
        agentId: "agent-a",
        source: createTextSource("independent fresh content"),
        onSubmit,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "error",
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => onSubmit.mock.calls.length === 1);

      expect(onPut).toHaveBeenCalledTimes(1);
      expect(onClaim).toHaveBeenCalledTimes(1);
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ text: "independent fresh content" }),
      );
    } finally {
      expectedWarning.mockRestore();
    }
  });

  it("submits an intentionally empty New Workspace draft exactly once with a durable binding", async () => {
    const reserved: SubmissionRecoveryRecord[] = [];
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: (record) => reserved.push(record),
      }),
    );
    const draftKey = "test:new-workspace-empty-create";
    useDraftStore.getState().clearDraftInput({ draftKey });
    const onCreate = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "new-workspace",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: onCreate,
      allowEmptySubmit: true,
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );

    const button = submitButton(composer.container);
    act(() => {
      button.click();
      button.click();
    });
    await waitForReact(() => onCreate.mock.calls.length === 1);
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");

    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ text: "", attachments: [] }));
    expect(reserved).toHaveLength(1);
    expect(reserved[0]?.submission.kind).toBe("workspace_create");
    expect(useDraftStore.getState().drafts[draftKey]).toEqual(
      expect.objectContaining({
        lifecycle: "sent",
        submissionCheckpointId: reserved[0]?.id,
      }),
    );
  });

  it("binds and sends a workspace-context-only draft without typed input", async () => {
    const reserved: SubmissionRecoveryRecord[] = [];
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: (record) => reserved.push(record),
      }),
    );
    const scopeKey = "test:workspace-context-only";
    const contextAttachment = {
      kind: "chat_history" as const,
      id: "context-only-history",
      attachment: {
        type: "text" as const,
        mimeType: "text/plain",
        contextKind: "chat_history" as const,
        title: "Chat history",
        text: "Context supplied outside the draft input",
      },
      source: { serverId: "server", agentId: "agent-a" },
    } satisfies ChatHistoryContextAttachment;
    useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
      scopeKey,
      attachments: [contextAttachment],
    });
    const draftKey = "test:workspace-context-only";
    useDraftStore.getState().clearDraftInput({ draftKey });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
      attachmentScopeKeys: [scopeKey],
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ text: "", attachments: [contextAttachment] }),
    );
    expect(reserved).toHaveLength(1);
    expect(useDraftStore.getState().drafts[draftKey]).toEqual(
      expect.objectContaining({
        lifecycle: "sent",
        submissionCheckpointId: reserved[0]?.id,
      }),
    );
  });

  it("does not dispatch a context-only snapshot after its workspace context is replaced", async () => {
    const preparation = createDeferred<void>();
    const onPut = vi.fn();
    const recoveryStore = createRecoveryStore({ putGate: preparation.promise, onPut });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const scopeKey = "test:workspace-context-replaced";
    const originalContext = {
      kind: "chat_history" as const,
      id: "original-history",
      attachment: {
        type: "text" as const,
        mimeType: "text/plain",
        contextKind: "chat_history" as const,
        title: "Original chat history",
        text: "The original context",
      },
      source: { serverId: "server", agentId: "agent-a" },
    } satisfies ChatHistoryContextAttachment;
    const replacementContext: ChatHistoryContextAttachment = {
      ...originalContext,
      id: "replacement-history",
      attachment: { ...originalContext.attachment, text: "The newer context" },
    };
    useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
      scopeKey,
      attachments: [originalContext],
    });
    const draftKey = "test:workspace-context-replaced";
    useDraftStore.getState().clearDraftInput({ draftKey });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
      attachmentScopeKeys: [scopeKey],
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onPut.mock.calls.length === 1);
    act(() => {
      useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
        scopeKey,
        attachments: [replacementContext],
      });
    });
    await act(async () => preparation.resolve());
    await settleReact();

    expect(onSubmit).not.toHaveBeenCalled();
    expect(useDraftStore.getState().drafts[draftKey]?.lifecycle).toBe("active");
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    await expect(recoveryStore.list()).resolves.toEqual([]);
  });

  it("does not dispatch after a workspace browser screenshot is replaced during durable preflight", async () => {
    const preparation = createDeferred<void>();
    const onPut = vi.fn();
    const recoveryStore = createRecoveryStore({ putGate: preparation.promise, onPut });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const attachmentStore = createAttachmentStoreForPaste();
    __setAttachmentStoreForTests(attachmentStore.store);
    const originalScreenshot = await attachmentStore.store.save({
      mimeType: "image/png",
      source: { kind: "bytes", bytes: new Uint8Array([1, 2, 3]) },
    });
    const replacementScreenshot = await attachmentStore.store.save({
      mimeType: "image/png",
      source: { kind: "bytes", bytes: new Uint8Array([4, 5, 6]) },
    });
    const scopeKey = "test:workspace-browser-screenshot-replaced";
    const originalBrowserElement = {
      kind: "browser_element" as const,
      attachment: {
        url: "https://example.test/original",
        selector: "#original",
        tag: "BUTTON",
        text: "Original browser element",
        outerHTML: '<button id="original">Original</button>',
        computedStyles: {},
        boundingRect: { x: 0, y: 0, width: 1, height: 1 },
        reactSource: null,
        parentChain: [],
        children: [],
        screenshot: originalScreenshot,
        formatted: "Original browser element",
      },
    } satisfies WorkspaceComposerAttachment;
    const replacementBrowserElement: WorkspaceComposerAttachment = {
      ...originalBrowserElement,
      attachment: {
        ...originalBrowserElement.attachment,
        url: "https://example.test/replacement",
        screenshot: replacementScreenshot,
      },
    };
    useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
      scopeKey,
      attachments: [originalBrowserElement],
    });
    const draftKey = "test:workspace-browser-screenshot-replaced";
    useDraftStore.getState().clearDraftInput({ draftKey });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
      attachmentScopeKeys: [scopeKey],
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onPut.mock.calls.length === 1);
    act(() => {
      useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
        scopeKey,
        attachments: [replacementBrowserElement],
      });
    });
    await act(async () => preparation.resolve());
    await settleReact();

    expect(onSubmit).not.toHaveBeenCalled();
    expect(useDraftStore.getState().drafts[draftKey]?.lifecycle).toBe("active");
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    await expect(recoveryStore.list()).resolves.toEqual([]);
  });

  it("restores and binds a queued checkpoint without claiming or dispatching it", async () => {
    const checkpointId = "restore-without-dispatch";
    const providerSwitch = {
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: { reasoning: "high" },
    };
    const record = createSubmissionRecoveryRecord({
      id: checkpointId,
      clientMessageId: checkpointId,
      now: 100,
      submission: {
        kind: "agent_message",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "workspace",
        draftId: null,
        cwd: "/repo",
        text: "queued draft",
        attachments: [],
      },
      originalDraft: {
        ownerKey: "server:agent-a",
        text: "queued draft",
        attachments: [],
        selection: { start: 12, end: 12 },
      },
      providerSwitch,
    });
    const onClaim = vi.fn();
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: () => {},
      onClaim,
      initialRecords: [record],
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:restore-known-checkpoint";
    useDraftStore.getState().saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 1,
    );

    const pill = composer.container.querySelector(
      '[data-testid="composer-submission-needs-review"]',
    );
    if (!(pill instanceof HTMLElement)) throw new Error("Recovery pill not found");
    act(() => inspectRecoveryPill(pill));
    await settleReact();
    const restore = document.querySelector('[aria-label="Restore original draft snapshot"]');
    if (!(restore instanceof HTMLElement)) throw new Error("Restore checkpoint button not found");
    act(() => restore.click());
    await waitForReact(
      () => useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId === checkpointId,
    );

    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: "queued draft",
      attachments: [],
    });
    expect(captureStagedProviderSwitch("server", "agent-a")?.snapshot).toEqual(providerSwitch);
    expect(onClaim).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    await syncDraftPersistenceSnapshot();
    act(() => submitButton(composer.container).click());
    await settleReact();
    expect(onClaim).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    const discard = document.querySelector('[aria-label="Discard submission checkpoint"]');
    if (!(discard instanceof HTMLElement)) throw new Error("Discard checkpoint button not found");
    act(() => discard.click());
    await settleReact();
    await waitForReact(
      () => useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId === undefined,
    );
    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 0,
    );
    await expect(recoveryStore.get(checkpointId)).resolves.toMatchObject({
      state: "retired",
      retirementReason: "discard-inspected",
    });
    useStagedProviderSwitchStore.getState().clear("server", "agent-a");
    useDraftStore.getState().clearDraftInput({ draftKey });
  });

  it("keeps a bound draft when a stale discard loses to a late accepted outcome", async () => {
    const checkpointId = "stale-discard-late-ack";
    const acceptedLease: SubmissionRecoveryLease = {
      ownerId: "other-tab",
      fence: "late-ack-fence",
      expiresAt: Date.now() + 60_000,
    };
    const queued: SubmissionRecoveryRecord = {
      ...createSubmissionRecoveryRecord({
        id: checkpointId,
        clientMessageId: checkpointId,
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text: "retain the accepted provenance",
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text: "retain the accepted provenance",
          attachments: [],
          selection: { start: 29, end: 29 },
        },
      }),
      revision: 3,
    };
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: () => {},
      initialRecords: [queued],
      onDiscardInspected: (record) => ({
        ...record,
        revision: record.revision + 1,
        state: "settled",
        lease: null,
        dispatchLease: acceptedLease,
        acceptedAt: 200,
        updatedAt: 200,
        errorMessage: undefined,
      }),
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:stale-discard-late-ack";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "retain the accepted provenance", attachments: [] },
    });
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: useDraftStore.getState().getDraftRevision(draftKey),
      submissionCheckpointId: checkpointId,
    });
    if (!bound) throw new Error("Expected a bound queued checkpoint");
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: vi.fn(async () => undefined),
    });
    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 1,
    );

    const pill = composer.container.querySelector(
      '[data-testid="composer-submission-needs-review"]',
    );
    if (!(pill instanceof HTMLElement)) throw new Error("Recovery pill not found");
    act(() => inspectRecoveryPill(pill));
    await settleReact();
    const discard = document.querySelector('[aria-label="Discard submission checkpoint"]');
    if (!(discard instanceof HTMLElement)) throw new Error("Discard checkpoint button not found");
    act(() => discard.click());
    await settleReact();
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.textContent?.includes("previous submission changed") ?? false,
    );

    // The atomic recovery comparison wins before the draft CAS. A stale tab
    // must not detach the source that is now tied to accepted provenance.
    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      submissionCheckpointId: checkpointId,
    });
    await expect(recoveryStore.get(checkpointId)).resolves.toMatchObject({
      state: "settled",
      acceptedAt: 200,
    });
  });

  it("starts a fresh chat draft, survives remount, and lets a late acceptance leave it untouched", async () => {
    const checkpointId = "timeout-start-fresh";
    const dispatchLease: SubmissionRecoveryLease = {
      ownerId: "lost-window",
      fence: "timeout-fence",
      expiresAt: Date.now() - 1,
    };
    const uncertain: SubmissionRecoveryRecord = {
      ...createSubmissionRecoveryRecord({
        id: checkpointId,
        clientMessageId: checkpointId,
        draftOccurrenceKey: "occurrence-timeout",
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text: "uncertain send",
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text: "uncertain send",
          attachments: [],
          selection: { start: 14, end: 14 },
        },
      }),
      revision: 3,
      state: "needs_review",
      lease: null,
      dispatchLease,
      errorMessage: "Connection timed out",
    };
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: () => {},
      initialRecords: [uncertain],
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    const draftKey = "test:timeout-start-fresh";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "uncertain send", attachments: [] } });
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: useDraftStore.getState().getDraftRevision(draftKey),
      submissionCheckpointId: checkpointId,
    });
    if (!bound?.draftOccurrenceKey) throw new Error("Expected a bound uncertain draft");
    const previousOccurrence = bound.draftOccurrenceKey;
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent ===
        "uncertain send",
    );
    const pill = composer.container.querySelector(
      '[data-testid="composer-submission-needs-review"]',
    );
    if (!(pill instanceof HTMLElement)) throw new Error("Recovery pill not found");
    act(() => inspectRecoveryPill(pill));
    await settleReact();
    await syncDraftPersistenceSnapshot();
    await settleReact();
    const startFresh = [...document.querySelectorAll<HTMLElement>('[role="button"],button')].find(
      (button) => button.textContent === "Start a fresh draft",
    );
    if (!(startFresh instanceof HTMLElement)) throw new Error("Start fresh button not found");
    act(() => startFresh.click());
    await waitForReact(
      () =>
        composer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent === "",
    );
    await waitForReact(
      () =>
        Boolean(useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey) &&
        useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey !== previousOccurrence &&
        useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId === undefined,
    );
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: "",
      attachments: [],
    });
    await expect(recoveryStore.get(checkpointId)).resolves.toMatchObject({
      state: "needs_review",
      dispatchLease,
      errorMessage: "Connection timed out",
    });
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-history"]'),
    ).toHaveLength(1);
    expect(onSubmit).not.toHaveBeenCalled();
    const freshOccurrence = useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey;

    disposeComposer(composer);
    const reloaded = mountComposer();
    reloaded.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        reloaded.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent === "",
    );
    expect(useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey).toBe(freshOccurrence);
    // The large reminder is gone; the exact attempt stays in quiet history.
    expect(
      reloaded.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);
    const history = reloaded.container.querySelector('[data-testid="composer-submission-history"]');
    if (!(history instanceof HTMLElement)) throw new Error("Previous submissions action not found");
    act(() => history.click());
    await settleReact();
    const historySheet = document.querySelector(
      '[data-testid="composer-submission-history-sheet"]',
    );
    expect(historySheet).not.toBeNull();
    const previous = [...document.querySelectorAll<HTMLElement>('[role="button"],button')].find(
      (button) => button.getAttribute("aria-label")?.startsWith("Inspect previous submission"),
    );
    if (!(previous instanceof HTMLElement)) throw new Error("Previous submission row not found");
    act(() => previous.click());
    await settleReact();
    expect(
      document.querySelector('[data-testid="composer-submission-recovery-preview"]')?.textContent,
    ).toBe("uncertain send");
    const close = document.querySelector('[aria-label="Close"]');
    if (close instanceof HTMLElement) act(() => close.click());
    await settleReact();

    await recoveryStore.markSettledFromReceipt({
      id: uncertain.id,
      clientMessageId: uncertain.clientMessageId,
      draftOccurrenceKey: uncertain.draftOccurrenceKey,
      acceptanceLevel: "delivery-completed",
      now: 300,
    });
    await settleReact();
    expect(useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey).toBe(freshOccurrence);
    expect(reloaded.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent).toBe(
      "",
    );
    expect(onSubmit).not.toHaveBeenCalled();
    await expect(recoveryStore.get(checkpointId)).resolves.toMatchObject({
      state: "settled",
      acceptedAt: 300,
      acceptanceLevel: "delivery-completed",
    });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
  });

  it("keeps a recovery checkpoint inspectable in fullscreen without exposing ordinary attachments", async () => {
    const checkpointId = "fullscreen-recovery-checkpoint";
    const record: SubmissionRecoveryRecord = {
      ...createSubmissionRecoveryRecord({
        id: checkpointId,
        clientMessageId: "fullscreen-recovery-wire-id",
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text: "inspect this checkpoint in fullscreen",
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text: "inspect this checkpoint in fullscreen",
          attachments: [],
          selection: { start: 37, end: 37 },
        },
      }),
      state: "needs_review",
      errorMessage: "The prior submission needs review.",
    };
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: () => {},
        initialRecords: [record],
      }),
    );
    const ordinaryAttachment: UserComposerAttachment = {
      kind: "file",
      attachment: {
        type: "uploaded_file",
        id: "ordinary-fullscreen-file",
        fileName: "ordinary.txt",
        mimeType: "text/plain",
        size: 1,
        path: "/uploads/ordinary.txt",
      },
    };
    const editingSession = new ComposerEditingSession();
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource("ordinary editor text"),
      attachmentSource: createAttachmentSource([ordinaryAttachment]),
      editingSession,
      onSubmit: vi.fn(async () => undefined),
    });
    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 1,
    );
    expect(
      composer.container.querySelectorAll('[data-testid="composer-file-attachment-pill"]'),
    ).toHaveLength(1);

    act(() => editingSession.setFullscreen(true));
    await waitForReact(
      () => composer.container.querySelector('[data-testid="composer-fullscreen"]') !== null,
    );

    expect(
      composer.container.querySelectorAll(
        '[data-testid="composer-fullscreen-submission-recovery-tray"]',
      ),
    ).toHaveLength(1);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(1);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-file-attachment-pill"]'),
    ).toHaveLength(0);

    const recoveryPill = composer.container.querySelector(
      '[data-testid="composer-submission-needs-review"] button',
    );
    if (!(recoveryPill instanceof HTMLElement))
      throw new Error("Fullscreen recovery pill not found");
    act(() => recoveryPill.click());
    await waitForReact(
      () => document.querySelector('[data-testid="composer-submission-recovery-sheet"]') !== null,
    );
    expect(
      document.querySelector('[data-testid="composer-submission-recovery-preview"]')?.textContent,
    ).toContain("inspect this checkpoint in fullscreen");
  });

  it("keeps fullscreen open for the synchronous recovery-checkpoint send block", async () => {
    const checkpointId = "fullscreen-blocked-recovery-checkpoint";
    const draftKey = "test:fullscreen-blocked-recovery-checkpoint";
    const record: SubmissionRecoveryRecord = {
      ...createSubmissionRecoveryRecord({
        id: checkpointId,
        clientMessageId: "fullscreen-blocked-recovery-wire-id",
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text: "retain fullscreen while blocked",
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text: "retain fullscreen while blocked",
          attachments: [],
          selection: { start: 5, end: 5 },
        },
      }),
      state: "needs_review",
      errorMessage: "This retained checkpoint needs review.",
    };
    const onPut = vi.fn();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut, initialRecords: [record] }),
    );
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "retain fullscreen while blocked", attachments: [] },
    });
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!snapshot) throw new Error("Expected active draft snapshot");
    const bound = useDraftStore.getState().bindDraftSubmissionCheckpoint({
      draftKey,
      expectedVersion: snapshot.version,
      submissionCheckpointId: checkpointId,
    });
    if (!bound) throw new Error("Expected recovery binding");

    const editingSession = new ComposerEditingSession();
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    try {
      composer.render({
        agentId: "agent-a",
        persistedDraftKey: draftKey,
        source: createTextSource(""),
        onSubmit,
        editingSession,
      });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      act(() => editingSession.setFullscreen(true));
      await waitForReact(
        () => composer.container.querySelector('[data-testid="composer-fullscreen"]') !== null,
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(
        () =>
          composer.container.querySelector('[data-testid="composer-fullscreen"]') !== null &&
          composer.container
            .querySelector('[role="alert"]')
            ?.textContent?.includes("linked to a recovery checkpoint") === true,
      );

      expect(onPut).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      useDraftStore.getState().clearDraftInput({ draftKey });
    }
  });

  it("does not restore fullscreen for an asynchronous durable-preflight failure", async () => {
    const reservation = createDeferred<void>();
    const onPut = vi.fn();
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: reservation.promise, onPut }),
    );
    const editingSession = new ComposerEditingSession();
    const source = createTextSource("ordinary durable failure");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    const expectedError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      composer.render({ agentId: "agent-a", source, onSubmit, editingSession });
      await waitForReact(
        () =>
          composer.container
            .querySelector('[data-testid="composer-root"]')
            ?.getAttribute("data-submission-recovery-state") === "ready",
      );
      act(() => editingSession.setFullscreen(true));
      await waitForReact(
        () => composer.container.querySelector('[data-testid="composer-fullscreen"]') !== null,
      );

      act(() => submitButton(composer.container).click());
      await waitForReact(() => onPut.mock.calls.length === 1);
      expect(composer.container.querySelector('[data-testid="composer-fullscreen"]')).toBeNull();

      await act(async () => reservation.reject(new Error("durable reservation unavailable")));
      await waitForReact(
        () =>
          composer.container
            .querySelector('[role="alert"]')
            ?.textContent?.includes("durable reservation unavailable") === true,
      );
      expect(composer.container.querySelector('[data-testid="composer-fullscreen"]')).toBeNull();
      expect(onSubmit).not.toHaveBeenCalled();
    } finally {
      expectedError.mockRestore();
    }
  });

  it("does not expose a checkpoint from a different composer scope", async () => {
    const checkpointId = "restore-wrong-workspace";
    const record = createSubmissionRecoveryRecord({
      id: checkpointId,
      clientMessageId: checkpointId,
      now: 100,
      submission: {
        kind: "agent_message",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "other-workspace",
        draftId: null,
        cwd: "/repo",
        text: "wrong owner draft",
        attachments: [],
      },
      originalDraft: {
        ownerKey: "server:agent-a",
        text: "wrong owner draft",
        attachments: [],
        selection: { start: 17, end: 17 },
      },
    });
    const onClaim = vi.fn();
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: () => {},
      onClaim,
      initialRecords: [record],
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:restore-wrong-scope";
    useDraftStore.getState().saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();

    // Owner-scoped inspection does not surface another workspace's history.
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({ text: "", attachments: [] });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    expect(onClaim).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    await expect(recoveryStore.get(checkpointId)).resolves.toEqual(record);
  });

  it("keeps a restored uncertain attempt bound when its persistence flush fails", async () => {
    const checkpointId = "restore-flush-failure";
    const restoredAttachment: UserComposerAttachment = {
      kind: "workspace_file",
      path: "restored-context.md",
      selection: { kind: "whole_file" },
    };
    const record = createSubmissionRecoveryRecord({
      id: checkpointId,
      clientMessageId: checkpointId,
      now: 100,
      submission: {
        kind: "agent_message",
        serverId: "server",
        agentId: "agent-a",
        workspaceId: "workspace",
        draftId: null,
        cwd: "/repo",
        text: "restored uncertain draft",
        attachments: [restoredAttachment],
      },
      originalDraft: {
        ownerKey: "server:agent-a",
        text: "restored uncertain draft",
        attachments: [restoredAttachment],
        selection: { start: 22, end: 22 },
      },
    });
    const onClaim = vi.fn();
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: () => {},
      onClaim,
      initialRecords: [record],
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:restore-flush-failure";
    useDraftStore.getState().saveDraftInput({ draftKey, draft: { text: "", attachments: [] } });
    const observedRestoredRecords: Array<{ submissionCheckpointId?: string }> = [];
    const unsubscribe = useDraftStore.subscribe((state) => {
      const draft = state.drafts[draftKey];
      if (draft?.input.text === record.originalDraft.text) {
        observedRestoredRecords.push({ submissionCheckpointId: draft.submissionCheckpointId });
      }
    });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 1,
    );
    flushDraftPersistStorageOrThrowMock.mockRejectedValueOnce(
      new Error("restored draft flush failed"),
    );
    const expectedWarning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const pill = composer.container.querySelector(
        '[data-testid="composer-submission-needs-review"]',
      );
      if (!(pill instanceof HTMLElement)) throw new Error("Recovery pill not found");
      act(() => inspectRecoveryPill(pill));
      await settleReact();
      const restore = document.querySelector('[aria-label="Restore original draft snapshot"]');
      if (!(restore instanceof HTMLElement)) throw new Error("Restore checkpoint button not found");
      act(() => restore.click());
      await waitForReact(
        () => useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId === checkpointId,
      );
      await waitForReact(() => expectedWarning.mock.calls.length > 0);
      await settleReact();

      expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
        text: record.originalDraft.text,
        attachments: [restoredAttachment],
      });
      expect(observedRestoredRecords).not.toHaveLength(0);
      expect(observedRestoredRecords).toEqual(
        expect.arrayContaining([{ submissionCheckpointId: checkpointId }]),
      );
      expect(
        observedRestoredRecords.every((draft) => draft.submissionCheckpointId === checkpointId),
      ).toBe(true);

      // No edit happened after Restore. The explicit ID therefore continues
      // to block a send even though the explicit flush reported an error.
      act(() => submitButton(composer.container).click());
      await settleReact();
      expect(onClaim).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();

      // A failed flush can still have written the atomic record before it
      // reports failure. Simulate that partial-write reload: it remains bound
      // and inspectable rather than exposing restored bytes as a new draft.
      const partiallyPersisted = useDraftStore.getState().drafts[draftKey];
      if (!partiallyPersisted) throw new Error("Expected restored draft record");
      disposeComposer(composer);
      useDraftStore.setState({ drafts: { [draftKey]: partiallyPersisted } });
      const reloadedSubmit = vi.fn(async () => undefined);
      const reloadedComposer = mountComposer();
      reloadedComposer.render({
        agentId: "agent-a",
        source: createTextSource(""),
        persistedDraftKey: draftKey,
        onSubmit: reloadedSubmit,
      });
      await settleReact();
      act(() => submitButton(reloadedComposer.container).click());
      await settleReact();
      expect(onClaim).not.toHaveBeenCalled();
      expect(reloadedSubmit).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      expectedWarning.mockRestore();
    }
  });

  it("does not dispatch when the durable checkpoint binding cannot be flushed", async () => {
    const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:checkpoint-binding-flush-failure";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "wait for durable binding", attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();
    flushDraftPersistStorageOrThrowMock.mockRejectedValueOnce(
      new Error("checkpoint storage unavailable"),
    );

    act(() => submitButton(composer.container).click());
    await settleReact();

    expect(onSubmit).not.toHaveBeenCalled();
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    await expect(recoveryStore.list()).resolves.toEqual([]);
  });

  it("does not dispatch a prepared snapshot after text changes away and back before publication", async () => {
    const preparation = createDeferred<void>();
    const onPut = vi.fn();
    const recoveryStore = createRecoveryStore({ putGate: preparation.promise, onPut });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const text = "prepare this snapshot";
    const draftKey = "test:stale-preparation-after-away-and-back";
    useDraftStore.getState().saveDraftInput({ draftKey, draft: { text, attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onPut.mock.calls.length === 1);
    act(() => {
      useDraftStore.getState().saveDraftInput({
        draftKey,
        draft: { text: `${text} edited`, attachments: [] },
      });
    });
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(`${text} edited`);
    act(() => {
      useDraftStore.getState().saveDraftInput({ draftKey, draft: { text, attachments: [] } });
    });
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(text);

    await act(async () => preparation.resolve());
    await settleReact();

    expect(onSubmit).not.toHaveBeenCalled();
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({ text, attachments: [] });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    await expect(recoveryStore.list()).resolves.toEqual([]);
  });

  it("does not dispatch a prepared snapshot after a newer attachment is saved", async () => {
    const preparation = createDeferred<void>();
    const onPut = vi.fn();
    const recoveryStore = createRecoveryStore({ putGate: preparation.promise, onPut });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const text = "prepare attachment snapshot";
    const draftKey = "test:stale-preparation-after-newer-attachment";
    const newerAttachment: UserComposerAttachment = {
      kind: "workspace_file",
      path: "newer-context.md",
      selection: { kind: "whole_file" },
    };
    useDraftStore.getState().saveDraftInput({ draftKey, draft: { text, attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onPut.mock.calls.length === 1);
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text, attachments: [newerAttachment] } });

    await act(async () => preparation.resolve());
    await settleReact();

    expect(onSubmit).not.toHaveBeenCalled();
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text,
      attachments: [newerAttachment],
    });
    await expect(recoveryStore.list()).resolves.toEqual([]);
  });

  it("does not dispatch after a draft edit lands between claim and dispatch", async () => {
    const draftKey = "test:stale-after-claim-before-dispatch";
    const initialText = "claim this draft";
    const nextText = "new draft after claim";
    const applyPostClaimDraftEdit = () => {
      useDraftStore
        .getState()
        .saveDraftInput({ draftKey, draft: { text: nextText, attachments: [] } });
    };
    const onClaim = vi.fn(() => {
      // The claim result reaches bind through two promise reactions. Queue
      // three turns so this edit follows bindAndClaimRecovery's final guard
      // but precedes the caller's dispatch continuation.
      queueMicrotaskTurns(3, applyPostClaimDraftEdit);
    });
    const recoveryStore = createRecoveryStore({
      putGate: Promise.resolve(),
      onPut: () => {},
      onClaim,
    });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: initialText, attachments: [] } });
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onClaim.mock.calls.length === 1);
    await settleReact();

    expect(onSubmit).not.toHaveBeenCalled();
    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: nextText,
      attachments: [],
    });
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    await expect(recoveryStore.list()).resolves.toEqual([
      expect.objectContaining({ state: "retired", retirementReason: "pre-write" }),
    ]);
  });

  it("does not clear a newer draft when an earlier submission acknowledges late", async () => {
    const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    const draftKey = "test:late-ack-preserves-newer-draft";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "first submission", attachments: [] } });
    const acknowledgement = createDeferred<void>();
    const onSubmit = vi.fn(() => acknowledgement.promise);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await settleReact();

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);
    const newerAttachment: UserComposerAttachment = {
      kind: "workspace_file",
      path: "newer-draft.md",
      selection: { kind: "whole_file" },
    };
    await replaceInputText(composer.container, "newer typed draft");
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "newer typed draft", attachments: [newerAttachment] },
    });

    await act(async () => acknowledgement.resolve());
    await settleReact();

    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: "newer typed draft",
      attachments: [newerAttachment],
    });
    expect(useDraftStore.getState().drafts[draftKey]?.lifecycle).toBe("active");
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBeUndefined();
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);
  });

  it("does not show a recovery notice for the current delayed submission", async () => {
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const draftKey = "test:current-delayed-submission-notice";
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "send without a recovery warning", attachments: [] },
    });
    const acknowledgement = createDeferred<void>();
    const onSubmit = vi.fn(() => acknowledgement.promise);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);

    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toEqual(
      expect.any(String),
    );
    expect(
      composer.container.querySelectorAll(
        '[data-testid="composer-submission-checkpoint-unresolved"]',
      ),
    ).toHaveLength(0);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(0);

    await act(async () => acknowledgement.resolve());
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");
    expect(
      composer.container.querySelectorAll(
        '[data-testid="composer-submission-checkpoint-unresolved"]',
      ),
    ).toHaveLength(0);
  });

  it("keeps a restored checkpoint visible while an earlier submission is delayed", async () => {
    const restoredCheckpointId = "restored-needs-review-checkpoint";
    const restoredRecord = {
      ...createSubmissionRecoveryRecord({
        id: restoredCheckpointId,
        clientMessageId: restoredCheckpointId,
        now: 100,
        submission: {
          kind: "agent_message",
          serverId: "server",
          agentId: "agent-a",
          workspaceId: "workspace",
          draftId: null,
          cwd: "/repo",
          text: "restored checkpoint source",
          attachments: [],
        },
        originalDraft: {
          ownerKey: "server:agent-a",
          text: "restored checkpoint source",
          attachments: [],
          selection: { start: 26, end: 26 },
        },
      }),
      state: "needs_review" as const,
      errorMessage: "The restored checkpoint needs review.",
    };
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({
        putGate: Promise.resolve(),
        onPut: () => {},
        initialRecords: [restoredRecord],
      }),
    );
    const draftKey = "test:current-delayed-submission-with-restored-checkpoint";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: "send a new message", attachments: [] } });
    const acknowledgement = createDeferred<void>();
    const onSubmit = vi.fn(() => acknowledgement.promise);
    const composer = mountComposer();
    composer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit,
    });
    await waitForReact(
      () =>
        composer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready",
    );
    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 1,
    );

    act(() => submitButton(composer.container).click());
    await waitForReact(() => onSubmit.mock.calls.length === 1);

    const executingSnapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    if (!executingSnapshot?.submissionCheckpointId) {
      throw new Error("Expected executing checkpoint binding");
    }
    act(() => {
      const detached = useDraftStore.getState().detachDraftSubmissionCheckpoint({
        draftKey,
        expectedVersion: executingSnapshot.version,
        submissionCheckpointId: executingSnapshot.submissionCheckpointId,
      });
      if (!detached) throw new Error("Expected executing checkpoint detach");
    });
    await waitForReact(
      () => useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId === undefined,
    );

    const pill = composer.container.querySelector(
      '[data-testid="composer-submission-needs-review"]',
    );
    if (!(pill instanceof HTMLElement)) throw new Error("Recovery pill not found");
    act(() => inspectRecoveryPill(pill));
    await settleReact();
    const restore = document.querySelector('[aria-label="Restore original draft snapshot"]');
    if (!(restore instanceof HTMLElement)) throw new Error("Restore checkpoint button not found");
    act(() => restore.click());
    await waitForReact(
      () =>
        useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId === restoredCheckpointId,
    );

    await waitForReact(
      () =>
        composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]')
          .length === 1,
    );

    await act(async () => acknowledgement.resolve());
    await settleReact();
    expect(useDraftStore.getState().drafts[draftKey]?.submissionCheckpointId).toBe(
      restoredCheckpointId,
    );
    expect(
      composer.container.querySelectorAll('[data-testid="composer-submission-needs-review"]'),
    ).toHaveLength(1);
  });

  it("releases a bound accepted agent message after reload without replaying it", async () => {
    const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    const originalText = "accepted before draft cleanup";
    const draftKey = "test:accepted-checkpoint-after-clear-flush-failure";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: originalText, attachments: [] } });
    const firstComposer = mountComposer();
    // Provider acceptance is authoritative. Only the subsequent local cleanup
    // barrier fails, leaving the durable checkpoint binding for the simulated
    // reload below. The accepted release's raw write is held so readiness is
    // observable while the durable CAS is still in flight.
    flushDraftPersistStorageOrThrowMock.mockResolvedValueOnce(undefined);
    flushDraftPersistStorageOrThrowMock.mockRejectedValueOnce(
      new Error("draft clear storage unavailable"),
    );
    firstComposer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: vi.fn(async () => undefined),
      runtimeSubmit: true,
    });
    await settleReact();
    const firstTextarea =
      firstComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (!(firstTextarea instanceof HTMLElement)) {
      throw new Error("composer editor not found");
    }
    await queueWithKeyboard(firstTextarea);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");
    const sentRecord = useDraftStore.getState().drafts[draftKey];
    if (!sentRecord?.submissionCheckpointId) {
      throw new Error("Expected accepted draft checkpoint binding");
    }

    // Simulate a reload which rehydrates the older draft record because the
    // accepted send's clear flush failed. The persisted checkpoint ID, rather
    // than matching bytes, remains the evidence that this draft was accepted.
    disposeComposer(firstComposer);
    const reloadedDrafts = {
      ...useDraftStore.getState().drafts,
      [draftKey]: {
        ...sentRecord,
        input: { text: originalText, attachments: [] },
        lifecycle: "active" as const,
        version: sentRecord.version + 1,
      },
    };
    act(() => {
      useDraftStore.setState({ drafts: reloadedDrafts });
    });
    const releaseGate = createDeferred<void>();
    __setDraftPersistReleaseAcceptedDraftForTests(async (input) => {
      await releaseGate.promise;
      const state = useDraftStore.getState();
      const outcome = releaseAcceptedDraftRecord({
        record: state.drafts[input.draftKey],
        expectedVersion: input.expectedVersion,
        expectedDraftOccurrenceKey: input.expectedDraftOccurrenceKey,
        expectedSubmissionCheckpointId: input.expectedSubmissionCheckpointId,
        expectedInput: input.expectedInput,
        now: Date.now(),
      });
      if (outcome.status !== "released") return { status: "changed", raw: null };
      return {
        status: "released",
        raw: JSON.stringify({
          version: DRAFT_STORE_VERSION,
          state: {
            drafts: { ...state.drafts, [input.draftKey]: outcome.record },
            createModalDraft: state.createModalDraft,
          },
        }),
        record: outcome.record,
      };
    });
    const reloadedComposer = mountComposer();
    reloadedComposer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: vi.fn(async () => undefined),
      runtimeSubmit: true,
    });
    await settleReact();
    await waitForReact(
      () =>
        reloadedComposer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "loading",
    );
    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      lifecycle: "active",
      input: { text: originalText, attachments: [] },
      submissionCheckpointId: sentRecord.submissionCheckpointId,
      draftOccurrenceKey: sentRecord.draftOccurrenceKey,
    });
    expect(
      reloadedComposer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
    ).toBe(originalText);
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);

    releaseGate.resolve();
    await settleReact();
    await waitForReact(
      () =>
        reloadedComposer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "ready" &&
        reloadedComposer.container.querySelector<HTMLElement>("[data-prompt-editor]")
          ?.textContent === "",
    );

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      lifecycle: "sent",
      input: { text: "", attachments: [] },
      submissionCheckpointId: sentRecord.submissionCheckpointId,
      draftOccurrenceKey: sentRecord.draftOccurrenceKey,
    });
    expect(
      reloadedComposer.container.querySelectorAll(
        '[data-testid="composer-submission-needs-review"]',
      ),
    ).toHaveLength(0);
    expect(
      (await recoveryStore.list()).find((record) => record.id === sentRecord.submissionCheckpointId)
        ?.state,
    ).toBe("settled");

    // The release is a fresh occurrence. Retyping sends exactly once and does
    // not reclaim the accepted attempt.
    await replaceInputText(reloadedComposer.container, originalText);
    await settleReact();
    const releasedOccurrence = sentRecord.draftOccurrenceKey;
    expect(useDraftStore.getState().drafts[draftKey]?.draftOccurrenceKey).not.toBe(
      releasedOccurrence,
    );
    const reloadedTextarea =
      reloadedComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (!(reloadedTextarea instanceof HTMLElement)) {
      throw new Error("reloaded composer editor not found");
    }
    await queueWithKeyboard(reloadedTextarea);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 2);
    useSessionStore.getState().clearSession("server");
  });

  it("retains and blocks a bound accepted agent message when its durable release fails", async () => {
    const recoveryStore = createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} });
    __setSubmissionRecoveryStoreForTests(recoveryStore);
    makeAgentRunning("agent-a");
    enableAgentMessageQueue();
    const sendAgentMessage = vi.fn(async () => undefined);
    hostRuntimeTestState.client = { sendAgentMessage };
    hostRuntimeTestState.isConnected = true;
    const originalText = "accepted before draft cleanup";
    const draftKey = "test:accepted-release-persistence-failure";
    useDraftStore
      .getState()
      .saveDraftInput({ draftKey, draft: { text: originalText, attachments: [] } });
    const firstComposer = mountComposer();
    flushDraftPersistStorageOrThrowMock.mockResolvedValueOnce(undefined);
    flushDraftPersistStorageOrThrowMock.mockRejectedValueOnce(
      new Error("draft clear storage unavailable"),
    );
    firstComposer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: vi.fn(async () => undefined),
      runtimeSubmit: true,
    });
    await settleReact();
    const firstTextarea =
      firstComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (!(firstTextarea instanceof HTMLElement)) {
      throw new Error("composer editor not found");
    }
    await queueWithKeyboard(firstTextarea);
    await waitForReact(() => sendAgentMessage.mock.calls.length === 1);
    await waitForReact(() => useDraftStore.getState().drafts[draftKey]?.lifecycle === "sent");
    const sentRecord = useDraftStore.getState().drafts[draftKey];
    if (!sentRecord?.submissionCheckpointId) {
      throw new Error("Expected accepted draft checkpoint binding");
    }
    disposeComposer(firstComposer);
    act(() => {
      useDraftStore.setState({
        drafts: {
          ...useDraftStore.getState().drafts,
          [draftKey]: {
            ...sentRecord,
            input: { text: originalText, attachments: [] },
            lifecycle: "active" as const,
            version: sentRecord.version + 1,
          },
        },
      });
    });
    __setDraftPersistReleaseAcceptedDraftForTests(async () => ({
      status: "persistence_failed",
      error: new Error("release storage unavailable"),
    }));
    const reloadedComposer = mountComposer();
    reloadedComposer.render({
      agentId: "agent-a",
      source: createTextSource(""),
      persistedDraftKey: draftKey,
      onSubmit: vi.fn(async () => undefined),
      runtimeSubmit: true,
    });
    await settleReact();
    await waitForReact(
      () =>
        reloadedComposer.container
          .querySelector('[data-testid="composer-root"]')
          ?.getAttribute("data-submission-recovery-state") === "error",
    );

    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      lifecycle: "active",
      input: { text: originalText, attachments: [] },
      submissionCheckpointId: sentRecord.submissionCheckpointId,
      draftOccurrenceKey: sentRecord.draftOccurrenceKey,
    });
    expect(
      reloadedComposer.container.querySelector<HTMLElement>("[data-prompt-editor]")?.textContent,
    ).toBe(originalText);
    expect(
      reloadedComposer.container.querySelectorAll(
        '[data-testid="composer-submission-needs-review"]',
      ),
    ).toHaveLength(1);
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    const reloadedTextarea =
      reloadedComposer.container.querySelector<HTMLElement>("[data-prompt-editor]");
    if (reloadedTextarea instanceof HTMLElement) {
      await queueWithKeyboard(reloadedTextarea);
    }
    await settleReact();
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    useSessionStore.getState().clearSession("server");
  });

  it("keeps a successful file upload singular when its draft-reference flush fails", async () => {
    const uploadFile = vi.fn(async () => ({
      requestId: "upload-1",
      file: {
        type: "uploaded_file" as const,
        id: "uploaded-1",
        fileName: "notes.txt",
        mimeType: "text/plain",
        size: 5,
        path: "/uploads/notes.txt",
      },
      error: null,
    }));
    hostRuntimeTestState.client = {
      isConnected: true,
      uploadFile,
      subscribeRawMessages: () => () => undefined,
      subscribeConnectionStatus: () => () => undefined,
      on: () => () => undefined,
    };
    hostRuntimeTestState.isConnected = true;
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const source = createTextSource("");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({ agentId: "agent-a", source, onSubmit });
    await settleReact();

    flushDraftPersistStorageOrThrowMock.mockRejectedValueOnce(
      new Error("draft reference flush failed"),
    );
    const paste = pasteFile(
      composer.container,
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    );
    expect(paste.defaultPrevented).toBe(true);
    await waitFor(
      () =>
        uploadFile.mock.calls.length === 1 &&
        composer.container.querySelectorAll('[data-testid="composer-file-attachment-pill"]')
          .length === 1,
    );
    await settleReact();

    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(
      composer.container.querySelectorAll('[data-testid="composer-file-attachment-pill"]'),
    ).toHaveLength(1);

    // Sending retries only the pending draft-reference barrier. It neither
    // uploads the source file again nor appends a second attachment.
    act(() => submitButton(composer.container).click());
    await settleReact();
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "",
        attachments: [
          {
            kind: "file",
            attachment: expect.objectContaining({ id: "uploaded-1", fileName: "notes.txt" }),
          },
        ],
      }),
    );
  });

  it("keeps a successful pasted-text blob singular when its draft-reference flush fails", async () => {
    const attachmentStore = createAttachmentStoreForPaste();
    __setAttachmentStoreForTests(attachmentStore.store);
    __setSubmissionRecoveryStoreForTests(
      createRecoveryStore({ putGate: Promise.resolve(), onPut: () => {} }),
    );
    const source = createTextSource("");
    const onSubmit = vi.fn(async () => undefined);
    const composer = mountComposer();
    composer.render({ agentId: "agent-a", source, onSubmit });
    await settleReact();

    flushDraftPersistStorageOrThrowMock.mockRejectedValueOnce(
      new Error("draft reference flush failed"),
    );
    const exactText = "x".repeat(8_000);
    const paste = pasteText(composer.container, exactText);
    expect(paste.defaultPrevented).toBe(true);
    await waitForReact(
      () =>
        attachmentStore.saved.length === 1 &&
        composer.container.querySelectorAll('[data-testid="composer-pasted-text-attachment-pill"]')
          .length === 1,
    );
    await settleReact();

    expect(attachmentStore.saved).toHaveLength(1);
    expect(attachmentStore.saved[0]?.source).toMatchObject({ kind: "bytes" });
    expect(
      composer.container.querySelectorAll('[data-testid="composer-pasted-text-attachment-pill"]'),
    ).toHaveLength(1);

    act(() => submitButton(composer.container).click());
    await settleReact();
    expect(attachmentStore.saved).toHaveLength(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "",
        attachments: [
          expect.objectContaining({
            kind: "pasted_text",
            codePointCount: 8_000,
            logicalLineCount: 1,
          }),
        ],
      }),
    );
  });
});
