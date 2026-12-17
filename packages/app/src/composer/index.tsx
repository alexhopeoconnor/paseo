import {
  useAcceptedDraftCleanup,
  useSubmissionRecovery,
  type RecoveryInspectionState,
} from "@/composer/submission/use-recovery";
import {
  releaseComposerSubmissionOwnerLock,
  releaseSupersededComposerSubmissionLocks,
} from "./submission/owner-locks";
import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "./editing-session";
import type { ComposerTextSource } from "./text-source";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DraftSubmissionBinding } from "./draft/input-draft";
import type { ComposerSubmissionOwnerLock } from "./submission/owner-locks";
import type { DraftSubmissionSnapshot } from "@/stores/draft-store";
import { createStore, type StoreApi } from "zustand/vanilla";
import { useStore } from "zustand";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  beginStagedProviderSwitch,
  clearStagedProviderSwitch,
  endStagedProviderSwitch,
  captureStagedProviderSwitch,
  isStagedProviderSwitchInFlight,
  settleCommittedProviderSwitch,
  settleStagedProviderSwitch,
  useFailedStartupSettings,
  useIsStagedProviderSwitchInFlight,
  useStagedProviderSwitch,
  useStagedProviderSwitchStore,
  type StagedProviderSwitch,
} from "@/composer/provider-switch";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { resolveProviderLabel } from "@/utils/provider-definitions";
import {
  View,
  Text,
  StyleSheet as RNStyleSheet,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import type { TFunction } from "i18next";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  useSyncExternalStore,
  useImperativeHandle,
  memo,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { COMPACT_CONTENT_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import {
  controlSizingForLayout,
  TOOLBAR_CONTROL_GAP,
  TOOLBAR_DISC_GLYPH_SIZES,
  TOOLBAR_DISC_SIZE,
  TOOLBAR_RINGS,
  toolbarGlyphsFor,
  toolbarGlyphTone,
  type ToolbarGlyph,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { usePanelStore, type MobilePanelView } from "@/stores/panel-store";
import { hasSoftwareKeyboard } from "@/keyboard";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useShallow } from "zustand/shallow";
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import Square from "lucide-react-native/icons/square";
import AudioLines from "lucide-react-native/icons/audio-lines";
import CircleDot from "lucide-react-native/icons/circle-dot";
import FileText from "lucide-react-native/icons/file-text";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import ImageIcon from "lucide-react-native/icons/image";
import ClipboardPaste from "lucide-react-native/icons/clipboard-paste";
import Paperclip from "lucide-react-native/icons/paperclip";
import * as Clipboard from "expo-clipboard";
import { FOOTER_HEIGHT } from "@/constants/layout";
import {
  AgentControls,
  DraftAgentControls,
  type DraftAgentControlsProps,
} from "@/composer/agent-controls";
import { ContextWindowMeter } from "@/components/context-window-meter";
import { useImageAttachmentPicker } from "@/hooks/use-image-attachment-picker";
import {
  selectAgentOptimisticSteerContext,
  selectAgentSentMessages,
  selectAgentTurnPresentation,
  useSessionStore,
} from "@/stores/session-store";
import { useFilePicker } from "@/hooks/use-file-picker";
import { useFileDrop } from "@/components/file-drop/use-file-drop";
import type { DroppedItem } from "@/components/file-drop/types";
import {
  MessageInput,
  type AttachmentMenuItem,
  type ComposerKeyPressEvent,
  type MessageInputRef,
  type WebClipboardPasteEvent,
} from "./input/input";
import type {
  ComposerSubmissionPresentationController,
  ImageAttachment,
  MessagePayload,
  TextReplacement,
} from "./types";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { DraftCommandTarget } from "@/agent-commands";
import { persistClipboardImageFiles } from "@/utils/image-attachments-from-files";
import { normalizePickedImageAssets } from "@/hooks/image-attachment-picker";
import { focusWithRetries } from "@/utils/web-focus";
import {
  cancelComposerAgent,
  dispatchComposerAgentMessage,
  enqueueComposerAgentMessage,
  isUnknownComposerQueueOutcome,
  openComposerAttachment,
  pickAndPersistImages,
  removeComposerAttachmentAtIndex,
  resolveOptimisticSteerTurnId,
  toggleForgeAttachmentFromPicker,
  uploadFileAttachmentBatch,
  type AttachmentPersister,
  type FileUploadBatchFailure,
} from "@/composer/actions";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useToast } from "@/contexts/toast-context";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/keyboard";
import { AutocompletePopover } from "@/components/ui/autocomplete-popover";
import type { AutocompleteOption } from "@/components/ui/autocomplete";
import { useAgentAutocomplete } from "@/hooks/use-agent-autocomplete";
import {
  type PluginClientSlashCommand,
  usePluginClientSlashCommands,
} from "@/plugins/client-slash-commands";
import {
  executePluginClientSlashCommand,
  resolvePluginClientSlashCommand,
} from "@/plugins/client-slash-commands/model";
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import {
  encodeAttachmentsForSend,
  persistAttachmentFromBlob,
  persistAttachmentFromDataUrl,
  persistAttachmentFromFileUri,
} from "@/attachments/service";
import { resolveAgentControlsMode } from "@/composer/agent-controls/mode";
import { resolveComposerInputMode, type ComposerInputMode } from "@/composer/input-mode";
import { useIsInputLive } from "./input/use-input-live";
import type { MessageInputKeyboardActionKind } from "./input/state";
import { resolveActiveSendBehavior, resolveStagedProviderSwitchSubmission } from "./input/state";
import type { ActionDeclined, ActionInvocation } from "@/actions";
import { submitAgentInput } from "@/composer/submit";
import { clipboardFileToSelectedFile } from "@/composer/clipboard-classifier";
import { persistPastedTextAttachment } from "@/composer/pasted-text-attachment";
import { PastedTextSheet, type PastedTextInspectorTarget } from "@/composer/pasted-text-sheet";
import {
  SubmissionRecoveryHistorySheet,
  SubmissionRecoverySheet,
} from "@/composer/submission/recovery-sheet";
import {
  prepareComposerSendPayload,
  resolveComposerAttachmentSubmitFormat,
  splitComposerAttachmentsForSubmit,
  type PreparedComposerSendPayload,
} from "@/composer/attachments/submit";
import {
  claimPreparedComposerSubmission,
  discardPreparedComposerSubmission,
  markComposerSubmissionNeedsReview,
  retireUnwrittenSubmission,
  markComposerSubmissionSettled,
  prepareComposerSubmissionRecovery,
  resolveComposerSubmissionIdentity,
  type PreparedComposerSubmissionRecovery,
} from "@/composer/submission/recovery";
import { flushDraftPersistStorageOrThrow, useDraftStore } from "@/stores/draft-store";
import {
  getSubmissionRecoveryStore,
  getSubmissionRecoveryInspectionState,
  SubmissionRecoveryDatabaseBlockedError,
  type SubmissionRecoveryRecord,
} from "@/stores/workspace-draft-submission-recovery";
import {
  createPendingProviderSwitchItem,
  createUserMessage,
  generateMessageId,
  isUnreconciledLocalUserMessage,
  type ProviderSwitchItem,
} from "@/types/stream";
import { ComposerRecall } from "@/composer/recall";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import {
  findMessageSubmissionPresentation,
  hasCurrentMessageSubmissionPresentation,
  type MessageSubmissionPresentation,
  type MessageSubmissionPromotionOutcome,
} from "@/composer/submission/model";
import {
  ComposerKeyboardScopeProvider,
  useComposerKeyboardActions,
  useComposerKeyboardScope,
} from "@/composer/keyboard-scope";
import { usePaneHost } from "@/panels/pane-context";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import { OverlayDismissalScope, useDismissOverlays } from "@/components/ui/overlay-dismissal";
import type { PaneHost } from "@/panels/panel-manifest";
import { useAppSettings } from "@/hooks/use-settings";
import { RenderProfile } from "@/utils/render-profiler";
import { AfterPaintPublication } from "@/composer/after-paint-publication";
import { isWeb, isNative } from "@/constants/platform";
import type { ForgeSearchItem, AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  UserComposerAttachment,
  WorkspaceFileComposerAttachment,
  WorkspaceComposerAttachment,
} from "@/attachments/types";
import { selectedFileFromWebFile, type SelectedFile } from "@/attachments/selected-file";
import { ComposerInputProvider, type ComposerInput } from "@/composer/session";
import type { ComposerFocusOptions } from "@/composer/model";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { insertAtSelection } from "@/composer/insert-text";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import {
  collectWorkspaceAttachmentsForScopes,
  useWorkspaceAttachmentsForScopes,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { forgeItemKey } from "@/composer/attachments/forge-item-key";
import { RestoredAttachmentPill } from "@/composer/attachments/restored-pill";
import type { RestoredQueuedMessage } from "@/composer/queue/actions";
import { ComposerQueueTrack } from "@/composer/queue/track";
import { ComposerInputCap } from "@/composer/dock";
import { useHostFeature } from "@/runtime/host-features";
import { droppedItemsToSelectedFiles } from "@/composer/attachments/drop";
import { getFileTypeLabel } from "@/attachments/file-types";
import { ComposerGithubPicker } from "./github-picker";
import {
  AttachmentFrame,
  AttachmentLabel,
  AttachmentPill,
  AttachmentThumbnail,
} from "@/components/attachment-pill";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { openExternalUrl } from "@/utils/open-external-url";
import { useIsDictationReady } from "@/hooks/use-is-dictation-ready";
import { useForgeSearchQuery } from "@/git/use-forge-search-query";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { getForgePresentation } from "@/git/forge";
import { ForgeBrandIcon } from "@/git/forge-icon";
import { useComposerForgeAutoAttach } from "./forge-auto-attach";
import { readClipboardImage } from "./clipboard-image";
import { normalizeNativePastedImages, type NativePastedFile } from "./native-pasted-image";
import { PluginResourceAttachmentPill, usePluginAttachmentPicker } from "@/plugins";
import { resolveClientSlashCommand, type ClientSlashCommand } from "@/client-slash-commands";
import {
  appendWorkspaceFileAttachment,
  getWorkspaceFileAttachmentKey,
  getWorkspaceFileAttachmentSubtitle,
} from "@/attachments/workspace-file";
import {
  resolveWorkspaceFileDrop,
  type WorkspaceFileDragPayload,
} from "@/attachments/workspace-file-drag";

const composerImageAttachmentPersister: Pick<
  AttachmentPersister,
  "persistFromBlob" | "persistFromDataUrl" | "persistFromFileUri"
> = {
  persistFromBlob: persistAttachmentFromBlob,
  persistFromDataUrl: persistAttachmentFromDataUrl,
  persistFromFileUri: persistAttachmentFromFileUri,
};

type AttachmentListUpdater =
  | UserComposerAttachment[]
  | ((prev: UserComposerAttachment[]) => UserComposerAttachment[]);

const EMPTY_ATTACHMENT_SCOPE_KEYS: readonly string[] = [];
const NO_PLUGIN_CLIENT_SLASH_COMMANDS: PluginClientSlashCommand[] = [];

interface ComposerOwnerSnapshot {
  identity: string;
  epoch: number;
}

interface ComposerSubmissionOrigin {
  owner: ComposerOwnerSnapshot;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  onChangeAttachments: (updater: AttachmentListUpdater) => void;
  onChangeText: (text: string) => void;
  textSource: ComposerTextSource;
  submissionBinding?: DraftSubmissionBinding;
}

/**
 * An attachment blob can already be durable while its reference in the draft
 * has not crossed the draft-store barrier. Callers must keep that reference
 * and retry the barrier, never repeat the blob/upload operation.
 */
type AttachmentReferenceCommitResult =
  | { status: "durable" }
  | { status: "pending_durability"; error: unknown };

function createComposerOwnerIdentity(input: {
  serverId: string;
  agentId: string;
  workspaceId: string | null | undefined;
  cwd: string;
}): string {
  return [input.serverId, input.agentId, input.workspaceId ?? "", input.cwd].join("\u0000");
}

const noopCallback = () => {};

function sameComposerAttachmentSnapshot(
  current: readonly ComposerAttachment[],
  snapshot: readonly ComposerAttachment[],
): boolean {
  return (
    current.length === snapshot.length &&
    current.every((attachment, index) => attachment === snapshot[index])
  );
}

/**
 * Remove only snapshot objects that still exist in the origin draft. This is
 * deliberately identity based: a later attachment with the same filename or
 * metadata is a distinct edit and must survive an older send's cleanup.
 */
function subtractConsumedUserAttachmentSnapshot(
  current: readonly UserComposerAttachment[],
  consumed: readonly UserComposerAttachment[],
): UserComposerAttachment[] {
  const remainingConsumed = [...consumed];
  return current.filter((attachment) => {
    const index = remainingConsumed.indexOf(attachment);
    if (index < 0) return true;
    remainingConsumed.splice(index, 1);
    return false;
  });
}

function selectReviewableComposerSubmissions(input: {
  records: SubmissionRecoveryRecord[];
  serverId: string;
  agentId: string;
  now?: number;
}): SubmissionRecoveryRecord[] {
  const now = input.now ?? Date.now();
  return input.records.filter(
    (record) =>
      record.submission.serverId === input.serverId &&
      record.submission.agentId === input.agentId &&
      getSubmissionRecoveryInspectionState(record, now) !== null &&
      record.state !== "settled",
  );
}

function getSubmissionRecoveryPillContent(record: SubmissionRecoveryRecord): {
  title: string;
  subtitle: string;
} {
  switch (getSubmissionRecoveryInspectionState(record)) {
    case "queued":
      return {
        title: "Queued submission retained",
        subtitle: "Not sent automatically after reload",
      };
    case "dispatching_unknown":
      return { title: "Submission outcome unknown", subtitle: "Inspect before retrying" };
    case "accepted":
      return { title: "Submission accepted", subtitle: "This saved attempt will not send again" };
    default:
      return {
        title: "Submission needs review",
        subtitle: record.errorMessage ?? "Provider outcome is unknown",
      };
  }
}

function matchesComposerOwner(
  record: SubmissionRecoveryRecord,
  owner: ComposerOwnerSnapshot,
): boolean {
  if (record.submission.agentId === null) {
    return false;
  }
  return (
    createComposerOwnerIdentity({
      serverId: record.submission.serverId,
      agentId: record.submission.agentId,
      workspaceId: record.submission.workspaceId,
      cwd: record.submission.cwd,
    }) === owner.identity
  );
}

function findBoundSubmissionRecovery(input: {
  records: readonly SubmissionRecoveryRecord[];
  owner: ComposerOwnerSnapshot;
  snapshot: DraftSubmissionSnapshot | null;
}): SubmissionRecoveryRecord | null {
  const { records, owner, snapshot } = input;
  if (!snapshot?.submissionCheckpointId) {
    return null;
  }
  return (
    records.find(
      (record) =>
        record.id === snapshot.submissionCheckpointId && matchesComposerOwner(record, owner),
    ) ?? null
  );
}

function findOccurrenceSubmissionRecoveries(input: {
  records: readonly SubmissionRecoveryRecord[];
  owner: ComposerOwnerSnapshot;
  snapshot: DraftSubmissionSnapshot | null;
}): SubmissionRecoveryRecord[] {
  const { records, owner, snapshot } = input;
  if (!snapshot?.draftOccurrenceKey) return [];
  return records.filter(
    (record) =>
      record.state !== "retired" &&
      record.draftOccurrenceKey === snapshot.draftOccurrenceKey &&
      matchesComposerOwner(record, owner),
  );
}

function getRecoverySendBlockMessage(input: {
  inspectionState: RecoveryInspectionState;
  snapshot: DraftSubmissionSnapshot | null;
  record: SubmissionRecoveryRecord | null;
  occurrenceRecords: readonly SubmissionRecoveryRecord[];
}): string | null {
  const checkpointId = input.snapshot?.submissionCheckpointId;
  if (checkpointId) {
    if (input.inspectionState === "loading") {
      return "Checking the submission checkpoint linked to this draft before sending.";
    }
    if (input.inspectionState === "error") {
      return "The submission checkpoint linked to this draft could not be inspected. Start a fresh draft to continue.";
    }
    if (!input.record) {
      return "The submission checkpoint linked to this draft is unavailable or belongs to a different composer. Start a fresh draft to continue.";
    }
  } else if (input.inspectionState === "loading") {
    return "Checking prior submission recovery before sending.";
  }
  const occurrenceRecord =
    input.occurrenceRecords.find(
      (record) => getSubmissionRecoveryInspectionState(record) === "accepted",
    ) ??
    input.occurrenceRecords[0] ??
    input.record;
  if (!occurrenceRecord) return null;
  if (getSubmissionRecoveryInspectionState(occurrenceRecord) === "accepted") {
    return "This submission attempt was already accepted. Inspect its recovery checkpoint before sending it again.";
  }
  return "This draft occurrence is linked to a recovery checkpoint. Review the previous submission or start a fresh draft.";
}

function shouldQueueComposerSubmission(
  forceQueue: boolean,
  isAgentRunning: boolean,
  forceSend: boolean | undefined,
): boolean {
  return forceQueue || (isAgentRunning && !forceSend);
}

function canStartComposerSubmission(forceQueue: boolean, hasSubmitExecutor: boolean): boolean {
  return forceQueue || hasSubmitExecutor;
}

interface ComposerSubmissionPreflightInput {
  outgoingMessage: string;
  outgoingAttachments: readonly ComposerAttachment[];
  forceQueue: boolean;
  isAgentRunning: boolean;
  forceSend: boolean | undefined;
  hasExternalContent: boolean;
  allowEmptySubmit: boolean;
  hasSubmitExecutor: boolean;
}

function getComposerSubmissionPreflight(input: ComposerSubmissionPreflightInput): {
  trimmedMessage: string;
  shouldQueue: boolean;
  canSubmit: boolean;
} | null {
  const trimmedMessage = input.outgoingMessage.trim();
  const shouldQueue = shouldQueueComposerSubmission(
    input.forceQueue,
    input.isAgentRunning,
    input.forceSend,
  );
  const canSubmit = canStartComposerSubmission(input.forceQueue, input.hasSubmitExecutor);
  const hasContent =
    Boolean(trimmedMessage) ||
    input.outgoingAttachments.length > 0 ||
    input.hasExternalContent ||
    input.allowEmptySubmit;
  if (!hasContent || !canSubmit) return null;
  return { trimmedMessage, shouldQueue, canSubmit };
}

function canCreateEmptyComposerSubmissionSnapshot(input: {
  outgoingMessage: string;
  outgoingAttachments: readonly ComposerAttachment[];
  outgoingUserAttachments: readonly UserComposerAttachment[];
  allowEmptySubmit: boolean;
  hasExternalContent: boolean;
}): boolean {
  return (
    input.outgoingMessage.length === 0 &&
    input.outgoingUserAttachments.length === 0 &&
    (input.allowEmptySubmit || input.hasExternalContent || input.outgoingAttachments.length > 0)
  );
}

function resolveIsComposerLocked(
  submitBehavior: "clear" | "preserve-and-lock",
  isSubmitLoading: boolean,
): boolean {
  return submitBehavior === "preserve-and-lock" && isSubmitLoading;
}

function createSubmissionPresentationToken(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `composer-presentation:${Date.now()}:${Math.random().toString(36).slice(2)}`
  );
}

function createComposerSubmissionOwnerLockFor(
  draftSnapshot: DraftSubmissionSnapshot | null,
): ComposerSubmissionOwnerLock {
  return {
    draftOccurrenceKey: draftSnapshot?.draftOccurrenceKey ?? null,
  };
}

interface CapturedSubmissionTurnIntent {
  activeTurnBehavior: "interrupt" | "steer";
  activeTurnId?: string;
  supportsActiveTurnSteering?: boolean;
}

function captureSubmissionTurnIntent(input: {
  sendBehavior: string;
  turnId: string | undefined;
  supportsActiveTurnSteering?: boolean;
}): CapturedSubmissionTurnIntent {
  if (input.sendBehavior !== "steer") {
    return { activeTurnBehavior: "interrupt" };
  }
  return {
    activeTurnBehavior: "steer",
    ...(input.turnId ? { activeTurnId: input.turnId } : {}),
    ...(input.supportsActiveTurnSteering !== undefined
      ? { supportsActiveTurnSteering: input.supportsActiveTurnSteering }
      : {}),
  };
}

function hasCanonicalComposerOccurrence(input: {
  session: ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined;
  agentId: string;
  clientMessageId: string;
}): boolean {
  const tail = input.session?.agentStreamTail.get(input.agentId) ?? [];
  const head = input.session?.agentStreamHead.get(input.agentId) ?? [];
  return [...tail, ...head].some(
    (item) =>
      item.kind === "user_message" &&
      item.clientMessageId === input.clientMessageId &&
      !isUnreconciledLocalUserMessage(item),
  );
}

function hasCanonicalPresentationCollision(input: {
  hasParentSubmitter: boolean;
  session: ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined;
  agentId: string;
  clientMessageId: string;
}): boolean {
  return (
    !input.hasParentSubmitter &&
    hasCanonicalComposerOccurrence({
      session: input.session,
      agentId: input.agentId,
      clientMessageId: input.clientMessageId,
    })
  );
}

function createComposerSubmissionPresentation(input: {
  ownerIdentity: string;
  supportsCanonicalSubmittedPrompts: boolean;
  clientMessageId: string;
  text: string;
  payload: PreparedComposerSendPayload;
  activeTurnIntent: CapturedSubmissionTurnIntent;
  stagedProviderSwitch?: StagedProviderSwitch | null;
}): {
  presentation: MessageSubmissionPresentation;
  userMessage: ReturnType<typeof createUserMessage>;
} {
  const presentation: MessageSubmissionPresentation = {
    presentationToken: createSubmissionPresentationToken(),
    ownerIdentity: input.ownerIdentity,
    phase: "preparing",
    compatibility: input.supportsCanonicalSubmittedPrompts ? "canonical" : "legacy",
  };
  const optimisticTurnId = resolveOptimisticSteerTurnId({
    activeTurnBehavior: input.activeTurnIntent.activeTurnBehavior,
    activeTurnId: input.activeTurnIntent.activeTurnId,
    stagedProviderSwitch: input.stagedProviderSwitch,
    supportsActiveTurnSteering: input.activeTurnIntent.supportsActiveTurnSteering,
    text: input.text,
  });
  const userMessage = createUserMessage({
    clientMessageId: input.clientMessageId,
    text: input.text,
    timestamp: new Date(),
    images: input.payload.images,
    attachments: input.payload.attachments,
    ...(optimisticTurnId ? { turnId: optimisticTurnId } : {}),
  });
  return { presentation, userMessage };
}

function resolveSubmitActiveTurnIntent(input: {
  captured: CapturedSubmissionTurnIntent | undefined;
  sendBehavior: Parameters<typeof captureSubmissionTurnIntent>[0]["sendBehavior"];
  session: ReturnType<typeof useSessionStore.getState>["sessions"][string];
  agentId: string;
}): CapturedSubmissionTurnIntent {
  if (input.captured) return input.captured;
  const steerContext = selectAgentOptimisticSteerContext(
    input.session,
    input.agentId,
    input.sendBehavior === "steer" ? "steer" : "interrupt",
  );
  return captureSubmissionTurnIntent({
    sendBehavior: input.sendBehavior,
    turnId:
      steerContext.activeTurnId ??
      selectAgentTurnPresentation(input.session, input.agentId).turnId ??
      undefined,
    supportsActiveTurnSteering: steerContext.supportsActiveTurnSteering,
  });
}

function createProviderSwitchCallbacks(input: {
  serverId: string;
  agentId: string;
  client: DaemonClient;
  stagedProviderSwitch: ReturnType<typeof captureStagedProviderSwitch>;
  setSendError: (message: string) => void;
}) {
  return {
    onProviderSwitchCommitted: async (agent: AgentSnapshotPayload | undefined) => {
      if (agent) {
        getHostRuntimeStore().tryAcceptAgentSnapshot(
          input.serverId,
          normalizeAgentSnapshot(agent, input.serverId),
        );
      }
      if (!input.stagedProviderSwitch) return;
      const settled = await settleCommittedProviderSwitch({
        serverId: input.serverId,
        agentId: input.agentId,
        sentDraft: input.stagedProviderSwitch,
        committedProvider: agent?.provider ?? null,
        client: input.client,
      });
      if (!settled.applied) {
        input.setSendError(settled.errorMessage);
      }
    },
    onProviderSwitchQueued: () => {
      if (input.stagedProviderSwitch) {
        settleStagedProviderSwitch(input.serverId, input.agentId, input.stagedProviderSwitch);
      }
    },
  };
}

function resolveSubmissionSnapshot(input: {
  binding: DraftSubmissionBinding | undefined;
  snapshot: DraftSubmissionSnapshot | null;
  outgoingMessage: string;
  outgoingAttachments: readonly ComposerAttachment[];
  outgoingUserAttachments: readonly UserComposerAttachment[];
  allowEmptySubmit: boolean;
  hasExternalContent: boolean;
}): { snapshot: DraftSubmissionSnapshot | null; error: string | null } {
  if (!input.binding || input.snapshot) {
    return { snapshot: input.snapshot, error: null };
  }
  if (
    !canCreateEmptyComposerSubmissionSnapshot({
      outgoingMessage: input.outgoingMessage,
      outgoingAttachments: input.outgoingAttachments,
      outgoingUserAttachments: input.outgoingUserAttachments,
      allowEmptySubmit: input.allowEmptySubmit,
      hasExternalContent: input.hasExternalContent,
    })
  ) {
    return {
      snapshot: input.snapshot,
      error: "Draft changes are still being prepared. Retry sending.",
    };
  }
  const snapshot = input.binding.ensureEmptyForSubmission();
  return {
    snapshot: snapshot ?? input.snapshot,
    error: snapshot ? null : "Draft changes are still being prepared. Retry sending.",
  };
}

interface ComposerSubmitOptions {
  clientMessageId?: string;
  draftOccurrenceKey?: string;
  preparedPayload?: PreparedComposerSendPayload;
  presentation?: MessageSubmissionPresentation;
  alreadyPresented?: boolean;
  activeTurnIntent?: CapturedSubmissionTurnIntent;
  capturedTarget?: ReturnType<typeof captureComposerTarget>;
}

async function submitToParentComposer(input: {
  onSubmitMessage: (payload: MessagePayload) => Promise<void>;
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
  options: ComposerSubmitOptions | undefined;
}): Promise<void> {
  await input.onSubmitMessage({
    text: input.text,
    attachments: input.attachments,
    cwd: input.cwd,
    ...(input.options?.clientMessageId ? { clientMessageId: input.options.clientMessageId } : {}),
    ...(input.options?.draftOccurrenceKey
      ? { draftOccurrenceKey: input.options.draftOccurrenceKey }
      : {}),
    ...(input.options?.preparedPayload ? { preparedPayload: input.options.preparedPayload } : {}),
    ...(input.options?.presentation ? { presentation: input.options.presentation } : {}),
  });
}

async function dispatchComposerSubmitMessage(input: {
  client: DaemonClient;
  serverId: string;
  agentId: string;
  text: string;
  attachments: ComposerAttachment[];
  supportsForgeSearch: boolean;
  stagedProviderSwitch: ReturnType<typeof captureStagedProviderSwitch>;
  setSendError: (message: string) => void;
  liveProvider: string | null;
  currentModel: string | null;
  activeTurnIntent: CapturedSubmissionTurnIntent;
  dispatchOptions: Omit<ComposerSubmitOptions, "activeTurnIntent" | "capturedTarget">;
}): Promise<void> {
  if (input.stagedProviderSwitch) {
    beginStagedProviderSwitch(input.serverId, input.agentId);
  }
  const providerSwitchCallbacks = createProviderSwitchCallbacks({
    serverId: input.serverId,
    agentId: input.agentId,
    client: input.client,
    stagedProviderSwitch: input.stagedProviderSwitch,
    setSendError: input.setSendError,
  });
  try {
    await dispatchComposerAgentMessage({
      client: input.client,
      agentId: input.agentId,
      text: input.text,
      attachments: input.attachments,
      attachmentSubmitFormat: resolveComposerAttachmentSubmitFormat({
        supportsForgeAttachments: input.supportsForgeSearch,
      }),
      submission: createMessageSubmissionWriter(input.serverId),
      currentProvider: input.liveProvider,
      currentModel: input.currentModel,
      stagedProviderSwitch: input.stagedProviderSwitch?.snapshot,
      ...providerSwitchCallbacks,
      activeTurnBehavior: input.activeTurnIntent.activeTurnBehavior,
      ...(input.activeTurnIntent.supportsActiveTurnSteering !== undefined
        ? { supportsActiveTurnSteering: input.activeTurnIntent.supportsActiveTurnSteering }
        : {}),
      ...input.dispatchOptions,
      activeTurnId: input.activeTurnIntent.activeTurnId,
    });
  } finally {
    if (input.stagedProviderSwitch) {
      endStagedProviderSwitch(input.serverId, input.agentId);
    }
  }
}

function startComposerSubmissionPresentation(input: {
  hasParentSubmitter: boolean;
  controller?: ComposerSubmissionPresentationController;
  clientMessageId: string;
  text: string;
  payload: PreparedComposerSendPayload;
  presentation: MessageSubmissionPresentation;
  userMessage: ReturnType<typeof createUserMessage>;
  providerSwitch?: ProviderSwitchItem;
  serverId: string;
  agentId: string;
}): { began: boolean; writer: ReturnType<typeof createMessageSubmissionWriter> | null } {
  if (input.hasParentSubmitter) {
    return {
      began:
        input.controller?.begin({
          clientMessageId: input.clientMessageId,
          text: input.text,
          ...(input.payload.images.length > 0 ? { images: input.payload.images } : {}),
          ...(input.payload.attachments.length > 0
            ? { attachments: input.payload.attachments }
            : {}),
          presentation: input.presentation,
        }) ?? false,
      writer: null,
    };
  }
  const writer = createMessageSubmissionWriter(input.serverId);
  writer.begin(input.agentId, input.userMessage, {
    presentation: input.presentation,
    ...(input.providerSwitch ? { providerSwitch: input.providerSwitch } : {}),
  });
  return { began: true, writer };
}

function shouldMaskComposerSubmissionPresentation(input: {
  isOriginCurrent: boolean;
  isDraftSnapshotCurrent: boolean;
  isPresentationCurrent: boolean;
  originText: string;
  initialText: string;
}): boolean {
  return (
    input.isOriginCurrent &&
    input.isDraftSnapshotCurrent &&
    input.isPresentationCurrent &&
    input.originText === input.initialText
  );
}

/**
 * Reject only admission-time conditions, before a presentation row, recovery
 * mutation, queue write, or transport can begin. Keeping this outside the
 * lifecycle callback preserves its ordering while keeping the callback's
 * asynchronous durability path readable.
 */
function rejectComposerSubmissionBeforePresentation(input: {
  inspectionState: RecoveryInspectionState;
  snapshot: DraftSubmissionSnapshot | null;
  records: readonly SubmissionRecoveryRecord[];
  owner: ComposerOwnerSnapshot;
  session: ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined;
  agentId: string;
  clientMessageId: string;
  hasSavingImage: boolean;
  pendingWebPasteOperations: number;
  isOwnerInFlight: boolean;
  restoreFullscreenForRecoveryBlock: () => void;
  setError: (message: string) => void;
}): boolean {
  const recoveryBlockMessage = getRecoverySendBlockMessage({
    inspectionState: input.inspectionState,
    snapshot: input.snapshot,
    record: findBoundSubmissionRecovery({
      records: input.records,
      owner: input.owner,
      snapshot: input.snapshot,
    }),
    occurrenceRecords: findOccurrenceSubmissionRecoveries({
      records: input.records,
      owner: input.owner,
      snapshot: input.snapshot,
    }),
  });
  if (recoveryBlockMessage) {
    input.restoreFullscreenForRecoveryBlock();
    input.setError(recoveryBlockMessage);
    return true;
  }
  if (input.hasSavingImage) {
    input.restoreFullscreenForRecoveryBlock();
    input.setError("An image is still being saved. Wait for its preview before sending.");
    return true;
  }
  if (input.pendingWebPasteOperations > 0) {
    input.setError("Pasted content is still being prepared.");
    return true;
  }
  if (input.isOwnerInFlight) return true;
  if (
    hasCanonicalComposerOccurrence({
      session: input.session,
      agentId: input.agentId,
      clientMessageId: input.clientMessageId,
    })
  ) {
    input.setError(
      "This draft occurrence was already observed. Edit the draft to send a new message.",
    );
    return true;
  }
  return false;
}

function hasPastedTextAttachment(attachments: readonly ComposerAttachment[]): boolean {
  return attachments.some((attachment) => attachment.kind === "pasted_text");
}

function resolveIsVoiceModeForAgent(
  voice: ReturnType<typeof useVoiceOptional>,
  serverId: string,
  agentId: string,
): boolean {
  return voice?.isVoiceModeForAgent(serverId, agentId) ?? false;
}

function resolveIsDesktopWebBreakpoint(isMobile: boolean): boolean {
  return !hasSoftwareKeyboard && !isMobile;
}

function resolveCompactLayout(input: {
  override: boolean | undefined;
  formFactor: boolean;
  viewportWidth: number;
}): boolean {
  if (input.viewportWidth < COMPACT_CONTENT_WIDTH) return true;
  return input.override ?? input.formFactor;
}

function resolveMessagePlaceholder(
  inputMode: ComposerInputMode,
  isDesktopWebBreakpoint: boolean,
  t: TFunction,
  override: string | undefined,
): string {
  // A terminal placeholder names what it launches ("Prompt Codex", "Run a
  // command"), which depends on the selected profile. Only the caller knows
  // that, so it wins when supplied.
  if (override !== undefined) {
    return override;
  }
  if (inputMode === "terminal") {
    return t("composer.placeholders.terminal");
  }
  return isDesktopWebBreakpoint
    ? t("composer.placeholders.desktop")
    : t("composer.placeholders.mobile");
}

function resolveGithubSearchEnabled(
  isGithubPickerOpen: boolean,
  isConnected: boolean,
  cwd: string,
): boolean {
  return isGithubPickerOpen && isConnected && cwd.trim().length > 0;
}

function resolveCheckoutRemoteUrl(
  checkoutStatus: ReturnType<typeof useCheckoutStatusQuery>["status"],
): string | null {
  return checkoutStatus?.remoteUrl ?? null;
}

function buildCancelButtonStyle(pressed: boolean, isConnected: boolean): object[] {
  const pressedStyle = pressed ? styles.discPressed : undefined;
  const disabled = !isConnected ? styles.buttonDisabled : undefined;
  return [styles.cancelButton, pressedStyle, disabled].filter((value): value is object =>
    Boolean(value),
  );
}

function buildRealtimeVoiceButtonStyle(pressed: boolean, voiceButtonDisabled: boolean): object[] {
  const pressedStyle = pressed ? styles.discPressed : undefined;
  const disabledStyle = voiceButtonDisabled ? styles.buttonDisabled : undefined;
  return [styles.realtimeVoiceButton, pressedStyle, disabledStyle].filter(
    (value): value is object => Boolean(value),
  );
}

const EMPTY_METRICS: AgentMetric[] = [];

const EMPTY_AGENT_STATE = {
  provider: null,
  status: null,
  contextWindowMaxTokens: null,
  contextWindowUsedTokens: null,
  totalCostUsd: null,
  sessionMetrics: EMPTY_METRICS,
  model: null,
};

function captureComposerTarget(serverId: string, agentId: string) {
  const session = useSessionStore.getState().sessions[serverId];
  const agent = session?.agents.get(agentId);
  const staged = session?.serverInfo?.features?.providerSwitching
    ? captureStagedProviderSwitch(serverId, agentId)
    : null;
  return {
    currentProvider: agent?.provider ?? null,
    currentModel: agent?.model ?? null,
    stagedProviderSwitch: staged && staged.snapshot.provider !== agent?.provider ? staged : null,
  };
}

function capturedProviderSelection(target: ReturnType<typeof captureComposerTarget>) {
  return target.stagedProviderSwitch?.snapshot ?? null;
}

function buildAgentStateSelector(serverId: string, agentId: string) {
  return (state: ReturnType<typeof useSessionStore.getState>) => {
    const agent = state.sessions[serverId]?.agents?.get(agentId) ?? null;
    if (!agent) return EMPTY_AGENT_STATE;
    const usage = agent.lastUsage;
    return {
      provider: agent.provider ?? null,
      status: agent.status ?? null,
      contextWindowMaxTokens: usage?.contextWindowMaxTokens ?? null,
      contextWindowUsedTokens: usage?.contextWindowUsedTokens ?? null,
      totalCostUsd: usage?.totalCostUsd ?? null,
      sessionMetrics: agent.sessionMetrics ?? EMPTY_METRICS,
      model: agent.model ?? null,
    };
  };
}

interface RenderLeftContentArgs {
  agentControls: DraftAgentControlsProps | undefined;
  agentId: string;
  serverId: string;
  focusInput: () => void;
  isCompactLayout: boolean;
  showAgentControls: boolean;
  showToolbar: boolean;
}

function renderLeftContent(args: RenderLeftContentArgs): ReactElement | null {
  const { agentControls, agentId, serverId, focusInput, isCompactLayout, showToolbar } = args;
  if (!args.showAgentControls) return null;
  if (resolveAgentControlsMode(agentControls) === "draft" && agentControls) {
    return (
      <DraftAgentControls
        {...agentControls}
        onDropdownClose={agentControls.onDropdownClose ?? focusInput}
        draftId={agentId}
        serverId={serverId}
        isCompactLayout={isCompactLayout}
        showToolbar={showToolbar}
      />
    );
  }
  return (
    <AgentControls
      agentId={agentId}
      serverId={serverId}
      onDropdownClose={focusInput}
      isCompactLayout={isCompactLayout}
      showToolbar={showToolbar}
    />
  );
}

interface PendingFileAttachment {
  id: number;
  file: SelectedFile;
  ownerIdentity: string;
}

interface FailedFileAttachment extends PendingFileAttachment {
  errorMessage: string;
}

interface RenderAttachmentTrayArgs {
  serverId: string;
  selectedAttachments: ComposerAttachment[];
  savingImageIds: ReadonlySet<string>;
  savingImageLabel: string;
  pendingFiles: PendingFileAttachment[];
  failedFiles: FailedFileAttachment[];
  reviewableSubmissions: SubmissionRecoveryRecord[];
  historicalSubmissionCount: number;
  hasUnresolvedSubmissionCheckpoint: boolean;
  isComposerLocked: boolean;
  handleOpenAttachment: (attachment: ComposerAttachment) => void;
  handleRemoveAttachment: (index: number) => void;
  handleRetryFailedFile: (id: number) => void;
  handleRemoveFailedFile: (id: number) => void;
  handleInspectSubmission: (record: SubmissionRecoveryRecord) => void;
  handleOpenSubmissionHistory: () => void;
  handleStartFresh: () => void;
  handleInspectAgain: () => void;
  labels: {
    openImage: string;
    removeImage: string;
    removeFile: string;
    openGithub: (kind: string, numberLabel: string) => string;
    removeGithub: (kind: string, numberLabel: string) => string;
  };
}

function FailedFileAttachmentPill({
  entry,
  disabled,
  onRetry,
  onRemove,
}: {
  entry: FailedFileAttachment;
  disabled: boolean;
  onRetry: (id: number) => void;
  onRemove: (id: number) => void;
}) {
  const handleOpen = useCallback(() => onRetry(entry.id), [entry.id, onRetry]);
  const handleRemove = useCallback(() => onRemove(entry.id), [entry.id, onRemove]);

  return (
    <View style={styles.failedAttachment}>
      <AttachmentPill
        testID="composer-failed-file-attachment"
        onOpen={handleOpen}
        onRemove={handleRemove}
        openAccessibilityLabel={`Retry ${entry.file.fileName}: ${entry.errorMessage}`}
        removeAccessibilityLabel={`Remove ${entry.file.fileName}`}
        disabled={disabled}
      >
        <AttachmentLabel
          icon={filePillIcon}
          title={entry.file.fileName}
          subtitle={entry.errorMessage}
        />
      </AttachmentPill>
      <Text
        testID="composer-file-attachment-error"
        accessibilityRole="alert"
        selectable
        style={styles.sendErrorText}
      >
        {entry.errorMessage}
      </Text>
    </View>
  );
}

function ReviewableSubmissionAttachment({
  record,
  onInspect,
}: {
  record: SubmissionRecoveryRecord;
  onInspect: (record: SubmissionRecoveryRecord) => void;
}) {
  const handlePress = useCallback(() => onInspect(record), [onInspect, record]);
  const content = getSubmissionRecoveryPillContent(record);

  return (
    <AttachmentFrame
      testID="composer-submission-needs-review"
      onPress={handlePress}
      accessibilityLabel="Inspect retained submission checkpoint"
    >
      <AttachmentLabel icon={filePillIcon} title={content.title} subtitle={content.subtitle} />
    </AttachmentFrame>
  );
}

function UnresolvedSubmissionCheckpointNotice({
  onInspectAgain,
  onStartFresh,
}: {
  onInspectAgain: () => void;
  onStartFresh: () => void;
}) {
  // Button press events must never become a recovery record id. The notice
  // always starts fresh for the draft, not for the event target.
  const handleStartFresh = useCallback(() => onStartFresh(), [onStartFresh]);
  return (
    <View testID="composer-submission-checkpoint-unresolved" style={styles.attachmentTray}>
      <Text style={styles.sendErrorText}>The previous submission could not be verified.</Text>
      <Button size="sm" variant="secondary" onPress={onInspectAgain}>
        Check again
      </Button>
      <Button size="sm" onPress={handleStartFresh}>
        Start a fresh draft
      </Button>
    </View>
  );
}

function renderSubmissionRecoveryAttachments(input: {
  reviewableSubmissions: readonly SubmissionRecoveryRecord[];
  historicalSubmissionCount: number;
  hasUnresolvedSubmissionCheckpoint: boolean;
  handleInspectSubmission: (record: SubmissionRecoveryRecord) => void;
  handleOpenSubmissionHistory: () => void;
  handleStartFresh: () => void;
  handleInspectAgain: () => void;
}): ReactElement[] {
  const {
    reviewableSubmissions,
    historicalSubmissionCount,
    hasUnresolvedSubmissionCheckpoint,
    handleInspectSubmission,
  } = input;
  return [
    ...reviewableSubmissions.map((record) => (
      <ReviewableSubmissionAttachment
        key={`submission-review:${record.id}`}
        record={record}
        onInspect={handleInspectSubmission}
      />
    )),
    ...(historicalSubmissionCount > 0
      ? [
          <Button
            key="submission-history"
            accessibilityLabel="Open previous submissions"
            size="sm"
            testID="composer-submission-history"
            variant="secondary"
            onPress={input.handleOpenSubmissionHistory}
          >
            {`Previous submissions (${historicalSubmissionCount})`}
          </Button>,
        ]
      : []),
    ...(hasUnresolvedSubmissionCheckpoint
      ? [
          <UnresolvedSubmissionCheckpointNotice
            key="submission-checkpoint-unresolved"
            onStartFresh={input.handleStartFresh}
            onInspectAgain={input.handleInspectAgain}
          />,
        ]
      : []),
  ];
}

function renderAttachmentTray(args: RenderAttachmentTrayArgs): ReactElement | null {
  const {
    serverId,
    selectedAttachments,
    pendingFiles,
    failedFiles,
    reviewableSubmissions,
    historicalSubmissionCount,
    hasUnresolvedSubmissionCheckpoint,
    isComposerLocked,
    handleOpenAttachment,
    handleRemoveAttachment,
    handleRetryFailedFile,
    handleRemoveFailedFile,
    handleInspectSubmission,
    handleOpenSubmissionHistory,
    handleStartFresh,
    handleInspectAgain,
    labels,
  } = args;
  if (
    selectedAttachments.length === 0 &&
    pendingFiles.length === 0 &&
    failedFiles.length === 0 &&
    reviewableSubmissions.length === 0 &&
    historicalSubmissionCount === 0 &&
    !hasUnresolvedSubmissionCheckpoint
  ) {
    return null;
  }
  return (
    <View style={styles.attachmentTray} testID="composer-attachment-tray">
      {selectedAttachments.map((attachment, index) => {
        if (attachment.kind === "image" && args.savingImageIds.has(attachment.metadata.id)) {
          return (
            <AttachmentFrame key={attachment.metadata.id} testID="composer-saving-image">
              <AttachmentLabel
                icon={pendingFilePillIcon}
                title={args.savingImageLabel}
                subtitle={attachment.metadata.fileName ?? ""}
              />
            </AttachmentFrame>
          );
        }
        return renderComposerAttachmentPill({
          serverId,
          attachment,
          index,
          disabled: isComposerLocked,
          onOpen: handleOpenAttachment,
          onRemove: handleRemoveAttachment,
          labels,
        });
      })}
      {pendingFiles.map(({ id, file }) => (
        <AttachmentFrame key={id} testID="composer-pending-file-attachment">
          <AttachmentLabel
            icon={pendingFilePillIcon}
            title={file.fileName}
            subtitle={getFileTypeLabel(file.fileName) ?? ""}
          />
        </AttachmentFrame>
      ))}
      {failedFiles.map((entry) => (
        <FailedFileAttachmentPill
          key={`failed:${entry.id}`}
          entry={entry}
          disabled={isComposerLocked}
          onRetry={handleRetryFailedFile}
          onRemove={handleRemoveFailedFile}
        />
      ))}
      {renderSubmissionRecoveryAttachments({
        reviewableSubmissions,
        historicalSubmissionCount,
        hasUnresolvedSubmissionCheckpoint,
        handleInspectSubmission,
        handleOpenSubmissionHistory,
        handleStartFresh,
        handleInspectAgain,
      })}
    </View>
  );
}

interface RenderComposerAttachmentPillArgs {
  serverId: string;
  attachment: ComposerAttachment;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  labels: RenderAttachmentTrayArgs["labels"];
}

function renderComposerAttachmentPill(args: RenderComposerAttachmentPillArgs): ReactElement {
  const { attachment, index, disabled, onOpen, onRemove, labels } = args;
  if (attachment.kind === "image") {
    return (
      <ImageAttachmentPill
        key={attachment.metadata.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openLabel={labels.openImage}
        removeLabel={labels.removeImage}
      />
    );
  }
  if (attachment.kind === "pasted_text") {
    return (
      <PastedTextAttachmentPill
        key={attachment.metadata.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
      />
    );
  }
  if (attachment.kind === "file") {
    return (
      <FileAttachmentPill
        key={attachment.attachment.id}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        removeLabel={labels.removeFile}
      />
    );
  }
  if (attachment.kind === "workspace_file") {
    return (
      <WorkspaceFileAttachmentPill
        key={`workspace-file:${getWorkspaceFileAttachmentKey(attachment)}`}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onRemove={onRemove}
        removeLabel={labels.removeFile}
      />
    );
  }
  if (composerWorkspaceAttachment.is(attachment)) {
    return composerWorkspaceAttachment.renderPill({
      attachment,
      index,
      disabled,
      onOpen,
      onRemove,
    });
  }
  if (attachment.kind === "agent_attachment") {
    const wire = attachment.attachment;
    return (
      <RestoredAttachmentPill
        key={wire.type === "uploaded_file" ? wire.id : `${wire.type}:${index}`}
        serverId={args.serverId}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openImageLabel={labels.openImage}
        removeImageLabel={labels.removeImage}
      />
    );
  }
  if (attachment.kind === "plugin_resource") {
    return (
      <PluginResourceAttachmentPill
        serverId={args.serverId}
        key={`${attachment.pluginId}:${attachment.sourceId}:${attachment.item.id}`}
        attachment={attachment}
        index={index}
        disabled={disabled}
        onOpen={onOpen}
        onRemove={onRemove}
        openLabel={labels.openGithub}
        removeLabel={labels.removeGithub}
      />
    );
  }
  return (
    <GithubAttachmentPill
      key={`${attachment.item.kind}:${attachment.item.number}`}
      attachment={attachment}
      index={index}
      disabled={disabled}
      onOpen={onOpen}
      onRemove={onRemove}
      openLabel={labels.openGithub}
      removeLabel={labels.removeGithub}
    />
  );
}

function resolveErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return null;
}

interface AttemptStartRealtimeVoiceArgs {
  voice: ReturnType<typeof useVoiceOptional>;
  isConnected: boolean;
  hasAgent: boolean;
  serverId: string;
  agentId: string;
  toastErrorRef: { current: (message: string) => void };
}

function attemptStartRealtimeVoice(args: AttemptStartRealtimeVoiceArgs): void {
  const { voice, isConnected, hasAgent, serverId, agentId, toastErrorRef } = args;
  if (!voice || !isConnected || !hasAgent) return;
  if (voice.isVoiceSwitching) return;
  if (voice.isVoiceModeForAgent(serverId, agentId)) return;
  void voice.startVoice(serverId, agentId).catch((error) => {
    console.error("[Composer] Failed to start voice mode", error);
    const message = resolveErrorMessage(error);
    if (message && message.trim().length > 0) {
      toastErrorRef.current(message);
    }
  });
}

function focusMessageInputWithPlatformStrategy(messageInputRef: {
  current: MessageInputRef | null;
}): void {
  if (isNative) {
    messageInputRef.current?.focus();
    return;
  }
  focusWithRetries({
    focus: () => messageInputRef.current?.focus(),
    isFocused: () => {
      const el = messageInputRef.current?.getNativeElement?.() ?? null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      return Boolean(el) && active === el;
    },
  });
}

const DECLINED: ActionDeclined = { handled: false };

const COMPOSER_KEYBOARD_ACTIONS = [
  "paseo/agent.interrupt",
  "paseo/message-input.focus",
  "paseo/message-input.dictation-toggle",
  "paseo/message-input.dictation-confirm",
  "paseo/message-input.voice-toggle",
  "paseo/message-input.voice-mute-toggle",
] as const;

interface ComposerKeyboardActionArgs {
  messageInputRef: { current: MessageInputRef | null };
  isAgentRunning: boolean;
  isConnected: boolean;
  handleCancelAgent: () => void;
  focusMessageInputForKeyboardAction: () => void;
}

function runComposerKeyboardAction(
  invocation: ActionInvocation,
  args: ComposerKeyboardActionArgs,
): void | ActionDeclined {
  const {
    messageInputRef,
    isAgentRunning,
    isConnected,
    handleCancelAgent,
    focusMessageInputForKeyboardAction,
  } = args;

  if (invocation.actionId === "paseo/agent.interrupt") {
    if (messageInputRef.current?.runKeyboardAction("dictation-cancel")) return;
    if (!isAgentRunning || !isConnected) return DECLINED;
    handleCancelAgent();
    return;
  }

  if (invocation.actionId === "paseo/message-input.focus") {
    focusMessageInputForKeyboardAction();
    return;
  }

  const passthroughAction = resolveMessageInputPassthroughAction(invocation.actionId);
  if (!passthroughAction) return DECLINED;
  const result = messageInputRef.current?.runKeyboardAction(passthroughAction);
  if (passthroughAction === "dictation-confirm" && result !== true) return DECLINED;
}

/** Runs the composer's keyboard actions; it sits inside the composer's action scope. */
function ComposerKeyboardRegistration(props: ComposerKeyboardActionArgs) {
  useComposerKeyboardActions(COMPOSER_KEYBOARD_ACTIONS, (invocation) =>
    runComposerKeyboardAction(invocation, props),
  );
  return null;
}

function ComposerAutocomplete(props: React.ComponentProps<typeof AutocompletePopover>) {
  const { isActiveComposer } = useComposerKeyboardScope();
  return <AutocompletePopover {...props} visible={isActiveComposer && props.visible} />;
}

function resolveMessageInputPassthroughAction(
  actionId: string,
): MessageInputKeyboardActionKind | null {
  switch (actionId) {
    case "paseo/message-input.dictation-confirm":
      return "dictation-confirm";
    case "paseo/message-input.dictation-toggle":
      return "dictation-toggle";
    case "paseo/message-input.voice-toggle":
      return "voice-toggle";
    case "paseo/message-input.voice-mute-toggle":
      return "voice-mute-toggle";
    default:
      return null;
  }
}

interface ImageAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "image" }>;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openLabel: string;
  removeLabel: string;
}

function ImageAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
  openLabel,
  removeLabel,
}: ImageAttachmentPillProps) {
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [onOpen, attachment]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-image-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openLabel}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentThumbnail metadata={attachment.metadata} />
    </AttachmentPill>
  );
}

interface GithubAttachmentPillProps {
  attachment: Extract<
    ComposerAttachment,
    { kind: "forge_change_request" | "forge_issue" | "github_pr" | "github_issue" }
  >;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
  openLabel: (kind: string, numberLabel: string) => string;
  removeLabel: (kind: string, numberLabel: string) => string;
}

function GithubAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
  openLabel,
  removeLabel,
}: GithubAttachmentPillProps) {
  const item = attachment.item;
  const presentation = getForgePresentation(item.forge ?? "github");
  const isChangeRequest = item.kind === "change_request";
  const kindLabel = isChangeRequest ? presentation.changeRequestAbbrev : "issue";
  const subtitleKind = isChangeRequest ? presentation.changeRequestAbbrev : "Issue";
  const numberPrefix = isChangeRequest ? presentation.numberPrefix : presentation.issueNumberPrefix;
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [onOpen, attachment]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  return (
    <AttachmentPill
      testID="composer-github-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel={openLabel(kindLabel, `${numberPrefix}${item.number}`)}
      removeAccessibilityLabel={removeLabel(kindLabel, `${numberPrefix}${item.number}`)}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={isChangeRequest ? githubPrPillIcon : githubIssuePillIcon}
        title={item.title}
        subtitle={`${subtitleKind} ${numberPrefix}${item.number}`}
      />
    </AttachmentPill>
  );
}

interface PastedTextAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "pasted_text" }>;
  index: number;
  disabled: boolean;
  onOpen: (attachment: ComposerAttachment) => void;
  onRemove: (index: number) => void;
}

function PastedTextAttachmentPill({
  attachment,
  index,
  disabled,
  onOpen,
  onRemove,
}: PastedTextAttachmentPillProps) {
  const handleOpen = useCallback(() => {
    onOpen(attachment);
  }, [attachment, onOpen]);
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [index, onRemove]);
  return (
    <AttachmentPill
      testID="composer-pasted-text-attachment-pill"
      onOpen={handleOpen}
      onRemove={handleRemove}
      openAccessibilityLabel="Inspect pasted text"
      removeAccessibilityLabel="Remove pasted text"
      disabled={disabled}
    >
      <AttachmentLabel
        icon={filePillIcon}
        title="Pasted text"
        subtitle={`${attachment.codePointCount.toLocaleString()} characters · ${attachment.logicalLineCount.toLocaleString()} lines`}
      />
    </AttachmentPill>
  );
}

interface FileAttachmentPillProps {
  attachment: Extract<ComposerAttachment, { kind: "file" }>;
  index: number;
  disabled: boolean;
  onRemove: (index: number) => void;
  removeLabel: string;
}

function FileAttachmentPill({
  attachment,
  index,
  disabled,
  onRemove,
  removeLabel,
}: FileAttachmentPillProps) {
  const { t } = useTranslation();
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [onRemove, index]);
  const fileName = attachment.attachment.fileName;
  return (
    <AttachmentPill
      testID="composer-file-attachment-pill"
      onOpen={noopCallback}
      onRemove={handleRemove}
      openAccessibilityLabel={fileName}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={filePillIcon}
        title={fileName}
        subtitle={getFileTypeLabel(fileName) ?? t("message.attachments.file")}
      />
    </AttachmentPill>
  );
}

interface WorkspaceFileAttachmentPillProps {
  attachment: WorkspaceFileComposerAttachment;
  index: number;
  disabled: boolean;
  onRemove: (index: number) => void;
  removeLabel: string;
}

function WorkspaceFileAttachmentPill({
  attachment,
  index,
  disabled,
  onRemove,
  removeLabel,
}: WorkspaceFileAttachmentPillProps) {
  const handleRemove = useCallback(() => {
    onRemove(index);
  }, [index, onRemove]);
  const fileName = attachment.path.split("/").pop() ?? attachment.path;
  return (
    <AttachmentPill
      testID="composer-workspace-file-attachment-pill"
      onOpen={noopCallback}
      onRemove={handleRemove}
      openAccessibilityLabel={fileName}
      removeAccessibilityLabel={removeLabel}
      disabled={disabled}
    >
      <AttachmentLabel
        icon={filePillIcon}
        title={fileName}
        subtitle={getWorkspaceFileAttachmentSubtitle(attachment)}
      />
    </AttachmentPill>
  );
}

interface ComposerProps {
  agentId: string;
  serverId: string;
  workspaceId?: string | null;
  isPaneFocused: boolean;
  onSubmitMessage?: (payload: MessagePayload) => Promise<void>;
  /** Workspace-create equivalent of the direct session presentation lease. */
  submissionPresentationController?: ComposerSubmissionPresentationController;
  onClientSlashCommand?: (command: ClientSlashCommand) => Promise<void>;
  /** When true, the submit button is enabled even without text or images (e.g. external attachment selected). */
  hasExternalContent?: boolean;
  /** When true, the composer can submit even with no text or attachments. */
  allowEmptySubmit?: boolean;
  /** Optional accessibility label for the primary submit button. */
  submitButtonAccessibilityLabel?: string;
  /** Optional testID for the primary submit button. */
  submitButtonTestID?: string;
  submitIcon?: "arrow" | "return";
  /** Externally controlled loading state. When true, disables the submit button. */
  isSubmitLoading?: boolean;
  /** Disables the submit button without locking the draft, so the text stays editable. */
  /** When true, waits for pasted forge links to resolve before enabling submit. */
  waitForForgeAutoAttachOnSubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  /** When true, blurs the input immediately when submitting. */
  blurOnSubmit?: boolean;
  textSource: ComposerTextSource;
  onChangeText: (text: string) => void;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  attachmentScopeKeys?: readonly string[];
  onOpenWorkspaceAttachment?: (attachment: WorkspaceComposerAttachment) => void;
  onChangeAttachments: (updater: AttachmentListUpdater) => void;
  onForgeChangeRequestDetected?: () => void;
  onForgeChangeRequestAutoAttach?: (item: ForgeSearchItem) => void;
  cwd: string;
  getDraftRevision: () => number;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  /** Optional persisted draft owner for durable submission recovery binding. */
  submissionBinding?: DraftSubmissionBinding;
  submissionSnapshot?: DraftSubmissionSnapshot | null;
  /** False until the persisted draft has hydrated; recovery readiness waits. */
  isDraftHydrated?: boolean;
  /** When true, auto-focuses the text input on web. */
  autoFocus?: boolean;
  /** Changing this value requests focus again while autoFocus remains true. */
  autoFocusKey?: string;
  /** Callback to expose a focus function to parent components (desktop only). */
  onFocusInput?: (focus: () => void) => void;
  /** Draft context for listing commands before an agent exists. Omitted for running agents. */
  commandDraft?: DraftCommandTarget;
  /** Called when a message is about to be sent (any path: keyboard, dictation, queued). */
  onMessageSent?: () => void;
  onComposerHeightChange?: (height: number) => void;
  onAttentionInputFocus?: () => void;
  onAttentionPromptSend?: () => void;
  /** Controlled agent controls rendered in input area (draft flows). */
  agentControls?: DraftAgentControlsProps;
  /** Extra styles merged onto the message input wrapper (e.g. elevated background). */
  inputWrapperStyle?: import("react-native").ViewStyle;
  /** Optional panel/container layout breakpoint. Defaults to the screen breakpoint. */
  isCompactLayout?: boolean;
  /**
   * What this composer is for. Terminal drops the chat-agent affordances and
   * uses the terminal font; see `@/composer/input-mode`. Callers set the mode
   * and nothing else — never branch on it at the call site.
   */
  inputMode?: ComposerInputMode;
  /** Renders the current text as static text on the same surface, for content there is nothing to type into. */
  readOnly?: boolean;
  /** Replaces the submit icon with this label, still inside the composer's own toolbar row. */
  submitLabel?: string;
  /** Overrides the mode's default placeholder, for text only the caller can build. */
  placeholder?: string;
  /**
   * The host that also lays out the dock and chrome shares this session so its
   * fullscreen state and the composer's agree. Defaults to the tab's session for
   * `inputMode`.
   */
  editingSession?: ComposerEditingSession;
  /** Caller-owned submission error rendered in the composer's shared error slot. */
  error?: string | null;
}

const StableMessageInput = memo(MessageInput);

interface ComposerAutocompleteHandle {
  onKeyPress: (event: ComposerKeyPressEvent) => boolean;
}

function ComposerAutocompleteBinding({
  text,
  cursor,
  recall,
  configuration,
  inputRef,
  children,
  anchorStyle,
  show,
  ref,
}: {
  text: ComposerTextSource;
  cursor: StoreApi<number>;
  recall: ComposerRecall;
  configuration: Omit<
    Parameters<typeof useAgentAutocomplete>[0],
    "userInput" | "cursorIndex" | "onAutocompleteApplied"
  >;
  inputRef: React.RefObject<MessageInputRef | null>;
  children: React.ReactNode;
  anchorStyle: React.ComponentProps<typeof View>["style"];
  show: boolean;
  ref: React.Ref<ComposerAutocompleteHandle>;
}) {
  const userInput = useSyncExternalStore(text.subscribe, text.getSnapshot, text.getSnapshot);
  const cursorIndex = useStore(cursor);
  const autocomplete = useAgentAutocomplete({
    ...configuration,
    userInput,
    cursorIndex: Math.min(cursorIndex, userInput.length),
    onAutocompleteApplied: () => inputRef.current?.focus(),
  });
  // A recalled message is sent as is; its leading `/command` must not open the picker.
  const isShown = show && !recall.isShowing(userInput);
  const handleKeyPress = autocomplete.onKeyPress;
  useImperativeHandle(ref, () => ({ onKeyPress: (event) => isShown && handleKeyPress(event) }), [
    isShown,
    handleKeyPress,
  ]);
  const selectOption = autocomplete.onSelectOption;
  const onSelect = useCallback(
    (option: AutocompleteOption) => selectOption(option, inputRef.current?.getInputSnapshot()),
    [selectOption, inputRef],
  );
  return (
    <ComposerAutocomplete
      visible={autocomplete.isVisible && isShown}
      anchorStyle={anchorStyle}
      options={autocomplete.options}
      selectedIndex={autocomplete.selectedIndex}
      onSelect={onSelect}
      status={autocomplete.status}
    >
      {children}
    </ComposerAutocomplete>
  );
}

function ComposerForgeBinding({
  text,
  configuration,
  ref,
  onResolvingChange,
}: {
  text: ComposerTextSource;
  configuration: Omit<Parameters<typeof useComposerForgeAutoAttach>[0], "text">;
  ref: React.Ref<ReturnType<typeof useComposerForgeAutoAttach>>;
  onResolvingChange: (resolving: boolean) => void;
}) {
  const value = useSyncExternalStore(text.subscribe, text.getSnapshot, text.getSnapshot);
  const binding = useComposerForgeAutoAttach({ ...configuration, text: value });
  useImperativeHandle(ref, () => binding, [binding]);
  useLayoutEffect(
    () => onResolvingChange(binding.isResolving),
    [binding.isResolving, onResolvingChange],
  );
  return null;
}

interface ComposerCancelButtonProps {
  discGlyphSize: number;
  cancelButtonStyle: (state: PressableStateCallbackType) => object[];
  handleCancelAgent: () => void;
  isConnected: boolean;
  isCancellingAgent: boolean;
  agentInterruptKeys: ReturnType<typeof useShortcutKeys>;
  t: TFunction;
}

function ComposerCancelButton({
  discGlyphSize,
  cancelButtonStyle,
  handleCancelAgent,
  isConnected,
  isCancellingAgent,
  agentInterruptKeys,
  t,
}: ComposerCancelButtonProps) {
  const accessibilityLabel = isCancellingAgent
    ? t("composer.cancel.cancelingAgent")
    : t("composer.cancel.stopAgent");
  const icon = isCancellingAgent ? (
    <LoadingSpinner size="small" color="white" />
  ) : (
    <Square size={discGlyphSize} color="white" fill="white" />
  );
  const shortcutNode = agentInterruptKeys ? <Shortcut chord={agentInterruptKeys} /> : null;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={handleCancelAgent}
        disabled={!isConnected}
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        style={cancelButtonStyle}
      >
        <View style={styles.cancelButtonDisc}>{icon}</View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{t("composer.cancel.interrupt")}</Text>
          {shortcutNode}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

interface ComposerVoiceModeButtonProps {
  glyph: ToolbarGlyph;
  handleToggleRealtimeVoice: () => void;
  isConnected: boolean;
  isVoiceSwitching: boolean;
  realtimeVoiceButtonStyle: (
    state: PressableStateCallbackType & { hovered?: boolean },
  ) => (object | undefined)[];
  voiceToggleKeys: ReturnType<typeof useShortcutKeys>;
  t: TFunction;
}

/** Whether voice mode can take the trailing disc; MessageInput decides when it does. */
function offersVoiceMode(input: {
  isVoiceModeForAgent: boolean;
  hasAgent: boolean;
  isAgentRunning: boolean;
  showVoice: boolean;
}): boolean {
  return input.showVoice && !input.isVoiceModeForAgent && input.hasAgent && !input.isAgentRunning;
}

function ComposerVoiceModeButton({
  glyph,
  handleToggleRealtimeVoice,
  isConnected,
  isVoiceSwitching,
  realtimeVoiceButtonStyle,
  voiceToggleKeys,
  t,
}: ComposerVoiceModeButtonProps) {
  const shortcutNode = voiceToggleKeys ? <Shortcut chord={voiceToggleKeys} /> : null;
  const renderTriggerContent = useCallback(
    ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => {
      const colorMapping =
        toolbarGlyphTone(glyph, Boolean(hovered)) === "foreground"
          ? iconForegroundMapping
          : iconForegroundMutedMapping;
      return (
        <View style={styles.voiceModeDisc}>
          {isVoiceSwitching ? (
            <LoadingSpinner size="small" color="white" />
          ) : (
            <ThemedAudioLines
              size={glyph.size}
              strokeWidth={glyph.strokeWidth}
              uniProps={colorMapping}
            />
          )}
        </View>
      );
    },
    [glyph, isVoiceSwitching],
  );
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={handleToggleRealtimeVoice}
        disabled={!isConnected || isVoiceSwitching}
        accessibilityLabel={t("composer.voice.enableVoiceMode")}
        accessibilityRole="button"
        style={realtimeVoiceButtonStyle}
      >
        {renderTriggerContent}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{t("composer.voice.voiceMode")}</Text>
          {shortcutNode}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

// A plugin modal can refuse to close; the request then tries the cursor anyway and settles.
const OVERLAY_CLOSE_TIMEOUT_MS = 1_000;

function closedWithin(closed: Promise<void>, timeoutMs: number): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timeout = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([closed, expired]).finally(() => clearTimeout(timeout));
}

/** Only the agent list can cover a screen outside a workspace: the Explorer lives in the workspace. */
function isMobilePanelCoveringHost(target: MobilePanelView, host: PaneHost | null): boolean {
  if (target === "agent-list") return true;
  if (host === null) return false;
  return target !== (host === "explorer" ? "file-explorer" : "agent");
}

export function Composer({ isPaneFocused, ...props }: ComposerProps) {
  // A compact overlay panel (agent list, explorer) covers the pane without taking its
  // focus. The composer gives up input from the moment the user asks for the panel,
  // not when its motion settles, so the exit action and autocomplete never race it.
  // Pane focus stays put, so the keyboard the panel dismisses is a blur in the
  // user's own pane: closing the panel does not bring focus back.
  const isCompact = useIsCompactFormFactor();
  const paneHost = usePaneHost();
  const mobilePanelTarget = usePanelStore((state) => state.mobilePanel.target);
  const coveredByOverlayPanel = isCompact && isMobilePanelCoveringHost(mobilePanelTarget, paneHost);
  // Search from the sidebar uses the center pane as its context.
  const commandCenterPanel = mobilePanelTarget === "agent-list" ? "agent" : mobilePanelTarget;
  const coveredForCommandCenter =
    isCompact && isMobilePanelCoveringHost(commandCenterPanel, paneHost);
  // Desktop Settings covers the workspace, which stays mounted beneath it.
  const coveredBySettings = useSettingsCoversWorkspace();
  const isActiveComposer = isPaneFocused && !coveredByOverlayPanel && !coveredBySettings;
  return (
    <ComposerKeyboardScopeProvider
      isPaneFocused={isPaneFocused}
      isActiveComposer={isActiveComposer}
      isCommandCenterTarget={isPaneFocused && !coveredForCommandCenter}
    >
      <OverlayDismissalScope>
        <RenderProfile id="ComposerContent">
          <ComposerContent {...props} />
        </RenderProfile>
      </OverlayDismissalScope>
    </ComposerKeyboardScopeProvider>
  );
}

type ComposerContentProps = Omit<ComposerProps, "isPaneFocused">;

const ComposerContent = memo(ComposerContentImpl);

// oxlint-disable-next-line complexity
function ComposerContentImpl({
  agentId,
  serverId,
  workspaceId,
  onSubmitMessage,
  submissionPresentationController,
  onClientSlashCommand,
  hasExternalContent = false,
  allowEmptySubmit = false,
  submitButtonAccessibilityLabel,
  submitButtonTestID,
  submitIcon = "arrow",
  isSubmitLoading = false,
  waitForForgeAutoAttachOnSubmit = false,
  submitBehavior = "clear",
  blurOnSubmit = false,
  textSource,
  onChangeText,
  textReplacement,
  attachments,
  attachmentScopeKeys = EMPTY_ATTACHMENT_SCOPE_KEYS,
  onOpenWorkspaceAttachment,
  onChangeAttachments,
  onForgeChangeRequestDetected,
  onForgeChangeRequestAutoAttach,
  cwd,
  getDraftRevision,
  clearDraft,
  submissionBinding,
  submissionSnapshot = null,
  isDraftHydrated = true,
  autoFocus = false,
  autoFocusKey,
  onFocusInput,
  commandDraft,
  onMessageSent,
  onComposerHeightChange,
  onAttentionInputFocus,
  onAttentionPromptSend,
  agentControls,
  inputWrapperStyle,
  isCompactLayout: isCompactLayoutOverride,
  inputMode = "chat",
  editingSession: providedEditingSession,
  error: externalError,
  readOnly = false,
  submitLabel,
  placeholder,
}: ComposerContentProps) {
  const mode = resolveComposerInputMode(inputMode);
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const agentDirectoryStatus = useHostRuntimeAgentDirectoryStatus(serverId);
  const toast = useToast();
  const toastErrorRef = useRef(toast.error);
  toastErrorRef.current = toast.error;
  const lastDockHeightRef = useRef<number | null>(null);
  const voice = useVoiceOptional();
  const voiceToggleKeys = useShortcutKeys("paseo/message-input.voice-toggle");
  const agentInterruptKeys = useShortcutKeys("paseo/agent.interrupt");
  const isDictationReady = useIsDictationReady({
    serverId,
    isConnected,
    agentDirectoryStatus,
  });

  const { settings: appSettings } = useAppSettings();

  const agentState = useSessionStore(useShallow(buildAgentStateSelector(serverId, agentId)));
  const supportsProviderSwitching = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSwitching === true,
  );
  const rawStagedSwitch = useStagedProviderSwitch(serverId, agentId);
  const isStagedSwitchInFlight = useIsStagedProviderSwitchInFlight(serverId, agentId);
  const failedStartupSettings = useFailedStartupSettings(serverId, agentId);
  const stagedSwitch =
    supportsProviderSwitching &&
    rawStagedSwitch &&
    agentState.provider &&
    rawStagedSwitch.provider !== agentState.provider
      ? rawStagedSwitch
      : null;
  const { entries: providerSnapshotEntries } = useProvidersSnapshot(serverId, { cwd });
  const stagedProviderLabel = stagedSwitch
    ? resolveProviderLabel(stagedSwitch.provider, providerSnapshotEntries)
    : null;
  const providerLabel = useCallback(
    (provider: string) => resolveProviderLabel(provider, providerSnapshotEntries),
    [providerSnapshotEntries],
  );

  useEffect(() => {
    if (
      rawStagedSwitch &&
      agentState.provider &&
      rawStagedSwitch.provider === agentState.provider &&
      !isStagedProviderSwitchInFlight(serverId, agentId)
    ) {
      clearStagedProviderSwitch(serverId, agentId);
    }
  }, [agentId, agentState.provider, rawStagedSwitch, serverId]);

  const handleCancelStagedSwitch = useCallback(() => {
    clearStagedProviderSwitch(serverId, agentId);
    setSendError(null);
  }, [agentId, serverId]);

  const handleRetryFailedStartupSettings = useCallback(() => {
    setSendError(null);
    void getHostRuntimeStore().recoverFailedStartupSettings(serverId, agentId, "retry");
  }, [agentId, serverId]);

  const handleDismissFailedStartupSettings = useCallback(() => {
    setSendError(null);
    void getHostRuntimeStore().recoverFailedStartupSettings(serverId, agentId, "discard");
  }, [agentId, serverId]);

  const isCompactFormFactor = useIsCompactFormFactor();
  const { width: viewportWidth } = useViewportSnapshot();
  const isCompactLayout = resolveCompactLayout({
    override: isCompactLayoutOverride,
    formFactor: isCompactFormFactor,
    viewportWidth,
  });
  const controlSizing = controlSizingForLayout(isCompactFormFactor);
  const toolbarGlyph = toolbarGlyphsFor(controlSizing).icon;
  const discGlyphSize = TOOLBAR_DISC_GLYPH_SIZES[controlSizing];
  const isDesktopWebBreakpoint = resolveIsDesktopWebBreakpoint(isCompactFormFactor);
  const { finePointer: hasFinePointer } = usePointerCapabilities();
  const isDesktopLayout = resolveIsDesktopWebBreakpoint(isCompactLayout);
  const messagePlaceholder = resolveMessagePlaceholder(inputMode, isDesktopLayout, t, placeholder);
  const workspaceAttachments = useWorkspaceAttachmentsForScopes(attachmentScopeKeys);
  const attachmentScopeIdentity = attachmentScopeKeys.join("\u0000");
  const attachmentScopeIdentityRef = useRef(attachmentScopeIdentity);
  attachmentScopeIdentityRef.current = attachmentScopeIdentity;
  const {
    selectedAttachments,
    buildOutgoingAttachments,
    removeAttachment,
    openAttachment,
    beginSubmit,
    completeSubmit,
    resetSuppression,
  } = composerWorkspaceAttachment.useBinding({
    normalAttachments: attachments,
    workspaceAttachments,
    onOpenWorkspaceAttachment,
  });
  const sourceLockRef = useRef(false);
  const setSelectedAttachments = useCallback(
    (updater: Parameters<typeof onChangeAttachments>[0]) => {
      if (sourceLockRef.current) return;
      onChangeAttachments(updater);
    },
    [onChangeAttachments],
  );
  const selectedAttachmentsRef = useRef(selectedAttachments);
  useEffect(() => {
    selectedAttachmentsRef.current = selectedAttachments;
  }, [selectedAttachments]);
  const checkoutStatusQuery = useCheckoutStatusQuery({ serverId, cwd });
  const supportsForgeSearch = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.forgeSearch === true,
  );
  const supportsUploadedImageAttachments = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.uploadedImageAttachments === true,
  );
  const forgeAutoAttachRef = useRef<ReturnType<typeof useComposerForgeAutoAttach>>(null);
  const [isForgeResolving, setIsForgeResolving] = useState(false);
  const forgeConfiguration = useMemo(
    () => ({
      // A mode without attachments sends text as written, so links stay text.
      enabled: mode.showAttachments,
      remoteUrl: resolveCheckoutRemoteUrl(checkoutStatusQuery.status),
      attachments,
      client,
      isConnected,
      serverId,
      cwd,
      supportsForgeSearch,
      setAttachments: setSelectedAttachments,
      onChangeRequestDetected: onForgeChangeRequestDetected,
      onChangeRequestAdded: onForgeChangeRequestAutoAttach,
    }),
    [
      mode.showAttachments,
      checkoutStatusQuery.status,
      attachments,
      client,
      isConnected,
      serverId,
      cwd,
      supportsForgeSearch,
      setSelectedAttachments,
      onForgeChangeRequestDetected,
      onForgeChangeRequestAutoAttach,
    ],
  );
  const cursor = useMemo(() => createStore<number>(() => 0), []);
  const cursorPublication = useMemo(
    () => new AfterPaintPublication<number>((position) => cursor.setState(position)),
    [cursor],
  );
  useEffect(() => () => cursorPublication.cancel(), [cursorPublication]);
  const autocompleteRef = useRef<ComposerAutocompleteHandle>(null);
  const recall = useMemo(() => new ComposerRecall(), []);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isPreparingSubmission, setIsPreparingSubmission] = useState(false);
  const directSubmissionOwnersRef = useRef(new Set<string>());
  const [executingSubmissionCheckpointIds, setExecutingSubmissionCheckpointIds] = useState(
    () => new Set<string>(),
  );
  const [pendingFiles, setPendingFiles] = useState<PendingFileAttachment[]>([]);
  const [failedFiles, setFailedFiles] = useState<FailedFileAttachment[]>([]);
  const nextPendingFileId = useRef(0);
  const pendingAttachmentReferenceOwnersRef = useRef(new Set<string>());
  const [pendingNativeImagePastes, setPendingNativeImagePastes] = useState(0);
  const [pendingWebPastes, setPendingWebPastes] = useState(0);
  const editingSession = useComposerEditingSession(inputMode, providedEditingSession);
  const isFullscreen = useComposerFullscreen(editingSession);
  const currentComposerText = useSyncExternalStore(
    textSource.subscribe,
    textSource.getSnapshot,
    textSource.getSnapshot,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const [isGithubPickerOpen, setIsGithubPickerOpen] = useState(false);
  const [githubSearchQuery, setGithubSearchQuery] = useState("");
  const [lightboxMetadata, setLightboxMetadata] = useState<AttachmentMetadata | null>(null);
  const [pastedTextInspectorTarget, setPastedTextInspectorTarget] =
    useState<PastedTextInspectorTarget | null>(null);
  const recoveryRestoreSnapshot = submissionBinding?.captureRestore() ?? null;
  const {
    records: submissionRecoveryRecords,
    state: recoveryInspectionState,
    refresh: refreshReviewableSubmissions,
    inspectPendingDraft,
  } = useSubmissionRecovery({
    serverId,
    agentId,
    workspaceId: workspaceId ?? null,
    cwd,
    boundCheckpointId: recoveryRestoreSnapshot?.submissionCheckpointId ?? null,
    boundDraftOccurrenceKey: recoveryRestoreSnapshot?.draftOccurrenceKey ?? null,
  });
  const composerOwnerIdentity = createComposerOwnerIdentity({
    serverId,
    agentId,
    workspaceId,
    cwd,
  });
  const composerOwnerRef = useRef<ComposerOwnerSnapshot>({
    identity: composerOwnerIdentity,
    epoch: 0,
  });
  if (composerOwnerRef.current.identity !== composerOwnerIdentity) {
    composerOwnerRef.current = {
      identity: composerOwnerIdentity,
      epoch: composerOwnerRef.current.epoch + 1,
    };
  }
  const composerOwner = composerOwnerRef.current;
  const [submissionRecoveryInspectorTarget, setSubmissionRecoveryInspectorTarget] =
    useState<SubmissionRecoveryRecord | null>(null);
  const [submissionRecoveryHistoryOpen, setSubmissionRecoveryHistoryOpen] = useState(false);
  const submissionRecoveryInspectorRecord = useMemo(() => {
    const target = submissionRecoveryInspectorTarget;
    if (!target || !matchesComposerOwner(target, composerOwner)) return null;
    return submissionRecoveryRecords.find((record) => record.id === target.id) ?? target;
  }, [composerOwner, submissionRecoveryInspectorTarget, submissionRecoveryRecords]);
  const inspectorCanStartFresh = Boolean(submissionRecoveryInspectorRecord && submissionBinding);
  const attachButtonRef = useRef<View | null>(null);
  const messageInputRef = useRef<MessageInputRef>(null);
  const fullscreenSubmitExitRef = useRef<{
    owner: ComposerOwnerSnapshot;
    session: typeof editingSession;
  } | null>(null);
  const captureSubmitFullscreenExit = useCallback(
    (wasFullscreen: boolean) => {
      fullscreenSubmitExitRef.current = wasFullscreen
        ? { owner: composerOwner, session: editingSession }
        : null;
    },
    [composerOwner, editingSession],
  );
  const directPresentation = useSessionStore((state) =>
    findMessageSubmissionPresentation(
      state.sessions[serverId]?.messageSubmissions.get(agentId),
      composerOwner.identity,
    ),
  );
  const isPreparingDirectSubmissionPresentation = directPresentation?.phase === "preparing";
  const hasLegacyDirectSubmissionPresentation = directPresentation?.compatibility === "legacy";
  const hasLatentSubmissionPresentation =
    isPreparingDirectSubmissionPresentation ||
    // A legacy host has no canonical acknowledgement to replace this exact
    // lease. Keep its cleared source masked across a remount until its RPC
    // settles; canonical dispatches can safely accept the next draft.
    hasLegacyDirectSubmissionPresentation ||
    (submissionPresentationController !== undefined && isSubmitLoading);
  const hasOwnedDirectSubmission =
    directPresentation !== null || directSubmissionOwnersRef.current.has(composerOwner.identity);
  const isExecutingSubmissionCheckpoint =
    submissionSnapshot?.submissionCheckpointId != null &&
    executingSubmissionCheckpointIds.has(submissionSnapshot.submissionCheckpointId);
  const boundSubmissionRecovery = useMemo(
    () =>
      findBoundSubmissionRecovery({
        records: submissionRecoveryRecords,
        owner: composerOwner,
        snapshot: submissionSnapshot,
      }),
    [composerOwner, submissionRecoveryRecords, submissionSnapshot],
  );
  const clearAcceptedInput = useCallback(() => {
    messageInputRef.current?.replaceTextInternally("", { start: 0, end: 0 });
    setSelectedAttachments([]);
    setSendError(null);
  }, [setSelectedAttachments]);
  const reportAcceptedCleanupError = useCallback(() => {
    setSendError("Paseo could not save the cleared draft. Reload to check it again.");
  }, []);
  const acceptedCleanup = useAcceptedDraftCleanup({
    ownerEpoch: composerOwner.epoch,
    binding: submissionBinding,
    snapshot: submissionSnapshot,
    record: boundSubmissionRecovery,
    canInspect:
      isDraftHydrated && recoveryInspectionState === "ready" && !isExecutingSubmissionCheckpoint,
    onCleared: clearAcceptedInput,
    onStorageError: reportAcceptedCleanupError,
  });
  const acceptedCleanupPending = acceptedCleanup === "loading";
  const acceptedCleanupPendingRef = useRef(acceptedCleanupPending);
  acceptedCleanupPendingRef.current = acceptedCleanupPending;

  const occurrenceSubmissionRecoveries = useMemo(
    () =>
      findOccurrenceSubmissionRecoveries({
        records: submissionRecoveryRecords,
        owner: composerOwner,
        snapshot: submissionSnapshot,
      }),
    [composerOwner, submissionRecoveryRecords, submissionSnapshot],
  );
  const hasUnresolvedSubmissionCheckpoint = useMemo(() => {
    if (!submissionSnapshot?.submissionCheckpointId) return false;
    if (isExecutingSubmissionCheckpoint) return false;
    if (recoveryInspectionState === "loading") return false;
    return (
      recoveryInspectionState === "error" ||
      !boundSubmissionRecovery ||
      boundSubmissionRecovery.state === "retired"
    );
  }, [
    boundSubmissionRecovery,
    isExecutingSubmissionCheckpoint,
    recoveryInspectionState,
    submissionSnapshot,
  ]);
  const reviewableSubmissions = useMemo(() => {
    const unresolved = selectReviewableComposerSubmissions({
      records: submissionRecoveryRecords,
      serverId,
      agentId,
    });
    const inspectableOccurrences = occurrenceSubmissionRecoveries.filter(
      (record) =>
        record.state !== "retired" && getSubmissionRecoveryInspectionState(record) !== null,
    );
    const visible = [...unresolved, ...inspectableOccurrences];
    return Array.from(new Map(visible.map((record) => [record.id, record])).values())
      .filter((record) => !executingSubmissionCheckpointIds.has(record.id))
      .filter((record) => record.dismissedAt === undefined);
  }, [
    agentId,
    executingSubmissionCheckpointIds,
    occurrenceSubmissionRecoveries,
    serverId,
    submissionRecoveryRecords,
  ]);
  const historicalSubmissions = useMemo(
    () =>
      submissionRecoveryRecords
        .filter((record) => record.dismissedAt !== undefined)
        .sort(
          (left, right) =>
            (right.dismissedAt ?? right.updatedAt) - (left.dismissedAt ?? left.updatedAt),
        ),
    [submissionRecoveryRecords],
  );
  const pendingFilesForCurrentOwner = useMemo(
    () => pendingFiles.filter((entry) => entry.ownerIdentity === composerOwner.identity),
    [composerOwner.identity, pendingFiles],
  );
  const failedFilesForCurrentOwner = useMemo(
    () => failedFiles.filter((entry) => entry.ownerIdentity === composerOwner.identity),
    [composerOwner.identity, failedFiles],
  );
  const isUploadingFile = pendingFilesForCurrentOwner.length > 0;
  // React state does not synchronously disable a second pointer/key event. Keep
  // the preparation/send ownership in a ref so two same-tick sends cannot mint
  // two durable message identities for one visible snapshot. Each lock carries
  // its exact lifecycle token and draft occurrence so an older completion can
  // never release a newer attempt, while an explicit fresh workspace draft can
  // release only the superseded occurrence.
  const submissionInFlightOwnersRef = useRef<Map<string, ComposerSubmissionOwnerLock>>(new Map());
  // A previous target can finish preparing after navigation. Track ownership
  // separately from the rendered loading flag so its cleanup cannot turn off
  // the indicator for a newer target's submission.
  const preparingSubmissionOwnersRef = useRef<Map<string, ComposerSubmissionOwnerLock>>(new Map());
  const pendingWebPasteOperationsRef = useRef(0);
  useEffect(() => {
    setIsPreparingSubmission(preparingSubmissionOwnersRef.current.has(composerOwner.identity));
  }, [composerOwner.identity]);
  const pluginAttachments = usePluginAttachmentPicker({
    serverId,
    attachments,
    onChangeAttachments: setSelectedAttachments,
    anchorRef: attachButtonRef,
  });
  const installedPluginClientSlashCommands = usePluginClientSlashCommands({
    serverId,
    workspaceId,
    agentId,
  });
  // A promoted direct submission has fenced its source and clears it before
  // transport. Keep only pre-dispatch work exclusive so a held RPC does not
  // prevent the next draft, while deferred preparation still owns its source.
  const isSourceLocked =
    hasLatentSubmissionPresentation || (isPreparingSubmission && !hasOwnedDirectSubmission);
  sourceLockRef.current = isSourceLocked;
  const isComposerLocked =
    resolveIsComposerLocked(submitBehavior, isSubmitLoading) ||
    isSourceLocked ||
    !isDraftHydrated ||
    acceptedCleanupPending;
  const setUserInput = useCallback(
    (text: string) => {
      if (isSourceLocked) return;
      onChangeText(text);
    },
    [isSourceLocked, onChangeText],
  );
  // One switch for every client-side command, built-in or plugin, on the send and queue paths.
  const handlesClientCommands = mode.runsClientCommands;
  const pluginClientSlashCommands = handlesClientCommands
    ? installedPluginClientSlashCommands
    : NO_PLUGIN_CLIENT_SLASH_COMMANDS;

  const replaceUserInput = useCallback(
    (text: string, selection?: { start: number; end: number }) => {
      if (isSourceLocked) return;
      if (messageInputRef.current) {
        messageInputRef.current.replaceText(text, selection);
        return;
      }
      onChangeText(text);
    },
    [isSourceLocked, onChangeText],
  );

  const insertUserInput = useCallback(
    (text: string) => {
      if (isSourceLocked) return;
      const input = messageInputRef.current;
      if (!input) {
        onChangeText(textSource.getSnapshot() + text);
        return;
      }
      const inserted = insertAtSelection(input.getInputSnapshot(), text);
      input.replaceText(inserted.text, inserted.selection);
    },
    [isSourceLocked, onChangeText, textSource],
  );
  const isInputLive = useIsInputLive(messageInputRef);
  const isPanelActive = useRetainedPanelActive();
  const { isActiveComposer, reportInputFocus } = useComposerKeyboardScope();
  const inputRevealed = isPanelActive && isActiveComposer;
  const isActiveComposerRef = useRef(isActiveComposer);
  isActiveComposerRef.current = isActiveComposer;
  const isInputRevealed = useCallback(
    () => isInputLive() && isActiveComposerRef.current,
    [isInputLive],
  );
  const dismissOverlays = useDismissOverlays();
  const latestFocusRef = useRef<Promise<void> | null>(null);
  const takeInputFocus = useCallback(
    (options?: ComposerFocusOptions) => {
      const isFocused = () => messageInputRef.current?.isFocused() ?? false;
      const place = () => {
        messageInputRef.current?.focus();
        if (options?.selection) messageInputRef.current?.setSelection(options.selection);
      };
      // The sheets, menus and modals this composer opened would otherwise cover the cursor, or take
      // focus back as they close.
      const request: Promise<void> = closedWithin(dismissOverlays(), OVERLAY_CLOSE_TIMEOUT_MS).then(
        () => {
          // A newer request decides where the cursor goes, and this one ends with it.
          const latest = latestFocusRef.current;
          if (latest && latest !== request) return latest;
          if (isNative) {
            place();
            // A native input refuses focus without saying so, such as while dictation holds it.
            if (!isFocused()) throw new Error("The composer input could not take focus.");
            return;
          }
          return new Promise<void>((resolve, reject) => {
            focusWithRetries({
              focus: place,
              isFocused,
              onSuccess: resolve,
              onTimeout: () => reject(new Error("The composer input could not take focus.")),
            });
          });
        },
      );
      latestFocusRef.current = request;
      return request;
    },
    [dismissOverlays],
  );
  const isComposerLockedRef = useRef(isComposerLocked);
  isComposerLockedRef.current = isComposerLocked;
  const composerInput = useMemo<ComposerInput>(
    () => ({
      locked: isComposerLocked,
      isLocked: () => isComposerLockedRef.current,
      isLive: isInputLive,
      revealed: inputRevealed,
      isRevealed: isInputRevealed,
      isFocused: () => messageInputRef.current?.isFocused() ?? false,
      focus: takeInputFocus,
      textSource,
      setText: replaceUserInput,
      insertText: insertUserInput,
      attachments,
      changeAttachments: setSelectedAttachments,
    }),
    [
      attachments,
      inputRevealed,
      insertUserInput,
      isComposerLocked,
      isInputLive,
      isInputRevealed,
      replaceUserInput,
      setSelectedAttachments,
      takeInputFocus,
      textSource,
    ],
  );

  const runClientSlashCommand = useCallback(
    (command: ClientSlashCommand): boolean => {
      if (!handlesClientCommands) return false;
      if (command.execution !== "immediate" || !onClientSlashCommand) {
        return false;
      }

      if (blurOnSubmit) {
        messageInputRef.current?.blur();
      }
      clearDraft("sent");
      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      setSendError(null);
      setIsProcessing(true);
      void onClientSlashCommand(command)
        .catch((error) => {
          console.error("[Composer] Failed to run client slash command:", error);
          setSendError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          setIsProcessing(false);
        });
      return true;
    },
    [
      blurOnSubmit,
      clearDraft,
      handlesClientCommands,
      onClientSlashCommand,
      resetSuppression,
      setSelectedAttachments,
      replaceUserInput,
    ],
  );

  const runPluginClientSlashCommand = useCallback(
    (
      resolved: { command: (typeof pluginClientSlashCommands)[number]; args: string },
      hasAttachments: boolean,
    ) => {
      if (hasAttachments) {
        setSendError(
          t("composer.errors.removePluginCommandAttachments", { command: resolved.command.name }),
        );
        return;
      }
      if (blurOnSubmit) messageInputRef.current?.blur();
      clearDraft("sent");
      replaceUserInput("");
      setSelectedAttachments([]);
      resetSuppression();
      setSendError(null);
      executePluginClientSlashCommand({
        command: resolved.command,
        args: resolved.args,
        onError(error) {
          console.error("[Composer] Failed to run plugin client slash command:", error);
          toastErrorRef.current(error instanceof Error ? error.message : String(error));
        },
      });
    },
    [blurOnSubmit, clearDraft, replaceUserInput, resetSuppression, setSelectedAttachments, t],
  );

  /** Runs `text` as a client command when it is one; false sends it to the agent. */
  const runComposerClientCommand = useCallback(
    (text: string, hasAttachments: boolean): boolean => {
      const clientSlashCommand = resolveClientSlashCommand({ text, hasAttachments });
      if (clientSlashCommand && runClientSlashCommand(clientSlashCommand)) return true;
      const pluginSlashCommand = resolvePluginClientSlashCommand({
        text,
        commands: pluginClientSlashCommands,
      });
      if (!pluginSlashCommand) return false;
      runPluginClientSlashCommand(pluginSlashCommand, hasAttachments);
      return true;
    },
    [pluginClientSlashCommands, runClientSlashCommand, runPluginClientSlashCommand],
  );

  const { pickImages } = useImageAttachmentPicker();
  const { pickFiles } = useFilePicker();
  const agentIdRef = useRef(agentId);

  // A synchronous store lets the tray observe pending references even when
  // the external draft store publishes before React flushes batched state.
  const [savingImages] = useState(() => createStore<Set<string>>(() => new Set()));
  const savingImageIds = useStore(savingImages);

  const captureComposerSubmissionOrigin = useCallback(
    (): ComposerSubmissionOrigin => ({
      owner: composerOwner,
      clearDraft,
      onChangeAttachments,
      onChangeText,
      textSource,
      submissionBinding,
    }),
    [clearDraft, composerOwner, onChangeAttachments, onChangeText, submissionBinding, textSource],
  );

  /**
   * Persist the draft reference after its blob has been written. The source
   * attachment must be reachable from the origin draft before a prevented
   * browser paste is considered consumed.
   */
  const commitAttachmentsToOrigin = useCallback(
    async (origin: ComposerSubmissionOrigin, attachmentsToAppend: UserComposerAttachment[]) => {
      if (attachmentsToAppend.length === 0) {
        return { status: "durable" } satisfies AttachmentReferenceCommitResult;
      }
      const images = attachmentsToAppend.flatMap((attachment) =>
        attachment.kind === "image" ? [attachment.metadata.id] : [],
      );
      if (images.length) {
        savingImages.setState((current) => new Set([...current, ...images]), true);
      }
      let appended = false;
      try {
        origin.onChangeAttachments((current) => [...current, ...attachmentsToAppend]);
        appended = true;
        await flushDraftPersistStorageOrThrow();
        pendingAttachmentReferenceOwnersRef.current.delete(origin.owner.identity);
        return { status: "durable" } satisfies AttachmentReferenceCommitResult;
      } catch (error) {
        if (!appended) throw error;
        // The reference was synchronously appended to the captured draft. Do
        // not turn a reference-write failure into a second paste/upload: a
        // later explicit send retries only this flush barrier.
        pendingAttachmentReferenceOwnersRef.current.add(origin.owner.identity);
        return {
          status: "pending_durability",
          error,
        } satisfies AttachmentReferenceCommitResult;
      } finally {
        if (images.length) {
          savingImages.setState((current) => {
            const remaining = new Set(current);
            for (const id of images) remaining.delete(id);
            return remaining;
          }, true);
        }
      }
    },
    [savingImages],
  );

  const addImages = useCallback(
    (images: ImageAttachment[]) => {
      if (sourceLockRef.current || images.length === 0) return;
      const failure = () =>
        toastErrorRef.current("Image changes could not be saved. Keep this draft open.");
      void commitAttachmentsToOrigin(
        captureComposerSubmissionOrigin(),
        images.map((metadata) => ({ kind: "image" as const, metadata })),
      ).then((result) => {
        if (result.status === "pending_durability") failure();
        return undefined;
      }, failure);
    },
    [captureComposerSubmissionOrigin, commitAttachmentsToOrigin],
  );

  const flushPendingAttachmentReferences = useCallback(
    async (origin: ComposerSubmissionOrigin): Promise<void> => {
      if (!pendingAttachmentReferenceOwnersRef.current.has(origin.owner.identity)) return;
      await flushDraftPersistStorageOrThrow();
      pendingAttachmentReferenceOwnersRef.current.delete(origin.owner.identity);
    },
    [],
  );

  const retainFailedFiles = useCallback(
    (entries: readonly FileUploadBatchFailure[], ownerIdentity: string) => {
      if (entries.length === 0) return;
      setFailedFiles((failed) => [
        ...failed,
        ...entries.map((entry) => ({
          id: nextPendingFileId.current++,
          file: entry.file,
          errorMessage: entry.errorMessage,
          ownerIdentity,
        })),
      ]);
    },
    [],
  );

  const focusInput = useCallback(() => {
    if (isNative) return;
    focusWithRetries({
      focus: () => messageInputRef.current?.focus(),
      isFocused: () => {
        const el = messageInputRef.current?.getNativeElement?.() ?? null;
        return el != null && document.activeElement === el;
      },
    });
  }, []);

  const handleImagesDropped = useCallback(
    (images: ImageAttachment[]) => {
      if (images.length === 0) return;
      addImages(images);
      focusInput();
    },
    [addImages, focusInput],
  );

  const handleWorkspaceFileDropped = useCallback(
    (payload: WorkspaceFileDragPayload) => {
      if (!workspaceId) {
        return;
      }
      const attachment = resolveWorkspaceFileDrop({ payload, serverId, workspaceId });
      if (!attachment) {
        return;
      }
      setSelectedAttachments((current) => appendWorkspaceFileAttachment(current, attachment));
      focusInput();
    },
    [focusInput, serverId, setSelectedAttachments, workspaceId],
  );

  useEffect(() => {
    onFocusInput?.(focusInput);
  }, [focusInput, onFocusInput]);

  const submitMessage = useCallback(
    async (
      text: string,
      submitAttachments: ComposerAttachment[],
      options?: ComposerSubmitOptions,
    ) => {
      onMessageSent?.();
      if (onSubmitMessage) {
        await submitToParentComposer({
          onSubmitMessage,
          text,
          attachments: submitAttachments,
          cwd,
          options,
        });
        return;
      }
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const {
        activeTurnIntent: capturedTurnIntent,
        capturedTarget,
        ...dispatchOptions
      } = options ?? {};
      const activeTurnIntent = resolveSubmitActiveTurnIntent({
        captured: capturedTurnIntent,
        sendBehavior: appSettings.sendBehavior,
        session: useSessionStore.getState().sessions[serverId],
        agentId,
      });
      const { currentProvider, currentModel, stagedProviderSwitch } =
        capturedTarget ?? captureComposerTarget(serverId, agentId);
      await dispatchComposerSubmitMessage({
        client,
        serverId,
        agentId,
        text,
        attachments: submitAttachments,
        supportsForgeSearch,
        stagedProviderSwitch,
        setSendError,
        liveProvider: currentProvider,
        currentModel,
        activeTurnIntent,
        dispatchOptions,
      });
      onAttentionPromptSend?.();
    },
    [
      agentId,
      appSettings.sendBehavior,
      client,
      cwd,
      onAttentionPromptSend,
      onMessageSent,
      onSubmitMessage,
      serverId,
      setSendError,
      supportsForgeSearch,
      t,
    ],
  );

  useEffect(() => {
    agentIdRef.current = agentId;
  }, [agentId]);

  const hasActiveTurn = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isActive,
  );
  const isCancellingAgent = useSessionStore(
    (state) => selectAgentTurnPresentation(state.sessions[serverId], agentId).isCancelling,
  );
  const isAgentRunning = hasActiveTurn;
  // Queueing behind a permission prompt would strand the message: the turn is
  // parked until the request is answered.
  const hasPendingPermission = useSessionStore((state) => {
    const pendingPermissions = state.sessions[serverId]?.pendingPermissions;
    if (!pendingPermissions) return false;
    for (const permission of pendingPermissions.values()) {
      if (permission.agentId === agentId) return true;
    }
    return false;
  });
  // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
  const supportsQueue = useHostFeature(serverId, "agentMessageQueue");
  const activeSendBehavior = resolveActiveSendBehavior(
    appSettings.sendBehavior,
    hasPendingPermission,
    supportsQueue,
  );
  const hasAgent = agentState.status !== null;

  const enqueueMessage = useCallback(
    async (
      text: string,
      queuedAttachments: ComposerAttachment[],
      options?: {
        clientMessageId?: string;
        preparedPayload?: PreparedComposerSendPayload;
        targetAgentId?: string;
        capturedTarget?: ReturnType<typeof captureComposerTarget>;
      },
    ) => {
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const targetAgentId = options?.targetAgentId ?? agentIdRef.current;
      const { stagedProviderSwitch: sent } =
        options?.capturedTarget ?? captureComposerTarget(serverId, targetAgentId);
      await enqueueComposerAgentMessage({
        client,
        agentId: targetAgentId,
        text,
        attachments: queuedAttachments,
        attachmentSubmitFormat: resolveComposerAttachmentSubmitFormat({
          supportsForgeAttachments: supportsForgeSearch,
        }),
        ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
        ...(options?.preparedPayload ? { preparedPayload: options.preparedPayload } : {}),
        stagedProviderSwitch: sent?.snapshot,
        // The host owns the switch now. A choice made since then stays staged.
        onProviderSwitchQueued: () => {
          if (sent) settleStagedProviderSwitch(serverId, targetAgentId, sent);
        },
      });
    },
    [client, serverId, supportsForgeSearch, t],
  );

  const sendMessageWithContent = useCallback(
    async (
      outgoingMessage: string,
      outgoingAttachments: ComposerAttachment[],
      forceSend?: boolean,
      originalInput?: { text: string; selection: { start: number; end: number } },
      forceQueue = false,
    ) => {
      if (acceptedCleanupPendingRef.current) return;
      const fullscreenExit = fullscreenSubmitExitRef.current;
      fullscreenSubmitExitRef.current = null;
      const restoreFullscreenForRecoveryBlock = () => {
        if (
          !fullscreenExit ||
          fullscreenExit.owner !== composerOwner ||
          fullscreenExit.session !== editingSession ||
          composerOwnerRef.current !== composerOwner
        ) {
          return;
        }
        editingSession.setFullscreen(true);
      };
      // Capture the executor and target from this render before preparing any
      // bytes. A route change while preparation is pending must not redirect
      // this snapshot to the newly selected agent/workspace.
      submissionBinding?.flushAfterPaint();
      let draftSnapshot = submissionBinding?.capture() ?? null;
      const outgoingUserAttachments =
        composerWorkspaceAttachment.userAttachmentsOnly(outgoingAttachments);
      const initialAttachmentScopeIdentity = attachmentScopeIdentity;
      const hasCurrentWorkspaceAttachmentSnapshot = () => {
        if (attachmentScopeIdentityRef.current !== initialAttachmentScopeIdentity) {
          return false;
        }
        const currentWorkspaceAttachments = collectWorkspaceAttachmentsForScopes({
          attachmentsByScope: useWorkspaceAttachmentsStore.getState().attachmentsByScope,
          scopeKeys: attachmentScopeKeys,
        });
        return sameComposerAttachmentSnapshot(currentWorkspaceAttachments, workspaceAttachments);
      };
      const initialInput = originalInput ?? {
        text: outgoingMessage,
        selection: { start: outgoingMessage.length, end: outgoingMessage.length },
      };
      // Capture once before preparing bytes so the checkpoint, optimistic row,
      // queue admission and transport all describe the same provider choice.
      // A mounted parent can handle direct sends while the host still owns
      // the queue. Capture the target for both paths at the same boundary.
      const capturedTarget = captureComposerTarget(serverId, agentId);
      const submissionSwitch = capturedProviderSelection(capturedTarget);
      const stagedSwitchSubmission = resolveStagedProviderSwitchSubmission({
        hasStagedSwitch: Boolean(submissionSwitch),
        isAgentRunning,
        hostIsRunning: agentState.status === "running",
        forceSend,
      });
      const submissionPreflight = getComposerSubmissionPreflight({
        outgoingMessage,
        outgoingAttachments,
        forceQueue,
        isAgentRunning: stagedSwitchSubmission.isAgentRunning && supportsQueue,
        forceSend: stagedSwitchSubmission.forceSend,
        hasExternalContent,
        allowEmptySubmit,
        hasSubmitExecutor: Boolean(client || onSubmitMessage),
      });
      if (!submissionPreflight) return;
      const { trimmedMessage, shouldQueue, canSubmit } = submissionPreflight;
      const activeTurnIntent = resolveSubmitActiveTurnIntent({
        captured: undefined,
        sendBehavior: appSettings.sendBehavior,
        session: useSessionStore.getState().sessions[serverId],
        agentId,
      });
      const ensuredSnapshot = resolveSubmissionSnapshot({
        binding: submissionBinding,
        snapshot: draftSnapshot,
        outgoingMessage,
        outgoingAttachments,
        outgoingUserAttachments,
        allowEmptySubmit,
        hasExternalContent,
      });
      if (ensuredSnapshot.error) {
        setSendError(ensuredSnapshot.error);
        return;
      }
      draftSnapshot = ensuredSnapshot.snapshot;
      const recoveryIdentity = resolveComposerSubmissionIdentity({
        clientMessageId: generateMessageId(),
        ...(draftSnapshot ? { draftOccurrenceKey: draftSnapshot.draftOccurrenceKey } : {}),
        kind: onSubmitMessage ? "workspace_create" : "agent_message",
        serverId,
        agentId,
        workspaceId,
        draftId: onSubmitMessage ? agentId : null,
        cwd,
      });
      const inspectDraftForSend = (snapshot: DraftSubmissionSnapshot | null) => {
        const pending = inspectPendingDraft(snapshot);
        if (!snapshot || !pending)
          return { inspectionState: recoveryInspectionState, records: submissionRecoveryRecords };
        return pending.then((inspection) => {
          submissionBinding?.flushAfterPaint();
          if (
            composerOwnerRef.current !== composerOwner ||
            !messageInputRef.current ||
            !submissionBinding?.isCurrent(snapshot) ||
            !hasCurrentWorkspaceAttachmentSnapshot()
          )
            return null;
          if ("error" in inspection) {
            restoreFullscreenForRecoveryBlock();
            const message =
              inspection.error instanceof SubmissionRecoveryDatabaseBlockedError
                ? "Another Paseo window is preventing saved submissions from being checked. Refresh your other Paseo windows, then try again. Your draft is still here."
                : "Could not check previous submissions. Your draft is still in the composer. Try again.";
            setSendError(message);
            return null;
          }
          return { inspectionState: "ready" as const, records: inspection.records };
        });
      };
      const read = inspectDraftForSend(draftSnapshot);
      const inspection = read instanceof Promise ? await read : read;
      if (
        !inspection ||
        rejectComposerSubmissionBeforePresentation({
          ...inspection,
          snapshot: draftSnapshot,
          owner: composerOwner,
          session: useSessionStore.getState().sessions[serverId],
          agentId,
          clientMessageId: recoveryIdentity.clientMessageId,
          hasSavingImage: outgoingAttachments.some(
            (item) => item.kind === "image" && savingImages.getState().has(item.metadata.id),
          ),
          pendingWebPasteOperations: pendingWebPasteOperationsRef.current,
          isOwnerInFlight: submissionInFlightOwnersRef.current.has(composerOwner.identity),
          restoreFullscreenForRecoveryBlock,
          setError: setSendError,
        })
      ) {
        return;
      }

      const origin: ComposerSubmissionOrigin = {
        owner: composerOwner,
        clearDraft,
        onChangeAttachments,
        onChangeText,
        textSource,
        submissionBinding,
      };
      const submissionOwnerLock = createComposerSubmissionOwnerLockFor(draftSnapshot);
      submissionInFlightOwnersRef.current.set(origin.owner.identity, submissionOwnerLock);

      const hasDeferredPastedTextPresentation = hasPastedTextAttachment(outgoingAttachments);
      let recovery: PreparedComposerSubmissionRecovery | null = null;
      let recoveryRetiredBeforeRestore: PreparedComposerSubmissionRecovery | null = null;
      let preparedPayload: PreparedComposerSendPayload | undefined;
      let clientMessageId = recoveryIdentity.clientMessageId;
      let presentation: MessageSubmissionPresentation | null = null;
      let presentationWriter: ReturnType<typeof createMessageSubmissionWriter> | null = null;
      let didPromotePresentation = false;
      let didClearOutgoingSnapshot = false;
      let submissionInput = draftSnapshot?.input ?? {
        text: initialInput.text,
        attachments: outgoingUserAttachments,
      };
      const isOriginCurrent = () => composerOwnerRef.current === origin.owner;
      const isPresentationCurrent = () => {
        if (!presentation) return true;
        if (onSubmitMessage) {
          return (
            submissionPresentationController?.isCurrent({
              clientMessageId,
              ownerIdentity: presentation.ownerIdentity,
              presentationToken: presentation.presentationToken,
            }) ?? false
          );
        }
        return hasCurrentMessageSubmissionPresentation(
          useSessionStore.getState().sessions[serverId]?.messageSubmissions.get(agentId),
          {
            clientMessageId,
            ownerIdentity: presentation.ownerIdentity,
            presentationToken: presentation.presentationToken,
          },
        );
      };
      const isDraftSnapshotCurrent = () =>
        !draftSnapshot ||
        !origin.submissionBinding ||
        origin.submissionBinding.isCurrent(draftSnapshot);
      const hasOwnedPresentationForEditor = (allowTerminatedParentRestore = false) => {
        if (!presentation || isPresentationCurrent()) return true;
        if (onSubmitMessage) {
          return allowTerminatedParentRestore && didClearOutgoingSnapshot;
        }
        if (!didPromotePresentation || !didClearOutgoingSnapshot) return false;
        return (
          findMessageSubmissionPresentation(
            useSessionStore.getState().sessions[serverId]?.messageSubmissions.get(agentId),
            presentation.ownerIdentity,
          ) === null
        );
      };
      const replaceEditorForOwnedSubmission = (input: {
        text: string;
        selection?: { start: number; end: number };
      }) => {
        if (!isOriginCurrent() || !isDraftSnapshotCurrent() || !hasOwnedPresentationForEditor()) {
          return false;
        }
        messageInputRef.current?.replaceTextInternally(input.text, input.selection);
        return true;
      };
      /**
       * A terminal preflight path must never replay B's captured text over a
       * newer source. The native editor is DOM-owned, so mirror whichever
       * source belongs to the still-current owner without publishing an edit.
       */
      const restoreEditorFromCurrentOrigin = () => {
        if (!isOriginCurrent()) return false;
        const currentText = origin.textSource.getSnapshot();
        const selection =
          currentText === initialInput.text && isDraftSnapshotCurrent()
            ? initialInput.selection
            : { start: currentText.length, end: currentText.length };
        messageInputRef.current?.replaceTextInternally(currentText, selection);
        return true;
      };
      const replaceSubmissionInput = (nextInput: {
        text: string;
        attachments: UserComposerAttachment[];
      }) => {
        if (draftSnapshot && origin.submissionBinding) {
          const nextSnapshot = origin.submissionBinding.replaceForSubmission({
            snapshot: draftSnapshot,
            draft: nextInput,
          });
          if (!nextSnapshot) {
            return false;
          }
          draftSnapshot = nextSnapshot;
        }
        submissionInput = nextInput;
        return true;
      };
      const ownsInitialSnapshot = () => {
        if (!isPresentationCurrent()) {
          return false;
        }
        if (!hasCurrentWorkspaceAttachmentSnapshot()) {
          return false;
        }
        // When navigation happened after the user pressed send, the captured
        // executor still owns its text source rather than the newly mounted
        // input. Attachment cleanup below is identity-subtractive against the
        // captured origin, so a later attachment edit remains intact.
        if (!isOriginCurrent()) {
          return origin.textSource.getSnapshot() === initialInput.text;
        }
        const current = messageInputRef.current?.getInputSnapshot();
        if (!current && origin.textSource.getSnapshot() !== initialInput.text) {
          return false;
        }
        const isLatentlyMaskedSource =
          presentation !== null &&
          origin.textSource.getSnapshot() === initialInput.text &&
          current?.text === "";
        if (
          !isLatentlyMaskedSource &&
          current &&
          (current.text !== initialInput.text ||
            current.selection.start !== initialInput.selection.start ||
            current.selection.end !== initialInput.selection.end)
        ) {
          return false;
        }
        // The visual mask hides source attachments from the editor, not from
        // the ownership fence. A workspace/context change (including a
        // browser screenshot) still invalidates this exact outgoing snapshot.
        return sameComposerAttachmentSnapshot(selectedAttachmentsRef.current, outgoingAttachments);
      };
      const ownsClearedSnapshot = () => {
        if (!isOriginCurrent() || !isDraftSnapshotCurrent()) return false;
        const current = messageInputRef.current?.getInputSnapshot();
        if (!current) return didClearOutgoingSnapshot;
        const currentUserAttachments = composerWorkspaceAttachment.userAttachmentsOnly(
          selectedAttachmentsRef.current,
        );
        return (
          current?.text === "" &&
          (currentUserAttachments.length === 0 ||
            // React may not have published the initial clear yet. Only the
            // exact outgoing objects can be that stale render; newer additions
            // belong to the next draft and must survive this acknowledgement.
            (didClearOutgoingSnapshot &&
              sameComposerAttachmentSnapshot(currentUserAttachments, outgoingUserAttachments)))
        );
      };
      const canRestoreOriginSnapshot = () => {
        if (!isDraftSnapshotCurrent()) return false;
        if (isOriginCurrent()) return ownsClearedSnapshot();
        return didClearOutgoingSnapshot && origin.textSource.getSnapshot() === "";
      };
      const setOriginUserInput = (text: string, selection?: { start: number; end: number }) => {
        if (!isDraftSnapshotCurrent()) return;
        const originText = origin.textSource.getSnapshot();
        if (!isOriginCurrent()) {
          if (text === "" && originText !== initialInput.text) return;
          if (text === initialInput.text && didClearOutgoingSnapshot && originText !== "") return;
        }
        if (isOriginCurrent() && originText !== submissionInput.text) return;
        // Parent creation marks its exact presentation terminal before
        // submitAgentInput restores a failed clear. The current-source and
        // draft-snapshot guards above still reject a newer external edit.
        const isRestoringTerminatedParentSource =
          onSubmitMessage &&
          text === initialInput.text &&
          didClearOutgoingSnapshot &&
          originText === "";
        if (!hasOwnedPresentationForEditor(isRestoringTerminatedParentSource)) return;
        if (!replaceSubmissionInput({ ...submissionInput, text })) return;
        if (text === "") didClearOutgoingSnapshot = true;
        // `replaceForSubmission` updates persisted draft state, but controlled
        // callers have no binding. Publish exactly once only when that logical
        // CAS did not already change the captured source.
        if (origin.textSource.getSnapshot() !== text) {
          origin.onChangeText(text);
        }
        // A controlled source callback can synchronously remount this input,
        // but it can also publish on the following React turn. In that case
        // its old source snapshot is still safe to mirror because the exact
        // submission CAS already won. A distinct value is a newer source and
        // must never be overwritten by this older executor.
        const publishedOriginText = origin.textSource.getSnapshot();
        if (publishedOriginText === text || publishedOriginText === originText) {
          replaceEditorForOwnedSubmission({ text, selection });
        }
      };
      const setOriginAttachments = (nextAttachments: ComposerAttachment[]) => {
        if (!isDraftSnapshotCurrent()) return;
        const nextUserAttachments =
          composerWorkspaceAttachment.userAttachmentsOnly(nextAttachments);
        if (nextUserAttachments.length === 0) {
          // Controlled callers have no durable submission snapshot. Preserve
          // their live attachment list and subtract only the exact objects
          // consumed by this older send; a switch can add another attachment
          // before this preparation finishes.
          if (!draftSnapshot || !origin.submissionBinding) {
            origin.onChangeAttachments((current) => {
              const retained = subtractConsumedUserAttachmentSnapshot(
                current,
                outgoingUserAttachments,
              );
              if (
                retained.length === 0 &&
                isOriginCurrent() &&
                messageInputRef.current?.getInputSnapshot().text === ""
              ) {
                didClearOutgoingSnapshot = true;
              }
              return retained;
            });
            return;
          }
          const retained = subtractConsumedUserAttachmentSnapshot(
            submissionInput.attachments,
            outgoingUserAttachments,
          );
          if (!replaceSubmissionInput({ ...submissionInput, attachments: retained })) return;
          origin.onChangeAttachments(() => {
            if (
              retained.length === 0 &&
              isOriginCurrent() &&
              messageInputRef.current?.getInputSnapshot().text === ""
            ) {
              didClearOutgoingSnapshot = true;
            }
            return retained;
          });
          return;
        }
        const restoresOutgoingSnapshot = sameComposerAttachmentSnapshot(
          nextUserAttachments,
          outgoingUserAttachments,
        );
        if (!replaceSubmissionInput({ ...submissionInput, attachments: nextUserAttachments }))
          return;
        if (!isOriginCurrent() && restoresOutgoingSnapshot && didClearOutgoingSnapshot) {
          origin.onChangeAttachments((current) =>
            current.length === 0 ? nextUserAttachments : current,
          );
          return;
        }
        // This callback belongs to the captured draft owner. Never use the
        // current prop/ref here: it may now describe another workspace.
        origin.onChangeAttachments(nextUserAttachments);
      };
      const setOriginSendError = (message: string | null) => {
        if (isOriginCurrent()) setSendError(message);
      };
      const setOriginProcessing = (processing: boolean) => {
        if (isOriginCurrent()) setIsProcessing(processing);
      };
      const detachRecoveryDraft = async (
        currentRecovery: PreparedComposerSubmissionRecovery,
      ): Promise<void> => {
        const draftBinding = origin.submissionBinding;
        const boundSnapshot = draftBinding?.capture();
        if (!draftBinding || boundSnapshot?.submissionCheckpointId !== currentRecovery.record.id) {
          return;
        }
        if (!draftBinding.detach(boundSnapshot)) return;
        try {
          await flushDraftPersistStorageOrThrow();
        } catch (error) {
          console.warn("[Composer] Failed to flush a retired submission's draft", error);
        }
      };

      const abandonStaleDispatch = async () => {
        const currentRecovery = recovery;
        if (!currentRecovery) return;
        if (currentRecovery.lease) {
          const retired = await retireUnwrittenSubmission(currentRecovery);
          if (retired?.status === "retired" || retired?.status === "missing") {
            await detachRecoveryDraft(currentRecovery);
          }
          return;
        }
        const discarded = await discardPreparedComposerSubmission(currentRecovery.record);
        if (discarded.status === "removed" || discarded.status === "missing") {
          await detachRecoveryDraft(currentRecovery);
        }
      };

      const abortPresentation = (errorMessage?: string) => {
        if (!presentation || didPromotePresentation) return;
        let aborted = false;
        if (onSubmitMessage) {
          aborted =
            submissionPresentationController?.abort({
              clientMessageId,
              presentationToken: presentation.presentationToken,
              ...(errorMessage ? { errorMessage } : {}),
            }) ?? false;
        } else {
          aborted =
            presentationWriter?.abort?.(
              agentId,
              clientMessageId,
              presentation.presentationToken,
            ) === "rejected";
        }
        if (!aborted) return;
        // The exact preparing lease is now gone. Show the current source,
        // rather than replaying this executor's initial snapshot over a
        // plugin- or remount-originated newer value.
        restoreEditorFromCurrentOrigin();
      };

      const beginPresentation = (payload: PreparedComposerSendPayload) => {
        if (presentation || shouldQueue) return true;
        // Pasted text has no truthful local row until its bytes finish
        // encoding. Re-read canonical state at the actual begin boundary, not
        // only at click time, so an observed A with the same occurrence never
        // becomes a later B presentation or transport.
        if (
          hasCanonicalPresentationCollision({
            hasParentSubmitter: Boolean(onSubmitMessage),
            session: useSessionStore.getState().sessions[serverId],
            agentId,
            clientMessageId,
          })
        ) {
          setOriginSendError(
            "This draft occurrence was already observed. Edit the draft to send a new message.",
          );
          return false;
        }
        // A few specialized external submitters do not own a create-flow
        // presentation ledger. Preserve their established lifecycle rather
        // than inventing a parallel local record.
        if (onSubmitMessage && !submissionPresentationController) return true;
        const { presentation: nextPresentation, userMessage } =
          createComposerSubmissionPresentation({
            ownerIdentity: origin.owner.identity,
            supportsCanonicalSubmittedPrompts:
              useSessionStore.getState().sessions[serverId]?.serverInfo?.features
                ?.canonicalSubmittedPrompts === true,
            clientMessageId,
            text: outgoingMessage,
            payload,
            activeTurnIntent,
            stagedProviderSwitch: submissionSwitch,
          });
        const sourceProvider = capturedTarget.currentProvider ?? agentState.provider;
        const sourceModel = capturedTarget.currentModel ?? agentState.model;
        const pendingProviderSwitch =
          submissionSwitch && sourceProvider && submissionSwitch.provider !== sourceProvider
            ? createPendingProviderSwitchItem({
                clientMessageId,
                fromProvider: sourceProvider,
                toProvider: submissionSwitch.provider,
                fromModel: sourceModel,
                toModel: submissionSwitch.model,
                timestamp: new Date(),
              })
            : undefined;
        const started = startComposerSubmissionPresentation({
          hasParentSubmitter: Boolean(onSubmitMessage),
          controller: submissionPresentationController,
          clientMessageId,
          text: outgoingMessage,
          payload,
          presentation: nextPresentation,
          userMessage,
          providerSwitch: pendingProviderSwitch,
          serverId,
          agentId,
        });
        if (!started.began) return false;
        presentationWriter = started.writer;
        presentation = nextPresentation;
        if (!onSubmitMessage) {
          directSubmissionOwnersRef.current.add(origin.owner.identity);
        }
        if (
          shouldMaskComposerSubmissionPresentation({
            isOriginCurrent: isOriginCurrent(),
            isDraftSnapshotCurrent: isDraftSnapshotCurrent(),
            isPresentationCurrent: isPresentationCurrent(),
            originText: origin.textSource.getSnapshot(),
            initialText: initialInput.text,
          })
        ) {
          messageInputRef.current?.replaceTextInternally("", initialInput.selection, {
            preserveLogicalSelection: true,
          });
        }
        return true;
      };

      const promotePresentation = (): MessageSubmissionPromotionOutcome => {
        if (!presentation || didPromotePresentation) return "promoted";
        let outcome: MessageSubmissionPromotionOutcome;
        if (onSubmitMessage) {
          outcome = submissionPresentationController?.promote({
            clientMessageId,
            presentationToken: presentation.presentationToken,
          })
            ? "promoted"
            : "stale";
        } else {
          outcome =
            presentationWriter?.promote?.(
              agentId,
              clientMessageId,
              presentation.presentationToken,
            ) ?? "stale";
        }
        if (outcome !== "stale") didPromotePresentation = true;
        return outcome;
      };

      const beginImmediatePresentationIfTruthful = () => {
        if (hasDeferredPastedTextPresentation) return true;
        try {
          const attachmentSubmitFormat = resolveComposerAttachmentSubmitFormat({
            supportsForgeAttachments: supportsForgeSearch,
          });
          const immediatePayload = splitComposerAttachmentsForSubmit(outgoingAttachments, {
            format: attachmentSubmitFormat,
          });
          if (!beginPresentation({ ...immediatePayload, imageData: [] })) {
            setOriginSendError("The submission presentation is no longer current.");
            return false;
          }
        } catch (error) {
          setOriginSendError(
            error instanceof Error ? error.message : t("composer.errors.failedToSend"),
          );
          return false;
        }
        return true;
      };
      if (!beginImmediatePresentationIfTruthful()) {
        releaseComposerSubmissionOwnerLock(
          submissionInFlightOwnersRef.current,
          origin.owner.identity,
          submissionOwnerLock,
        );
        return;
      }

      const preparePayloadAndReserveRecovery = async () => {
        try {
          await flushPendingAttachmentReferences(origin);
        } catch (error) {
          setOriginSendError(
            "Attachment changes are waiting to be saved. Retry sending to save the existing attachment without uploading it again.",
          );
          console.warn("[Composer] Failed to persist pending attachment references", error);
          return false;
        }
        if (!ownsInitialSnapshot() || !isDraftSnapshotCurrent()) {
          return false;
        }
        const attachmentSubmitFormat = resolveComposerAttachmentSubmitFormat({
          supportsForgeAttachments: supportsForgeSearch,
        });
        preparedPayload = await prepareComposerSendPayload({
          attachments: outgoingAttachments,
          format: attachmentSubmitFormat,
          ...(supportsUploadedImageAttachments ? {} : { encodeImages: encodeAttachmentsForSend }),
        });
        if (!ownsInitialSnapshot() || !isDraftSnapshotCurrent()) {
          return false;
        }
        if (!beginPresentation(preparedPayload)) {
          return false;
        }
        recovery = await prepareComposerSubmissionRecovery({
          clientMessageId: recoveryIdentity.clientMessageId,
          ...(draftSnapshot ? { draftOccurrenceKey: draftSnapshot.draftOccurrenceKey } : {}),
          kind: onSubmitMessage ? "workspace_create" : "agent_message",
          serverId,
          agentId,
          workspaceId,
          draftId: onSubmitMessage ? agentId : null,
          cwd,
          text: trimmedMessage,
          attachments: outgoingAttachments,
          originalDraft: {
            text: initialInput.text,
            attachments: outgoingAttachments,
            selection: initialInput.selection,
          },
          providerSwitch: submissionSwitch,
          identity: recoveryIdentity,
        });
        // IndexedDB reservation chooses the stable identity for a persisted
        // draft occurrence. A second tab must use this exact ID too so both
        // the message transport and upstream draftCreationKey stay idempotent.
        clientMessageId = recovery.record.clientMessageId;
        if (!ownsInitialSnapshot() || !isDraftSnapshotCurrent()) {
          await discardPreparedComposerSubmission(recovery.record);
          return false;
        }
        return true;
      };

      const bindAndClaimRecovery = async () => {
        const preparedRecovery = recovery;
        if (!preparedRecovery) return false;
        const draftBinding = origin.submissionBinding;
        if (draftSnapshot && draftBinding) {
          const boundSnapshot = draftBinding.bind({
            snapshot: draftSnapshot,
            submissionCheckpointId: preparedRecovery.record.id,
          });
          if (!boundSnapshot) {
            await discardPreparedComposerSubmission(preparedRecovery.record);
            return false;
          }
          draftSnapshot = boundSnapshot;
          try {
            await flushDraftPersistStorageOrThrow();
          } catch (error) {
            draftBinding.detach(boundSnapshot);
            await discardPreparedComposerSubmission(preparedRecovery.record);
            throw error;
          }
          if (!ownsInitialSnapshot() || !isDraftSnapshotCurrent()) {
            draftBinding.detach(boundSnapshot);
            await discardPreparedComposerSubmission(preparedRecovery.record);
            return false;
          }
        }
        const claimedRecovery = await claimPreparedComposerSubmission(preparedRecovery.record);
        recovery = claimedRecovery;
        if (!ownsInitialSnapshot() || !isDraftSnapshotCurrent()) {
          await abandonStaleDispatch();
          return false;
        }
        return true;
      };

      const retainCanonicalPresentationCollision = async () => {
        const error = new Error(
          "A canonical message was observed for this draft occurrence before this attempt was sent.",
        );
        // Promotion has already made this exact presentation terminal for the
        // in-memory selector. Its terminal input layout effect mirrors the
        // current logical source with a fresh safe caret; do not imperatively
        // replay B here over a concurrently published source C.
        let markedNeedsReview = false;
        try {
          if (recovery?.lease) {
            const review = await markComposerSubmissionNeedsReview({ recovery, error });
            markedNeedsReview = review === "needs-review";
          }
        } catch (reviewError) {
          // The claimed checkpoint and original source remain authoritative if
          // the local review transition cannot be written. Never turn this
          // wire-id collision into transport or a physical source clear.
          console.warn("[Composer] Failed to retain canonical collision for review", reviewError);
        }
        setOriginSendError(
          markedNeedsReview
            ? "This draft occurrence was already observed. This attempt was not sent; inspect the checkpoint or edit the draft to start a new message."
            : "This draft occurrence was already observed. This attempt was not sent, and its retained checkpoint could not be marked for review.",
        );
      };

      const dispatchPreparedSubmission = async () => {
        // bindAndClaimRecovery() resolves asynchronously. Check again at the
        // dispatch boundary so a user/context edit in that final microtask
        // cannot reach either the host queue or the provider.
        if (!ownsInitialSnapshot() || !isDraftSnapshotCurrent()) {
          await abandonStaleDispatch();
          return;
        }
        const promotionOutcome = promotePresentation();
        if (promotionOutcome === "stale") {
          directSubmissionOwnersRef.current.delete(origin.owner.identity);
          await abandonStaleDispatch();
          return;
        }
        if (promotionOutcome === "canonical-observed") {
          directSubmissionOwnersRef.current.delete(origin.owner.identity);
          await retainCanonicalPresentationCollision();
          return;
        }
        if (!onSubmitMessage && presentation) {
          // Promotion made this exact checkpoint durable. Clear its logical
          // source before the dispatching render unmasks the DOM-owned editor;
          // otherwise that render can briefly restore the outgoing text over
          // the next user's keystrokes. A collision returns above and never
          // reaches this clear.
          setOriginUserInput("", initialInput.selection);
        }
        const result = await submitAgentInput({
          message: outgoingMessage,
          attachments: outgoingAttachments,
          hasExternalContent,
          allowEmptySubmit,
          forceSend: stagedSwitchSubmission.forceSend,
          submitBehavior,
          isAgentRunning: shouldQueue,
          // Parent-managed submits are still valid submit paths even when the
          // transport is disconnected, because the parent decides the failure mode.
          canSubmit,
          queueMessage: async ({ message: queuedText, attachments: queuedAttachments }) => {
            if (submitBehavior !== "preserve-and-lock") {
              beginSubmit(queuedAttachments);
            }
            try {
              await enqueueMessage(queuedText, queuedAttachments, {
                clientMessageId,
                targetAgentId: agentId,
                capturedTarget,
                ...(preparedPayload ? { preparedPayload } : {}),
              });
            } catch (error) {
              if (recovery) {
                try {
                  // The host may already hold this attempt. Keep the dispatch
                  // fence and exact snapshot for inspection; never delete a
                  // post-attempt record or turn it back into a fresh send.
                  const review = await markComposerSubmissionNeedsReview({ recovery, error });
                  if (review === "retired") recoveryRetiredBeforeRestore = recovery;
                } catch (recoveryError) {
                  console.warn(
                    "[Composer] Failed to retain a failed queued submission",
                    recoveryError,
                  );
                }
              }
              throw error;
            }
            if (recovery) {
              try {
                // Host queue admission is durable acceptance, not provider
                // dispatch. Retain the settled record as provenance; the host
                // queue track owns the pending row until it actually sends.
                await markComposerSubmissionSettled(recovery);
              } catch (error) {
                // The host already accepted the message. A failed local
                // settle must not make the draft retryable or delete it.
                console.warn("[Composer] Failed to settle an accepted queued submission", error);
              }
            }
          },
          submitMessage: async ({ message: submitText, attachments: submitAttachments }) => {
            if (submitBehavior !== "preserve-and-lock") {
              beginSubmit(submitAttachments);
            }
            try {
              await submitMessage(submitText, submitAttachments, {
                clientMessageId,
                draftOccurrenceKey: draftSnapshot?.draftOccurrenceKey,
                preparedPayload,
                ...(presentation ? { presentation, alreadyPresented: true } : {}),
                activeTurnIntent,
                capturedTarget,
              });
              if (recovery) {
                try {
                  await markComposerSubmissionSettled(recovery);
                } catch (error) {
                  // Provider acceptance is sticky even if the local settled
                  // marker cannot be cleaned up immediately.
                  console.warn("[Composer] Failed to settle accepted submission recovery", error);
                }
              }
            } catch (error) {
              if (recovery) {
                try {
                  const review = await markComposerSubmissionNeedsReview({ recovery, error });
                  if (review === "retired") recoveryRetiredBeforeRestore = recovery;
                } catch (recoveryError) {
                  console.warn("[Composer] Failed to retain submission for review", recoveryError);
                }
              }
              throw error;
            }
          },
          clearDraft: async (lifecycle) => {
            // Workspace creation intentionally keeps the source visible and
            // locked while its parent resolves. Once accepted, turn it into
            // this checkpoint's sent tombstone here so the parent does not
            // race a second draft clear against the bound record.
            if (lifecycle === "sent" && submitBehavior === "preserve-and-lock") {
              if (!isDraftSnapshotCurrent()) return;
              setOriginUserInput("");
              setOriginAttachments([]);
            }
            if (!ownsClearedSnapshot() || !isDraftSnapshotCurrent()) return;
            origin.clearDraft(lifecycle);
            try {
              await flushDraftPersistStorageOrThrow();
            } catch (error) {
              // The durable recovery record already contains the original
              // draft, so an accepted send must not become retryable here.
              console.warn("[Composer] Failed to flush cleared draft after accepted send", error);
            }
          },
          setUserInput: setOriginUserInput,
          setAttachments: setOriginAttachments,
          getDraftRevision,
          canRestoreSnapshot: canRestoreOriginSnapshot,
          shouldRestoreOnError: (error) => !(shouldQueue && isUnknownComposerQueueOutcome(error)),
          restoreMessage: initialInput.text,
          restoreSelection: initialInput.selection,
          setSendError: setOriginSendError,
          setIsProcessing: setOriginProcessing,
          onSubmitError: (error) => {
            console.error("[AgentInput] Failed to send message:", error);
          },
          failedToSendMessage: t("composer.errors.failedToSend"),
        });
        if (recoveryRetiredBeforeRestore) {
          await detachRecoveryDraft(recoveryRetiredBeforeRestore);
          recoveryRetiredBeforeRestore = null;
        }
        completeSubmit({
          result,
          outgoingAttachments,
        });
      };

      const runSubmissionLifecycle = async () => {
        // Inspection may see the queued row as soon as its reservation commits,
        // before bindAndClaimRecovery resumes. That row belongs to this send.
        setExecutingSubmissionCheckpointIds((current) =>
          new Set(current).add(recoveryIdentity.recoveryId),
        );
        try {
          preparingSubmissionOwnersRef.current.set(origin.owner.identity, submissionOwnerLock);
          if (isOriginCurrent()) setIsPreparingSubmission(true);
          if (!(await preparePayloadAndReserveRecovery())) return;
          if (!(await bindAndClaimRecovery())) return;
          await dispatchPreparedSubmission();
        } catch (error) {
          console.error("[Composer] Failed to prepare a durable submission:", error);
          setOriginSendError(
            error instanceof Error ? error.message : t("composer.errors.failedToSend"),
          );
        } finally {
          abortPresentation();
          directSubmissionOwnersRef.current.delete(origin.owner.identity);
          releaseComposerSubmissionOwnerLock(
            preparingSubmissionOwnersRef.current,
            origin.owner.identity,
            submissionOwnerLock,
          );
          if (isOriginCurrent()) {
            setIsPreparingSubmission(
              preparingSubmissionOwnersRef.current.has(origin.owner.identity),
            );
          }
          releaseComposerSubmissionOwnerLock(
            submissionInFlightOwnersRef.current,
            origin.owner.identity,
            submissionOwnerLock,
          );
          // A subsequent gesture can proceed while this read replaces the
          // old reservation with its durable outcome. Only this ID is masked.
          if (recovery && isOriginCurrent()) await refreshReviewableSubmissions();
          setExecutingSubmissionCheckpointIds((current) => {
            const next = new Set(current);
            next.delete(recoveryIdentity.recoveryId);
            return next;
          });
        }
      };
      await runSubmissionLifecycle();
    },
    [
      allowEmptySubmit,
      appSettings.sendBehavior,
      attachmentScopeIdentity,
      attachmentScopeKeys,
      beginSubmit,
      client,
      clearDraft,
      composerOwner,
      editingSession,
      completeSubmit,
      enqueueMessage,
      getDraftRevision,
      hasExternalContent,
      isAgentRunning,
      recoveryInspectionState,
      inspectPendingDraft,
      agentId,
      agentState.model,
      agentState.provider,
      agentState.status,
      cwd,
      onChangeAttachments,
      onChangeText,
      onSubmitMessage,
      submissionPresentationController,
      submissionRecoveryRecords,
      submissionBinding,
      serverId,
      supportsForgeSearch,
      supportsUploadedImageAttachments,
      supportsQueue,
      textSource,
      workspaceId,
      workspaceAttachments,
      savingImages,
      flushPendingAttachmentReferences,
      refreshReviewableSubmissions,
      submitBehavior,
      submitMessage,
      t,
    ],
  );

  const handleSubmit = useCallback(
    (payload: MessagePayload) => {
      const outgoingAttachments = buildOutgoingAttachments(attachments);
      const inputSnapshot = messageInputRef.current?.getInputSnapshot() ?? {
        text: payload.text,
        selection: { start: payload.text.length, end: payload.text.length },
      };
      if (runComposerClientCommand(payload.text, outgoingAttachments.length > 0)) {
        fullscreenSubmitExitRef.current = null;
        return;
      }

      if (blurOnSubmit) {
        messageInputRef.current?.blur();
      }
      void sendMessageWithContent(
        payload.text,
        outgoingAttachments,
        payload.forceSend,
        inputSnapshot,
      );
    },
    [
      attachments,
      blurOnSubmit,
      buildOutgoingAttachments,
      runComposerClientCommand,
      sendMessageWithContent,
    ],
  );

  const handlePickImage = useCallback(async () => {
    const origin = captureComposerSubmissionOrigin();
    const newImages = await pickAndPersistImages({
      pickImages,
      persister: composerImageAttachmentPersister,
    });
    if (newImages.length === 0) return;
    const commit = await commitAttachmentsToOrigin(
      origin,
      newImages.map((metadata) => ({ kind: "image" as const, metadata })),
    );
    if (commit.status === "pending_durability") {
      toastErrorRef.current(
        commit.error instanceof Error ? commit.error.message : t("composer.errors.uploadFailed"),
      );
    }
  }, [captureComposerSubmissionOrigin, commitAttachmentsToOrigin, pickImages, t]);

  const handlePasteImage = useCallback(async () => {
    const origin = captureComposerSubmissionOrigin();
    try {
      const newImages = await pickAndPersistImages({
        pickImages: async () => {
          const image = await readClipboardImage(Clipboard);
          return image ? [image] : null;
        },
        persister: composerImageAttachmentPersister,
      });
      if (newImages.length === 0) {
        toastErrorRef.current(t("composer.errors.noClipboardImage"));
        return;
      }
      const commit = await commitAttachmentsToOrigin(
        origin,
        newImages.map((metadata) => ({ kind: "image" as const, metadata })),
      );
      if (commit.status === "pending_durability") {
        throw commit.error;
      }
    } catch (error) {
      console.error("[Composer] Failed to paste clipboard image:", error);
      toastErrorRef.current(t("composer.errors.pasteImageFailed"));
    }
  }, [captureComposerSubmissionOrigin, commitAttachmentsToOrigin, t]);

  const handleNativePasteImages = useCallback(
    (files: readonly NativePastedFile[]) => {
      const origin = captureComposerSubmissionOrigin();
      setPendingNativeImagePastes((pending) => pending + 1);
      void (async () => {
        try {
          const newImages = await pickAndPersistImages({
            pickImages: async () => {
              const pasted = normalizeNativePastedImages(files);
              const result = [];
              for (const item of pasted) {
                if (
                  item.source.kind === "file_uri" &&
                  (item.mimeType === "image/heic" || item.mimeType === "image/heif")
                ) {
                  const converted = await normalizePickedImageAssets([
                    { uri: item.source.uri, mimeType: item.mimeType, fileName: item.fileName },
                  ]);
                  result.push(...converted);
                } else {
                  result.push(item);
                }
              }
              return result;
            },
            persister: composerImageAttachmentPersister,
          });
          if (newImages.length > 0) {
            const commit = await commitAttachmentsToOrigin(
              origin,
              newImages.map((metadata) => ({ kind: "image" as const, metadata })),
            );
            if (commit.status === "pending_durability") throw commit.error;
          }
        } catch (error) {
          console.error("[Composer] Failed to persist pasted image:", error);
          toastErrorRef.current(t("composer.errors.pasteImageFailed"));
        } finally {
          setPendingNativeImagePastes((pending) => Math.max(0, pending - 1));
        }
      })();
    },
    [captureComposerSubmissionOrigin, commitAttachmentsToOrigin, t],
  );

  const uploadSelectedFiles = useCallback(
    async (
      files: SelectedFile[],
      origin: ComposerSubmissionOrigin = captureComposerSubmissionOrigin(),
    ) => {
      if (files.length === 0) return;
      if (!client) {
        retainFailedFiles(
          files.map((file) => ({
            file,
            errorMessage: t("composer.errors.daemonClientDisconnected"),
          })),
          origin.owner.identity,
        );
        return;
      }

      const placeholders = files.map((file) => ({
        id: nextPendingFileId.current++,
        file,
        ownerIdentity: origin.owner.identity,
      }));
      setPendingFiles((pending) => [...pending, ...placeholders]);
      try {
        let result: Awaited<ReturnType<typeof uploadFileAttachmentBatch>>;
        try {
          result = await uploadFileAttachmentBatch({ client, files });
        } catch (error) {
          console.error("[Composer] Failed to upload file:", error);
          retainFailedFiles(
            files.map((file) => ({
              file,
              errorMessage:
                error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
            })),
            origin.owner.identity,
          );
          toastErrorRef.current(
            error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
          );
          return;
        }

        if (result.uploaded.length > 0) {
          const commit = await commitAttachmentsToOrigin(origin, result.uploaded);
          if (commit.status === "pending_durability") {
            // These uploads already have a live origin-draft reference. Retain
            // the reference flush for Send; never put their source bytes back
            // into the retry tray where they could create duplicate uploads.
            toastErrorRef.current(
              commit.error instanceof Error
                ? commit.error.message
                : t("composer.errors.uploadFailed"),
            );
          }
        }
        retainFailedFiles(result.failed, origin.owner.identity);
        if (result.failed.length > 0) {
          toastErrorRef.current(
            result.failed[0]?.errorMessage ?? t("composer.errors.uploadFailed"),
          );
        }
      } finally {
        setPendingFiles((pending) => pending.filter((entry) => !placeholders.includes(entry)));
      }
    },
    [captureComposerSubmissionOrigin, client, commitAttachmentsToOrigin, retainFailedFiles, t],
  );

  const handleRetryFailedFile = useCallback(
    (id: number) => {
      const failed = failedFiles.find((entry) => entry.id === id);
      if (!failed) return;
      setFailedFiles((entries) => entries.filter((entry) => entry.id !== id));
      void uploadSelectedFiles([failed.file]);
    },
    [failedFiles, uploadSelectedFiles],
  );

  const handleRemoveFailedFile = useCallback((id: number) => {
    setFailedFiles((entries) => entries.filter((entry) => entry.id !== id));
  }, []);

  const handleInspectSubmission = useCallback((record: SubmissionRecoveryRecord) => {
    setSubmissionRecoveryHistoryOpen(false);
    setSubmissionRecoveryInspectorTarget(record);
  }, []);

  const handleOpenSubmissionHistory = useCallback(() => {
    setSubmissionRecoveryHistoryOpen(true);
  }, []);
  const handleCloseSubmissionHistory = useCallback(() => {
    setSubmissionRecoveryHistoryOpen(false);
  }, []);

  const handleDismissSubmissionRecovery = useCallback(
    async (record: SubmissionRecoveryRecord) => {
      if (!matchesComposerOwner(record, composerOwner)) return;
      try {
        const result = await getSubmissionRecoveryStore().dismiss({
          id: record.id,
          expectedRevision: record.revision,
          expectedClientMessageId: record.clientMessageId,
          now: Date.now(),
        });
        if (composerOwnerRef.current !== composerOwner) return;
        if (result.status === "changed") {
          setSubmissionRecoveryInspectorTarget(result.record);
          setSendError("The previous submission changed. Review its latest status.");
        } else {
          setSubmissionRecoveryInspectorTarget(null);
          setSendError(null);
        }
        await refreshReviewableSubmissions();
      } catch (error) {
        if (composerOwnerRef.current !== composerOwner) return;
        setSendError(error instanceof Error ? error.message : "Could not dismiss the reminder.");
      }
    },
    [composerOwner, refreshReviewableSubmissions],
  );

  const applyFreshDraftToComposer = useCallback(
    (snapshot: DraftSubmissionSnapshot, supersededOccurrenceKey: string | null): boolean => {
      if (!submissionBinding?.isCurrent(snapshot)) return false;
      // The explicit fresh occurrence supersedes the old composer preparation.
      // For workspace creation it also releases the old admission lock, so the
      // fresh draft can submit while the original create RPC is still pending.
      // An active-chat send keeps that lock until its own lifecycle settles.
      const released = releaseSupersededComposerSubmissionLocks({
        inFlight: submissionInFlightOwnersRef.current,
        preparing: preparingSubmissionOwnersRef.current,
        ownerIdentity: composerOwner.identity,
        supersededOccurrenceKey,
        releaseInFlight: Boolean(onSubmitMessage),
      });
      if (released.releasedPreparing) {
        setIsPreparingSubmission(preparingSubmissionOwnersRef.current.has(composerOwner.identity));
      }
      replaceUserInput("", { start: 0, end: 0 });
      setSelectedAttachments([]);
      setSubmissionRecoveryInspectorTarget(null);
      setSendError(null);
      focusInput();
      return true;
    },
    [
      composerOwner,
      focusInput,
      onSubmitMessage,
      replaceUserInput,
      setSelectedAttachments,
      submissionBinding,
    ],
  );

  const handleStartFresh = useCallback(
    async (dismissRecord?: SubmissionRecoveryRecord) => {
      if (!submissionBinding) return;
      const owner = composerOwner;
      // Capture the exact durable occurrence at click time. The store CAS, not a
      // render-time memo, decides whether this attempt still owns the draft.
      const expected = submissionBinding.captureRestore();
      let supersededOccurrenceKey = expected.draftOccurrenceKey ?? null;
      let result = await useDraftStore.getState().startFreshDraft(expected);
      if (result.status === "changed") {
        const currentRecord = useDraftStore.getState().getDraftInput(expected.draftKey);
        const current = submissionBinding.captureRestore();
        const isAlreadyEmpty =
          current.submissionCheckpointId === undefined &&
          (currentRecord === undefined ||
            (currentRecord.text === "" && currentRecord.attachments.length === 0));
        if (isAlreadyEmpty) {
          supersededOccurrenceKey = current.draftOccurrenceKey ?? null;
          result = await useDraftStore.getState().startFreshDraft(current);
        }
      }
      if (composerOwnerRef.current !== owner) return;
      if (result.status !== "started") {
        setSendError(
          result.status === "changed"
            ? "Another edit changed this draft. Your current text has been kept."
            : "The fresh draft could not be saved. Check storage and try again.",
        );
        return;
      }
      // A draft can retain a checkpoint ID from another workspace. Only an
      // inspected record from this owner can authorize a reminder change.
      const previousRecords = submissionRecoveryRecords.filter(
        (record) =>
          matchesComposerOwner(record, owner) &&
          record.dismissedAt === undefined &&
          (record.id === dismissRecord?.id ||
            record.id === expected.submissionCheckpointId ||
            (expected.draftOccurrenceKey != null &&
              record.draftOccurrenceKey === expected.draftOccurrenceKey)),
      );
      if (previousRecords.length > 0) {
        await Promise.all(
          previousRecords.map(async (current) => {
            try {
              await getSubmissionRecoveryStore().dismiss({
                id: current.id,
                expectedRevision: current.revision,
                expectedClientMessageId: current.clientMessageId,
                now: Date.now(),
              });
            } catch (error) {
              // Dismissal is presentation only; a failed hide must not undo the
              // durable fresh occurrence or delete the retained evidence.
              console.warn("[Composer] Failed to dismiss the previous submission reminder", error);
            }
          }),
        );
        if (composerOwnerRef.current !== owner) return;
        await refreshReviewableSubmissions();
      }
      applyFreshDraftToComposer(result.snapshot, supersededOccurrenceKey);
    },
    [
      applyFreshDraftToComposer,
      composerOwner,
      refreshReviewableSubmissions,
      submissionBinding,
      submissionRecoveryRecords,
    ],
  );

  const handleDiscardSubmissionRecovery = useCallback(
    async (record: SubmissionRecoveryRecord) => {
      const owner = composerOwner;
      if (!matchesComposerOwner(record, owner)) return;
      const binding = submissionBinding;
      const snapshot = binding?.capture();
      try {
        const result = await getSubmissionRecoveryStore().discardInspected({
          id: record.id,
          expectedRevision: record.revision,
          expectedClientMessageId: record.clientMessageId,
          now: Date.now(),
        });
        if (composerOwnerRef.current !== owner) return;
        if (result.status === "changed") {
          setSubmissionRecoveryInspectorTarget(result.record);
          setSendError("The previous submission changed. Review its latest status.");
          await refreshReviewableSubmissions();
          return;
        }
        if (snapshot?.submissionCheckpointId === record.id && binding?.isCurrent(snapshot)) {
          const fresh = await useDraftStore.getState().startFreshDraft(snapshot);
          if (composerOwnerRef.current !== owner) return;
          if (fresh.status === "persistence_failed") throw fresh.error;
          if (fresh.status === "started") {
            applyFreshDraftToComposer(fresh.snapshot, snapshot?.draftOccurrenceKey ?? null);
          }
        }
        if (composerOwnerRef.current !== owner) return;
        setSubmissionRecoveryInspectorTarget(null);
        setSendError(null);
        await refreshReviewableSubmissions();
      } catch (error) {
        if (composerOwnerRef.current === owner) {
          setSendError(error instanceof Error ? error.message : "Could not save the draft change.");
        }
      }
    },
    [applyFreshDraftToComposer, composerOwner, refreshReviewableSubmissions, submissionBinding],
  );

  const handleRestoreSubmissionRecovery = useCallback(
    (record: SubmissionRecoveryRecord) => {
      const owner = composerOwner;
      const binding = submissionBinding;
      if (record.state === "settled" || !binding || !matchesComposerOwner(record, owner)) {
        return;
      }
      const restoreSnapshot = binding.captureRestore();
      if (
        restoreSnapshot.submissionCheckpointId &&
        restoreSnapshot.submissionCheckpointId !== record.id
      ) {
        setSendError("This draft is linked to another submission checkpoint.");
        return;
      }
      // Restore input and checkpoint in the same CAS state transition. A
      // regular text/attachment callback may begin persistence immediately,
      // so it must only mirror this already-bound state afterward.
      const boundSnapshot = binding.restore({
        snapshot: restoreSnapshot,
        submissionCheckpointId: record.id,
        draftOccurrenceKey: record.draftOccurrenceKey,
        draft: {
          text: record.originalDraft.text,
          attachments: composerWorkspaceAttachment.userAttachmentsOnly(
            record.originalDraft.attachments,
          ),
        },
      });
      if (!boundSnapshot) {
        setSendError("The restored draft changed before its checkpoint could be attached.");
        return;
      }
      replaceUserInput(record.originalDraft.text, record.originalDraft.selection);
      if (record.submission.providerSwitch) {
        useStagedProviderSwitchStore
          .getState()
          .stage(serverId, agentId, record.submission.providerSwitch);
      }
      binding.flushAfterPaint();
      if (!binding.isCurrent(boundSnapshot)) {
        return;
      }
      void (async () => {
        try {
          await flushDraftPersistStorageOrThrow();
          if (composerOwnerRef.current !== owner || !binding.isCurrent(boundSnapshot)) {
            return;
          }
          setSendError(null);
        } catch (error) {
          // A storage failure can happen after a partial write. Keep the
          // in-memory explicit association fail-closed: removing it here
          // would turn an uncertain restored attempt into a fresh send
          // without any user edit or discard.
          console.warn("[Composer] Failed to flush restored submission draft", error);
          toastErrorRef.current(
            error instanceof Error ? error.message : t("composer.errors.failedToSend"),
          );
        }
      })();
    },
    [agentId, composerOwner, replaceUserInput, serverId, submissionBinding, t],
  );

  const handleWebPaste = useCallback(
    ({ paste, isConnected: pasteIsConnected, inputSnapshot }: WebClipboardPasteEvent) => {
      const origin = captureComposerSubmissionOrigin();
      const isOriginCurrent = () => composerOwnerRef.current === origin.owner;
      pendingWebPasteOperationsRef.current += 1;
      setPendingWebPastes((pending) => pending + 1);
      const reportFailure = (error: unknown) => {
        console.error("[Composer] Failed to process pasted clipboard content:", error);
        if (isOriginCurrent()) {
          toastErrorRef.current(
            error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
          );
        }
      };
      void (async () => {
        const retainExactPastedText = async () => {
          if (!paste.shouldCreatePastedTextAttachment) return;
          const currentInput = isOriginCurrent()
            ? messageInputRef.current?.getInputSnapshot()
            : undefined;
          const originText = currentInput?.text ?? origin.textSource.getSnapshot();
          const originSelection = currentInput?.selection;
          let nextText: string;
          let caret: number;
          if (
            inputSnapshot &&
            originText === inputSnapshot.text &&
            originSelection?.start === inputSnapshot.selection.start &&
            originSelection.end === inputSnapshot.selection.end
          ) {
            nextText =
              inputSnapshot.text.slice(0, inputSnapshot.selection.start) +
              paste.text +
              inputSnapshot.text.slice(inputSnapshot.selection.end);
            caret = inputSnapshot.selection.start + paste.text.length;
          } else {
            nextText = originText + paste.text;
            caret = nextText.length;
          }
          if (isOriginCurrent() && messageInputRef.current) {
            messageInputRef.current.replaceText(nextText, { start: caret, end: caret });
          } else {
            // This is intentionally the captured callback, not the latest
            // input ref: a target switch must retain the exact buffer in the
            // origin draft instead of writing it into the next agent.
            origin.onChangeText(nextText);
          }
          try {
            await flushDraftPersistStorageOrThrow();
          } catch (error) {
            // The browser cannot promise reload durability in this case, but
            // the exact source remains in the live origin draft rather than
            // being silently discarded after preventDefault().
            console.warn("[Composer] Failed to durably retain pasted text fallback", error);
          }
        };

        if (paste.shouldCreatePastedTextAttachment) {
          try {
            const pastedText = await persistPastedTextAttachment({
              text: paste.text,
              codePointCount: paste.codePointCount,
              logicalLineCount: paste.logicalLineCount,
            });
            // Do not consider the prevented paste consumed until both the
            // bytes and its origin-draft reference have crossed their
            // durability barriers.
            const commit = await commitAttachmentsToOrigin(origin, [pastedText]);
            if (commit.status === "pending_durability") {
              // The attachment is already present in the live origin draft.
              // Retrying its reference flush is safe; adding this exact text
              // back into the input would duplicate it on the next submit.
              reportFailure(commit.error);
            }
          } catch (error) {
            await retainExactPastedText();
            reportFailure(error);
          }
        }
        if (paste.imageFiles.length > 0) {
          try {
            const result = await persistClipboardImageFiles(paste.imageFiles);
            if (result.attachments.length > 0) {
              const commit = await commitAttachmentsToOrigin(
                origin,
                result.attachments.map((metadata) => ({ kind: "image" as const, metadata })),
              );
              if (commit.status === "pending_durability") {
                reportFailure(commit.error);
              }
            }
            if (result.failed.length > 0) {
              retainFailedFiles(
                result.failed.map(({ file, error }) => ({
                  file: clipboardFileToSelectedFile(file),
                  errorMessage:
                    error instanceof Error ? error.message : "Unable to save pasted image.",
                })),
                origin.owner.identity,
              );
            }
          } catch (error) {
            // None of these source Files has reached the origin draft in this
            // branch. Keep every one visible for explicit retry, then continue
            // with non-image files below.
            retainFailedFiles(
              paste.imageFiles.map(({ file }) => ({
                file: clipboardFileToSelectedFile(file),
                errorMessage:
                  error instanceof Error ? error.message : "Unable to save pasted image.",
              })),
              origin.owner.identity,
            );
            reportFailure(error);
          }
        }
        if (paste.uploadFiles.length > 0) {
          const files = paste.uploadFiles.map(clipboardFileToSelectedFile);
          if (pasteIsConnected && client) {
            await uploadSelectedFiles(files, origin);
          } else {
            retainFailedFiles(
              files.map((file) => ({
                file,
                errorMessage: t("composer.errors.daemonClientDisconnected"),
              })),
              origin.owner.identity,
            );
          }
        }
      })()
        .catch((error) => reportFailure(error))
        .finally(() => {
          pendingWebPasteOperationsRef.current = Math.max(
            0,
            pendingWebPasteOperationsRef.current - 1,
          );
          setPendingWebPastes((pending) => Math.max(0, pending - 1));
        });
    },
    [
      captureComposerSubmissionOrigin,
      client,
      commitAttachmentsToOrigin,
      retainFailedFiles,
      t,
      uploadSelectedFiles,
    ],
  );

  const handlePasteFiles = useCallback(
    (files: File[]) => {
      void uploadSelectedFiles(files.map(selectedFileFromWebFile));
    },
    [uploadSelectedFiles],
  );

  const handlePickFile = useCallback(async () => {
    const origin = captureComposerSubmissionOrigin();
    if (!client) {
      toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
      return;
    }
    try {
      const files = await pickFiles();
      if (!files) return;
      await uploadSelectedFiles(files, origin);
    } catch (error) {
      console.error("[Composer] Failed to upload file:", error);
      toastErrorRef.current(
        error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
      );
    }
  }, [captureComposerSubmissionOrigin, client, pickFiles, t, uploadSelectedFiles]);

  const handleGenericFilesDropped = useCallback(
    async (items: DroppedItem[]) => {
      const origin = captureComposerSubmissionOrigin();
      try {
        const files = droppedItemsToSelectedFiles(items);
        if (files.length === 0) return;
        if (!client || !isConnected) {
          toastErrorRef.current(t("composer.errors.daemonClientDisconnected"));
          return;
        }
        focusInput();
        await uploadSelectedFiles(files, origin);
      } catch (error) {
        console.error("[Composer] Failed to upload dropped files:", error);
        toastErrorRef.current(
          error instanceof Error ? error.message : t("composer.errors.uploadFailed"),
        );
      }
    },
    [captureComposerSubmissionOrigin, client, focusInput, isConnected, t, uploadSelectedFiles],
  );

  const handleRemoveAttachment = useCallback(
    (index: number) => {
      forgeAutoAttachRef.current?.markForgeAttachmentRemoved(selectedAttachments[index]);
      const didRemoveWorkspaceAttachment = removeAttachment({
        selectedAttachments,
        index,
      });
      if (didRemoveWorkspaceAttachment) {
        return;
      }
      setSelectedAttachments((prev) =>
        removeComposerAttachmentAtIndex({ attachments: prev, index }),
      );
    },
    [removeAttachment, selectedAttachments, setSelectedAttachments],
  );

  const handleOpenAttachment = useCallback(
    (attachment: ComposerAttachment) => {
      if (attachment.kind === "pasted_text") {
        const index = selectedAttachments.findIndex(
          (candidate) =>
            candidate.kind === "pasted_text" && candidate.metadata.id === attachment.metadata.id,
        );
        if (index >= 0) {
          setPastedTextInspectorTarget({ attachment, index });
        }
        return;
      }
      openComposerAttachment({
        attachment,
        setLightboxMetadata,
        openWorkspaceAttachment: openAttachment,
        openExternalUrl: (url) => {
          void openExternalUrl(url);
        },
      });
    },
    [openAttachment, selectedAttachments],
  );

  const handleCancelAgent = useCallback(() => {
    const targetAgentId = agentIdRef.current;
    const cancellation = cancelComposerAgent({
      client,
      agentId: targetAgentId,
      isAgentRunning,
      isConnected,
    });
    if (!cancellation) return;
    const requestId = getHostRuntimeStore().beginAgentCancellation(serverId, targetAgentId);
    void cancellation
      .catch((error) => {
        const message = resolveErrorMessage(error);
        if (message && message.trim().length > 0) {
          toastErrorRef.current(message);
        }
      })
      .finally(() => {
        getHostRuntimeStore().settleAgentCancellation(serverId, targetAgentId, requestId);
      });
    messageInputRef.current?.focus();
  }, [client, isAgentRunning, isConnected, serverId]);

  const focusMessageInputForKeyboardAction = useCallback(() => {
    focusMessageInputWithPlatformStrategy(messageInputRef);
  }, []);

  const isVoiceModeForAgent = resolveIsVoiceModeForAgent(voice, serverId, agentId);

  const handleToggleRealtimeVoice = useCallback(() => {
    attemptStartRealtimeVoice({
      voice,
      isConnected,
      hasAgent,
      serverId,
      agentId,
      toastErrorRef,
    });
  }, [agentId, hasAgent, isConnected, serverId, voice]);

  const handleRestoreQueuedMessage = useCallback(
    (message: RestoredQueuedMessage) => {
      replaceUserInput(message.text);
      setSelectedAttachments(message.attachments);
      if (message.providerSwitch) {
        useStagedProviderSwitchStore.getState().stage(serverId, agentId, message.providerSwitch);
      }
      focusInput();
    },
    [agentId, focusInput, replaceUserInput, serverId, setSelectedAttachments],
  );
  const handleQueuedMessageAlreadySending = useCallback(() => {
    toastErrorRef.current(t("composer.queue.alreadySending"));
  }, [t]);
  const handleQueueError = useCallback(
    (error: unknown) => {
      setSendError(resolveErrorMessage(error) ?? t("composer.errors.failedToSend"));
    },
    [t],
  );

  const handleQueue = useCallback(
    (payload: MessagePayload) => {
      const outgoingAttachments = buildOutgoingAttachments(attachments);
      if (runComposerClientCommand(payload.text, outgoingAttachments.length > 0)) return;
      const inputSnapshot = messageInputRef.current?.getInputSnapshot() ?? {
        text: payload.text,
        selection: { start: payload.text.length, end: payload.text.length },
      };
      void sendMessageWithContent(
        payload.text,
        outgoingAttachments,
        undefined,
        inputSnapshot,
        true,
      );
    },
    [attachments, buildOutgoingAttachments, runComposerClientCommand, sendMessageWithContent],
  );

  // An open autocomplete owns the arrows; otherwise they may recall sent messages.
  const handleCommandKeyPress = useCallback(
    (event: ComposerKeyPressEvent) => {
      if (autocompleteRef.current?.onKeyPress(event)) return true;
      const recalledText = recall.handleKeyPress(event, () =>
        selectAgentSentMessages(useSessionStore.getState().sessions[serverId], agentId),
      );
      if (recalledText === null) return false;
      event.preventDefault();
      replaceUserInput(recalledText);
      return true;
    },
    [agentId, recall, replaceUserInput, serverId],
  );

  const cancelButtonStyle = useCallback(
    (state: PressableStateCallbackType) => buildCancelButtonStyle(state.pressed, isConnected),
    [isConnected],
  );

  const isVoiceSwitching = voice?.isVoiceSwitching ?? false;
  const voiceButtonDisabled = !isConnected || isVoiceSwitching;
  const realtimeVoiceButtonStyle = useCallback(
    (state: PressableStateCallbackType & { hovered?: boolean }) =>
      buildRealtimeVoiceButtonStyle(state.pressed, voiceButtonDisabled),
    [voiceButtonDisabled],
  );

  const activeActionContent = useMemo(
    () => (
      <ComposerCancelButton
        discGlyphSize={discGlyphSize}
        cancelButtonStyle={cancelButtonStyle}
        handleCancelAgent={handleCancelAgent}
        isConnected={isConnected}
        isCancellingAgent={isCancellingAgent}
        agentInterruptKeys={agentInterruptKeys}
        t={t}
      />
    ),
    [
      agentInterruptKeys,
      discGlyphSize,
      cancelButtonStyle,
      handleCancelAgent,
      isCancellingAgent,
      isConnected,
      t,
    ],
  );

  const voiceModeContent = useMemo(
    () =>
      offersVoiceMode({
        isVoiceModeForAgent,
        hasAgent,
        isAgentRunning,
        showVoice: mode.showVoice,
      }) ? (
        <View style={styles.rightControls}>
          <ComposerVoiceModeButton
            glyph={toolbarGlyph}
            handleToggleRealtimeVoice={handleToggleRealtimeVoice}
            isConnected={isConnected}
            isVoiceSwitching={isVoiceSwitching}
            realtimeVoiceButtonStyle={realtimeVoiceButtonStyle}
            voiceToggleKeys={voiceToggleKeys}
            t={t}
          />
        </View>
      ) : null,
    [
      toolbarGlyph,
      handleToggleRealtimeVoice,
      hasAgent,
      isAgentRunning,
      isConnected,
      isVoiceModeForAgent,
      isVoiceSwitching,
      mode.showVoice,
      realtimeVoiceButtonStyle,
      t,
      voiceToggleKeys,
    ],
  );

  const showsUsage = mode.showUsage;
  const beforeVoiceContent = useMemo(
    () =>
      hasAgent && showsUsage ? (
        <View style={styles.contextWindowMeterSlot}>
          <ContextWindowMeter
            serverId={serverId}
            agentId={agentId}
            maxTokens={agentState.contextWindowMaxTokens}
            usedTokens={agentState.contextWindowUsedTokens}
            totalCostUsd={agentState.totalCostUsd}
            sessionMetrics={agentState.sessionMetrics}
            toolbarRing={TOOLBAR_RINGS[controlSizing]}
          />
        </View>
      ) : null,
    [
      hasAgent,
      showsUsage,
      serverId,
      agentId,
      agentState.contextWindowMaxTokens,
      agentState.contextWindowUsedTokens,
      agentState.totalCostUsd,
      agentState.sessionMetrics,
      controlSizing,
    ],
  );

  const hasGithubAttachment = useMemo(
    () => selectedAttachments.some((attachment) => forgeItemKey(attachment) !== null),
    [selectedAttachments],
  );
  // Composer stays mounted for each focused agent, so avoid a forge CLI call
  // until the forge-specific picker or attachment presentation is visible.
  const { forge } = useCheckoutPrStatusQuery({
    serverId,
    cwd,
    enabled: isConnected && cwd.trim().length > 0 && (isGithubPickerOpen || hasGithubAttachment),
  });
  const forgePresentation = useMemo(() => getForgePresentation(forge), [forge]);

  const githubSearchQueryTrimmed = githubSearchQuery.trim();
  const githubSearchResultsQuery = useForgeSearchQuery({
    client,
    serverId,
    cwd,
    query: githubSearchQueryTrimmed,
    supportsForgeSearch,
    enabled: resolveGithubSearchEnabled(isGithubPickerOpen, isConnected, cwd),
  });

  const githubSearchItemsRaw = githubSearchResultsQuery.isPlaceholderData
    ? undefined
    : githubSearchResultsQuery.data?.items;
  const githubSearchItems = useMemo(() => githubSearchItemsRaw ?? [], [githubSearchItemsRaw]);

  const attachmentMenuItems = useMemo<AttachmentMenuItem[]>(() => {
    const items: AttachmentMenuItem[] = [
      {
        id: "image",
        label: t("composer.attachments.addImage"),
        icon: <ThemedImageIcon size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePickImage();
        },
      },
    ];
    if (isNative) {
      items.push({
        id: "paste-image",
        label: t("composer.attachments.pasteImage"),
        icon: <ThemedClipboardPaste size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePasteImage();
        },
      });
    }
    items.push(
      {
        id: "github",
        label: t("composer.attachments.addIssueOrPr", {
          context: forgePresentation.changeRequestContext,
        }),
        icon: renderForgeAttachmentIcon(forgePresentation.icon),
        onSelect: () => {
          setIsGithubPickerOpen(true);
        },
      },
      ...pluginAttachments.menuItems,
      {
        id: "file",
        label: t("composer.attachments.addFile"),
        icon: <ThemedPaperclip size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />,
        onSelect: () => {
          void handlePickFile();
        },
      },
    );
    return items;
  }, [
    forgePresentation,
    handlePasteImage,
    handlePickFile,
    handlePickImage,
    pluginAttachments.menuItems,
    t,
  ]);

  const handleToggleGithubItem = useCallback(
    (item: ForgeSearchItem) => {
      const nextAttachments = toggleForgeAttachmentFromPicker({
        current: attachments,
        item,
        markForgeAttachmentRemoved: (attachment) =>
          forgeAutoAttachRef.current?.markForgeAttachmentRemoved(attachment),
      });
      setSelectedAttachments(nextAttachments);
      setIsGithubPickerOpen(false);
      setGithubSearchQuery("");
    },
    [attachments, setSelectedAttachments, setGithubSearchQuery, setIsGithubPickerOpen],
  );

  const leftContent = useMemo(() => {
    const controls = renderLeftContent({
      agentControls,
      agentId,
      serverId,
      focusInput,
      isCompactLayout,
      showAgentControls: mode.showAgentControls,
      showToolbar: !isFullscreen,
    });
    return controls ? (
      <ComposerInputProvider value={composerInput}>{controls}</ComposerInputProvider>
    ) : null;
  }, [
    agentControls,
    agentId,
    composerInput,
    focusInput,
    isCompactLayout,
    isFullscreen,
    mode.showAgentControls,
    serverId,
  ]);

  const handleAttachButtonRef = useCallback((node: View | null) => {
    attachButtonRef.current = node;
  }, []);

  const handleSelectionChange = useCallback(
    (selection: { start: number; end: number }) => {
      if (isWeb) {
        cursorPublication.stage(selection.start);
      } else {
        cursor.setState(selection.start);
      }
    },
    [cursorPublication, cursor],
  );

  const handleFocusChange = useCallback(
    (focused: boolean) => {
      reportInputFocus(focused);
      if (focused) {
        onAttentionInputFocus?.();
      }
    },
    [onAttentionInputFocus, reportInputFocus],
  );

  const handleLightboxClose = useCallback(() => {
    setLightboxMetadata(null);
  }, []);
  const lightboxSource = useMemo<ImageLightboxSource | null>(
    () => (lightboxMetadata ? { type: "attachment", metadata: lightboxMetadata } : null),
    [lightboxMetadata],
  );

  const handleGithubPickerOpenChange = useCallback(
    (open: boolean) => {
      setIsGithubPickerOpen(open);
      if (!open) {
        setGithubSearchQuery("");
      }
    },
    [setGithubSearchQuery],
  );

  // Fullscreen fills the dock slot: the chain down to the input stretches and drops
  // the inline padding, which the fullscreen presentation supplies itself.
  const inputAreaContainerStyle = useMemo(
    () => [
      styles.inputAreaContainer,
      isComposerLocked && styles.inputAreaLocked,
      isFullscreen && styles.inputAreaFullscreen,
    ],
    [isComposerLocked, isFullscreen],
  );
  const inputAreaContentStyle = useMemo(
    () => [styles.inputAreaContent, isFullscreen && styles.fullscreenFill],
    [isFullscreen],
  );
  const messageInputContainerStyle = useMemo(
    () => [styles.messageInputContainer, isFullscreen && styles.fullscreenFill],
    [isFullscreen],
  );
  const visibleComposerText = hasLatentSubmissionPresentation ? "" : currentComposerText;
  const visibleComposerAttachments = useMemo(
    () => (hasLatentSubmissionPresentation ? [] : selectedAttachments),
    [hasLatentSubmissionPresentation, selectedAttachments],
  );

  const attachmentTray = useMemo(
    () =>
      renderAttachmentTray({
        serverId,
        selectedAttachments: visibleComposerAttachments,
        savingImageIds,
        savingImageLabel: t("renameModal.saving"),
        pendingFiles: pendingFilesForCurrentOwner,
        failedFiles: failedFilesForCurrentOwner,
        reviewableSubmissions,
        historicalSubmissionCount: historicalSubmissions.length,
        hasUnresolvedSubmissionCheckpoint,
        isComposerLocked,
        handleOpenAttachment,
        handleRemoveAttachment,
        handleRetryFailedFile,
        handleRemoveFailedFile,
        handleInspectSubmission,
        handleOpenSubmissionHistory,
        handleStartFresh,
        handleInspectAgain: refreshReviewableSubmissions,
        labels: {
          openImage: t("composer.attachments.openImage"),
          removeImage: t("composer.attachments.removeImage"),
          removeFile: t("composer.attachments.removeFile"),
          openGithub: (kind: string, numberLabel: string) =>
            t("composer.attachments.openGithub", { kind, number: numberLabel }),
          removeGithub: (kind: string, numberLabel: string) =>
            t("composer.attachments.removeGithub", { kind, number: numberLabel }),
        },
      }),
    [
      handleOpenAttachment,
      handleRemoveAttachment,
      handleRetryFailedFile,
      handleRemoveFailedFile,
      handleInspectSubmission,
      handleOpenSubmissionHistory,
      handleStartFresh,
      refreshReviewableSubmissions,
      isComposerLocked,
      serverId,
      visibleComposerAttachments,
      savingImageIds,
      pendingFilesForCurrentOwner,
      failedFilesForCurrentOwner,
      reviewableSubmissions,
      historicalSubmissions,
      hasUnresolvedSubmissionCheckpoint,
      t,
    ],
  );

  // Fullscreen deliberately suppresses editable attachment controls. Keep only
  // durable recovery checkpoints visible there so an uncertain/accepted
  // submission can still be inspected without exposing ordinary attachments.
  const fullscreenRecoverySlot = useMemo(() => {
    const recoveryAttachments = renderSubmissionRecoveryAttachments({
      reviewableSubmissions,
      historicalSubmissionCount: historicalSubmissions.length,
      hasUnresolvedSubmissionCheckpoint,
      handleInspectSubmission,
      handleOpenSubmissionHistory,
      handleInspectAgain: refreshReviewableSubmissions,
      handleStartFresh,
    });
    if (recoveryAttachments.length === 0) return null;
    return (
      <View style={styles.attachmentTray} testID="composer-fullscreen-submission-recovery-tray">
        {recoveryAttachments}
      </View>
    );
  }, [
    handleInspectSubmission,
    handleOpenSubmissionHistory,
    handleStartFresh,
    historicalSubmissions.length,
    refreshReviewableSubmissions,
    reviewableSubmissions,
    hasUnresolvedSubmissionCheckpoint,
  ]);

  const autocompleteConfiguration = useMemo(
    () => ({
      setUserInput: replaceUserInput,
      serverId,
      agentId,
      draft: commandDraft,
      canExecuteClientSlashCommand: buildOutgoingAttachments(attachments).length === 0,
      onClientSlashCommand: runClientSlashCommand,
      pluginClientSlashCommands,
    }),
    [
      replaceUserInput,
      serverId,
      agentId,
      commandDraft,
      buildOutgoingAttachments,
      attachments,
      runClientSlashCommand,
      pluginClientSlashCommands,
    ],
  );

  const isSubmitLoadingVisible =
    isPreparingSubmission ||
    selectedAttachments.some(
      (item) => item.kind === "image" && savingImageIds.has(item.metadata.id),
    ) ||
    isProcessing ||
    isSubmitLoading ||
    hasLatentSubmissionPresentation ||
    isUploadingFile ||
    pendingNativeImagePastes > 0 ||
    pendingWebPastes > 0;
  const isSubmitDisabled =
    isSubmitLoadingVisible || (waitForForgeAutoAttachOnSubmit && isForgeResolving);

  // Disable drops while submitting/uploading: the submit path clears and restores attachments,
  // so a drop in that window would be lost or land on a locked draft. `disabled` hides the
  // backdrop and rejects the drop atomically, instead of accepting a drop with no feedback.
  useFileDrop(
    {
      onFiles: handleImagesDropped,
      onGenericFiles: handleGenericFilesDropped,
      onWorkspaceFile: handleWorkspaceFileDropped,
    },
    // A mode without attachments refuses files by any route, not only the button.
    { disabled: isSubmitLoadingVisible || !mode.showAttachments },
  );

  // Focusing the composer on a touch screen raises the on-screen keyboard over the conversation.
  const messageInputAutoFocus = autoFocus && isDesktopWebBreakpoint && hasFinePointer;
  const submitLoadingPressHandler = isAgentRunning ? handleCancelAgent : undefined;
  const displayError = externalError || sendError || failedStartupSettings?.errorMessage;
  const sendErrorNode = useMemo(
    () =>
      displayError ? (
        <Alert variant="error" size="sm" description={displayError} testID="composer-error">
          {failedStartupSettings ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onPress={handleRetryFailedStartupSettings}
                testID="retry-failed-startup-settings"
              >
                {t("common.actions.retry")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onPress={handleDismissFailedStartupSettings}
                testID="dismiss-failed-startup-settings"
              >
                {t("common.actions.dismiss")}
              </Button>
            </>
          ) : null}
        </Alert>
      ) : null,
    [
      displayError,
      failedStartupSettings,
      handleDismissFailedStartupSettings,
      handleRetryFailedStartupSettings,
      t,
    ],
  );
  const handleClosePastedTextInspector = useCallback(() => {
    setPastedTextInspectorTarget(null);
  }, []);
  const handleCloseSubmissionRecoveryInspector = useCallback(() => {
    setSubmissionRecoveryInspectorTarget(null);
  }, []);
  const githubEmptyText = githubSearchResultsQuery.isFetching
    ? t("composer.github.searching")
    : t("composer.github.noResults");
  const recoveryStateForData = isDraftHydrated
    ? (acceptedCleanup ?? recoveryInspectionState)
    : "loading";
  const recoveryInspectionDataSet = useMemo(
    () => (isWeb ? { submissionRecoveryState: recoveryStateForData } : undefined),
    [recoveryStateForData],
  );

  const stagedSwitchBannerNode = useMemo(() => {
    if (!stagedSwitch || !stagedProviderLabel || isStagedSwitchInFlight) return null;
    const message = isAgentRunning
      ? t("composer.providerSwitch.switchingAfterTurn", { provider: stagedProviderLabel })
      : t("composer.providerSwitch.switchingNextMessage", { provider: stagedProviderLabel });
    return (
      <View style={styles.stagedSwitchBanner} testID="staged-provider-switch-banner">
        <View style={styles.stagedSwitchLabelRow}>
          <ThemedArrowRightLeft size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
          <Text style={styles.stagedSwitchText} numberOfLines={1}>
            {message}
          </Text>
        </View>
        <Button
          variant="ghost"
          size="sm"
          onPress={handleCancelStagedSwitch}
          testID="cancel-staged-provider-switch"
        >
          {t("common.actions.cancel")}
        </Button>
      </View>
    );
  }, [
    handleCancelStagedSwitch,
    isAgentRunning,
    isStagedSwitchInFlight,
    stagedProviderLabel,
    stagedSwitch,
    t,
  ]);

  const messageInputNode = (
    <RenderProfile id="MessageInput">
      <StableMessageInput
        ref={messageInputRef}
        editingSession={editingSession}
        submissionError={sendErrorNode}
        value={visibleComposerText}
        onChangeText={setUserInput}
        onSubmit={handleSubmit}
        onSubmitFullscreenExit={captureSubmitFullscreenExit}
        hasExternalContent={hasExternalContent}
        allowEmptySubmit={allowEmptySubmit}
        submitButtonAccessibilityLabel={submitButtonAccessibilityLabel}
        submitButtonTestID={submitButtonTestID}
        submitIcon={submitIcon}
        isSubmitDisabled={isSubmitDisabled}
        isSubmitLoading={isSubmitLoadingVisible}
        preserveHeightOnSubmit={submitBehavior === "preserve-and-lock"}
        attachments={visibleComposerAttachments}
        cwd={cwd}
        attachmentMenuItems={attachmentMenuItems}
        onAttachButtonRef={handleAttachButtonRef}
        onWebPaste={mode.showAttachments ? handleWebPaste : undefined}
        onAddImages={mode.showAttachments ? addImages : undefined}
        onPasteFiles={mode.showAttachments ? handlePasteFiles : undefined}
        onPasteImages={mode.showAttachments ? handleNativePasteImages : undefined}
        client={client}
        isReadyForDictation={isDictationReady}
        placeholder={messagePlaceholder}
        autoFocus={messageInputAutoFocus}
        autoFocusKey={`${serverId}:${agentId}:${autoFocusKey ?? ""}`}
        disabled={isComposerLocked || isSubmitLoading}
        leftContent={leftContent}
        beforeVoiceContent={beforeVoiceContent}
        voiceModeContent={voiceModeContent}
        activeActionContent={activeActionContent}
        voiceServerId={serverId}
        voiceAgentId={agentId}
        isAgentRunning={isAgentRunning}
        defaultSendBehavior={activeSendBehavior}
        sendShortcut={appSettings.sendShortcut}
        onQueue={supportsQueue ? handleQueue : undefined}
        onSubmitLoadingPress={submitLoadingPressHandler}
        onKeyPress={handleCommandKeyPress}
        onSelectionChange={handleSelectionChange}
        onFocusChange={handleFocusChange}
        inputWrapperStyle={inputWrapperStyle}
        attachmentSlot={attachmentTray}
        fullscreenRecoverySlot={fullscreenRecoverySlot}
        isSubmissionPresentationMasked={hasLatentSubmissionPresentation}
        inputMode={inputMode}
        readOnly={readOnly}
        textReplacement={textReplacement}
        submitLabel={submitLabel}
      />
    </RenderProfile>
  );

  const handleDockLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (isFullscreen) return;
      const height = Math.round(event.nativeEvent.layout.height);
      if (height === lastDockHeightRef.current) return;
      lastDockHeightRef.current = height;
      onComposerHeightChange?.(event.nativeEvent.layout.height);
    },
    [isFullscreen, onComposerHeightChange],
  );

  return (
    <>
      <ComposerKeyboardRegistration
        messageInputRef={messageInputRef}
        isAgentRunning={isAgentRunning}
        isConnected={isConnected}
        handleCancelAgent={handleCancelAgent}
        focusMessageInputForKeyboardAction={focusMessageInputForKeyboardAction}
      />
      <View
        testID="composer-root"
        dataSet={recoveryInspectionDataSet}
        style={
          isFullscreen ? animatedStaticStyles.fullscreenContainer : animatedStaticStyles.container
        }
      >
        <AttachmentLightbox source={lightboxSource} onClose={handleLightboxClose} />
        <PastedTextSheet
          target={pastedTextInspectorTarget}
          onClose={handleClosePastedTextInspector}
          onRemove={handleRemoveAttachment}
        />
        <SubmissionRecoverySheet
          record={submissionRecoveryInspectorRecord}
          onClose={handleCloseSubmissionRecoveryInspector}
          onDiscard={handleDiscardSubmissionRecovery}
          onRestore={handleRestoreSubmissionRecovery}
          onDismiss={handleDismissSubmissionRecovery}
          onStartFresh={inspectorCanStartFresh ? handleStartFresh : undefined}
        />
        <SubmissionRecoveryHistorySheet
          records={historicalSubmissions}
          visible={submissionRecoveryHistoryOpen}
          onClose={handleCloseSubmissionHistory}
          onSelect={handleInspectSubmission}
        />
        {/* Input area */}
        <View
          style={inputAreaContainerStyle}
          dataSet={isFullscreen ? undefined : CHAT_COLUMN_RAIL_DATASET}
          onLayout={handleDockLayout}
        >
          <View style={inputAreaContentStyle}>
            {!isFullscreen && hasAgent && supportsQueue ? (
              <ComposerQueueTrack
                serverId={serverId}
                agentId={agentId}
                sendBehavior={appSettings.sendBehavior}
                providerLabel={providerLabel}
                onMessageSent={onMessageSent}
                onRestore={handleRestoreQueuedMessage}
                onAlreadySending={handleQueuedMessageAlreadySending}
                onError={handleQueueError}
              />
            ) : null}
            {isFullscreen ? null : stagedSwitchBannerNode}
            {!isFullscreen && sendErrorNode}

            <ComposerInputCap fullscreen={isFullscreen}>
              <ComposerAutocompleteBinding
                text={textSource}
                cursor={cursor}
                recall={recall}
                inputRef={messageInputRef}
                anchorStyle={messageInputContainerStyle}
                show={mode.showAutocomplete && !isFullscreen && !isComposerLocked}
                ref={autocompleteRef}
                configuration={autocompleteConfiguration}
              >
                <ComposerForgeBinding
                  text={textSource}
                  configuration={forgeConfiguration}
                  ref={forgeAutoAttachRef}
                  onResolvingChange={setIsForgeResolving}
                />

                {/* MessageInput handles everything: text, dictation, attachments, all buttons */}
                {messageInputNode}
                <ComposerGithubPicker
                  items={githubSearchItems}
                  searchQuery={githubSearchQuery}
                  searchPending={
                    githubSearchResultsQuery.isPlaceholderData ||
                    githubSearchResultsQuery.isFetching
                  }
                  emptyText={githubEmptyText}
                  selectedAttachments={selectedAttachments}
                  open={isGithubPickerOpen}
                  anchorRef={attachButtonRef}
                  changeRequestContext={forgePresentation.changeRequestContext}
                  onOpenChange={handleGithubPickerOpenChange}
                  onSearchQueryChange={setGithubSearchQuery}
                  onToggleItem={handleToggleGithubItem}
                />
                {pluginAttachments.picker}
              </ComposerAutocompleteBinding>
            </ComposerInputCap>
          </View>
        </View>
      </View>
    </>
  );
}

const animatedStaticStyles = RNStyleSheet.create({
  container: {
    flexDirection: "column",
    // Propagate the viewport's height constraint down to the scrolling input.
    flexShrink: 1,
    position: "relative",
  },
  fullscreenContainer: {
    flexDirection: "column",
    flex: 1,
    minHeight: 0,
    position: "relative",
  },
});

const styles = StyleSheet.create((theme: Theme) => ({
  borderSeparator: {
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.border,
  },
  inputAreaContainer: {
    flexShrink: 1,
    position: "relative",
    minHeight: FOOTER_HEIGHT,
    marginHorizontal: "auto",
    alignItems: "center",
    width: "100%",
    overflow: "visible",
    paddingHorizontal: theme.spacing[4],
  },
  inputAreaLocked: {
    opacity: 0.6,
  },
  inputAreaFullscreen: {
    flex: 1,
    minHeight: 0,
    alignItems: "stretch",
    paddingHorizontal: 0,
  },
  fullscreenFill: {
    flex: 1,
    minHeight: 0,
    maxWidth: "100%",
  },
  inputAreaContent: {
    flexShrink: 1,
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    gap: theme.spacing[3],
  },
  messageInputContainer: {
    flexShrink: 1,
    position: "relative",
    width: "100%",
    gap: theme.spacing[3],
  },
  cancelButton: {
    ...toolbarSlot(),
    alignItems: "center",
    justifyContent: "center",
  },
  cancelButtonDisc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.palette.red[600],
    alignItems: "center",
    justifyContent: "center",
  },
  rightControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: TOOLBAR_CONTROL_GAP,
  },
  contextWindowMeterSlot: {
    ...toolbarSlot(),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  voiceModeDisc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    alignItems: "center",
    justifyContent: "center",
  },
  realtimeVoiceButton: {
    ...toolbarSlot(),
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  realtimeVoiceButtonActive: {
    backgroundColor: theme.colors.palette.green[600],
    borderColor: theme.colors.palette.green[800],
  },
  discPressed: {
    opacity: 0.7,
  },
  attachmentTray: {
    flexDirection: "row",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  failedAttachment: {
    width: 260,
    maxWidth: "100%",
    gap: theme.spacing[1],
    alignItems: "flex-start",
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  stagedSwitchBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1.5],
    paddingVertical: theme.spacing[1],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    gap: theme.spacing[2],
  },
  stagedSwitchLabelRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
  },
  stagedSwitchText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
})) as unknown as Record<string, object>;

const ThemedAttachmentSpinner = withUnistyles(LoadingSpinner);
const ThemedArrowRightLeft = withUnistyles(ArrowRightLeft);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedCircleDot = withUnistyles(CircleDot);
const ThemedAudioLines = withUnistyles(AudioLines);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedClipboardPaste = withUnistyles(ClipboardPaste);
const ThemedFileText = withUnistyles(FileText);
const iconForegroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function renderForgeAttachmentIcon(icon: string): ReactElement {
  return (
    <ForgeBrandIcon iconKind={icon} size={ICON_SIZE.md} uniProps={iconForegroundMutedMapping} />
  );
}

const githubPrPillIcon = (
  <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const githubIssuePillIcon = (
  <ThemedCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
);
const filePillIcon = <ThemedFileText size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />;

const pendingFilePillIcon = (
  <ThemedAttachmentSpinner size={18} uniProps={iconForegroundMutedMapping} />
);
