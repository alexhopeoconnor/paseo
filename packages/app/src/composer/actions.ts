import type { SelectedFile } from "@/attachments/selected-file";
import { prepareImageAttachmentsForSend, withRetainedAttachments } from "@/attachments/service";
import { FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import type { AgentProvider, ProviderOptions } from "@getpaseo/protocol/agent-types";
import { isLeadingSlashCommand } from "@getpaseo/protocol/timeline-turn";
import { optimisticEnqueueAgentMessage } from "@/agent-queue";
import type { SyncClient } from "@/sync";
import type {
  ActiveTurnBehavior,
  AgentActiveTurnBehavior,
  AgentAttachment,
  AgentSnapshotPayload,
  ForgeSearchItem,
  UploadedFileAttachment,
} from "@getpaseo/protocol/messages";
import {
  AgentProviderSwitchError,
  DaemonConnectionError,
} from "@getpaseo/client/internal/daemon-client";
import type { StagedProviderSwitch } from "@/composer/provider-switch";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  UserComposerAttachment,
} from "@/attachments/types";
import {
  isWorkspaceAttachment,
  userAttachmentsOnly,
} from "@/attachments/workspace-attachment-utils";
import { forgeItemKey } from "@/composer/attachments/forge-item-key";
import {
  prepareComposerSendPayload,
  splitComposerAttachmentsForSubmit,
  type ComposerAttachmentSubmitFormat,
  type PreparedComposerSendPayload,
} from "@/composer/attachments/submit";
import {
  createPendingProviderSwitchItem,
  createUserMessage,
  generateMessageId,
  toDaemonUploadedImageAttachments,
  type ProviderSwitchItem,
  type UserMessageItem,
} from "@/types/stream";
import type {
  MessageSubmissionPresentation,
  MessageSubmissionPromotionOutcome,
  MessageSubmissionRejectionOutcome,
} from "@/composer/submission/model";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";
import { i18n } from "@/i18n/i18next";

export interface AttachmentPersister {
  persistFromBlob: (input: {
    blob: Blob;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  persistFromFileUri: (input: {
    uri: string;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  persistFromDataUrl: (input: {
    dataUrl: string;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  deleteAttachments: (metadata: AttachmentMetadata[]) => Promise<void> | void;
}

export interface ComposerSendClient {
  sendAgentMessage: (
    agentId: string,
    text: string,
    options: {
      messageId: string;
      activeTurnBehavior?: AgentActiveTurnBehavior;
      images?: Array<{ data: string; mimeType: string }>;
      attachments: PreparedComposerSendPayload["attachments"];
    },
  ) => Promise<unknown>;
  switchAgentProvider?: (
    agentId: string,
    options: {
      provider: AgentProvider;
      model?: string | null;
      modeId?: string | null;
      thinkingOptionId?: string | null;
      providerOptions?: ProviderOptions;
      text: string;
      messageId: string;
      images?: Array<{ data: string; mimeType: string }>;
      attachments?: PreparedComposerSendPayload["attachments"];
      activeTurnBehavior?: "queue";
    },
  ) => Promise<{ agent?: AgentSnapshotPayload }>;
  uploadFile: (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => Promise<{
    requestId: string;
    file: UploadedFileAttachment | null;
    error: string | null;
  }>;
  getLastServerInfoMessage: () => { features?: { uploadedImageAttachments?: boolean } } | null;
  sync?: SyncClient["sync"];
}

export interface ComposerCancelClient {
  cancelAgent: (agentId: string) => Promise<void> | void;
}

/**
 * Fork presentation leases and the host queue's staged provider switch share
 * one begin call. A bare presentation is accepted for existing fork call sites;
 * a wrapper carries a provider switch alongside it.
 */
export type MessageSubmissionBeginOptions =
  | MessageSubmissionPresentation
  | {
      presentation?: MessageSubmissionPresentation;
      providerSwitch?: ProviderSwitchItem;
    };

export interface MessageSubmissionWriter {
  begin: (
    agentId: string,
    message: UserMessageItem,
    options?: MessageSubmissionBeginOptions,
  ) => void;
  promote?: (
    agentId: string,
    clientMessageId: string,
    presentationToken: string,
  ) => MessageSubmissionPromotionOutcome;
  abort?: (
    agentId: string,
    clientMessageId: string,
    presentationToken: string,
  ) => MessageSubmissionRejectionOutcome;
  accept: (agentId: string, clientMessageId: string, presentationToken?: string) => void;
  reject: (
    agentId: string,
    clientMessageId: string,
    presentationToken?: string,
  ) => MessageSubmissionRejectionOutcome;
}

export async function pickAndPersistImages(input: {
  pickImages: () => Promise<PickedImageAttachmentInput[] | null>;
  persister: Pick<
    AttachmentPersister,
    "persistFromBlob" | "persistFromFileUri" | "persistFromDataUrl"
  >;
}): Promise<AttachmentMetadata[]> {
  const result = await input.pickImages();
  if (!result?.length) return [];
  return await Promise.all(
    result.map(async (picked) => {
      const fileName = picked.fileName ?? null;
      const mimeType = picked.mimeType;
      if (picked.source.kind === "blob") {
        return await input.persister.persistFromBlob({
          blob: picked.source.blob,
          mimeType,
          fileName,
        });
      }
      if (picked.source.kind === "data_url") {
        return await input.persister.persistFromDataUrl({
          dataUrl: picked.source.dataUrl,
          mimeType,
          fileName,
        });
      }
      return await input.persister.persistFromFileUri({
        uri: picked.source.uri,
        mimeType,
        fileName,
      });
    }),
  );
}

export async function uploadFileAttachments(input: {
  client: Pick<ComposerSendClient, "uploadFile">;
  files: SelectedFile[];
}): Promise<Extract<ComposerAttachment, { kind: "file" }>[]> {
  const result = await uploadFileAttachmentBatch(input);
  if (result.failed.length > 0) {
    throw new Error(result.failed[0]?.errorMessage ?? "Upload failed.");
  }
  return result.uploaded;
}

export interface FileUploadBatchFailure {
  file: SelectedFile;
  errorMessage: string;
}

export interface FileUploadBatchResult {
  uploaded: Extract<ComposerAttachment, { kind: "file" }>[];
  failed: FileUploadBatchFailure[];
}

/**
 * Validate every file in the batch before issuing an upload, then retain every
 * acknowledged upload if a later request fails. The caller can retry only the
 * returned failures without duplicating successful remote files.
 */
export async function uploadFileAttachmentBatch(input: {
  client: Pick<ComposerSendClient, "uploadFile">;
  files: SelectedFile[];
}): Promise<FileUploadBatchResult> {
  const result: Extract<ComposerAttachment, { kind: "file" }>[] = [];
  const prepared: Array<{
    source: SelectedFile;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
  }> = [];
  const preflightFailures: FileUploadBatchFailure[] = [];

  for (const file of input.files) {
    try {
      const bytes = await file.readBytes();
      if (bytes.byteLength > FILE_UPLOAD_MAX_BYTES) {
        throw new Error(
          i18n.t("composer.errors.fileTooLarge", { size: "50MB", fileName: file.fileName }),
        );
      }
      prepared.push({
        source: file,
        fileName: file.fileName,
        mimeType: file.mimeType,
        bytes,
      });
    } catch (error) {
      preflightFailures.push({
        file,
        errorMessage: error instanceof Error ? error.message : "Unable to read file.",
      });
    }
  }

  // Never start an upload if the batch cannot be fully preflighted. This
  // prevents a valid leading file from being orphaned behind an invalid one.
  // Return every source file for explicit retry: valid files here were never
  // attempted and must not disappear merely because a sibling was invalid.
  if (preflightFailures.length > 0) {
    const bySource = new Map(preflightFailures.map((failure) => [failure.file, failure]));
    return {
      uploaded: [],
      failed: [
        ...preflightFailures,
        ...input.files
          .filter((file) => !bySource.has(file))
          .map((file) => ({
            file,
            errorMessage: "Upload was not started because another file failed preflight.",
          })),
      ],
    };
  }

  const failures: FileUploadBatchFailure[] = [];
  for (const file of prepared) {
    try {
      const response = await input.client.uploadFile(file);
      if (response.error || !response.file) {
        throw new Error(response.error ?? "Upload failed.");
      }
      result.push({ kind: "file", attachment: response.file });
    } catch (error) {
      failures.push({
        file: file.source,
        errorMessage: error instanceof Error ? error.message : "Upload failed.",
      });
    }
  }

  return { uploaded: result, failed: failures };
}

export function removeComposerAttachmentAtIndex<T extends ComposerAttachment>(input: {
  attachments: T[];
  index: number;
  /**
   * Compatibility-only. Local attachment bytes are released by reference-aware
   * draft GC, never synchronously from an individual pill removal: the same
   * metadata can still be held by a queued message or recovery checkpoint.
   */
  deleteAttachments?: AttachmentPersister["deleteAttachments"];
}): T[] {
  return input.attachments.filter((_, i) => i !== input.index);
}

export interface CancelComposerAgentInput {
  client: ComposerCancelClient | null;
  agentId: string;
  isAgentRunning: boolean;
  isConnected: boolean;
}

export function cancelComposerAgent(input: CancelComposerAgentInput): Promise<void> | null {
  if (!input.isAgentRunning) return null;
  if (!input.isConnected || !input.client) return null;
  try {
    return Promise.resolve(input.client.cancelAgent(input.agentId));
  } catch (error) {
    return Promise.reject(error);
  }
}

export interface DispatchComposerAgentMessageInput {
  client: ComposerSendClient;
  agentId: string;
  text: string;
  attachments: ComposerAttachment[];
  attachmentSubmitFormat?: ComposerAttachmentSubmitFormat;
  uploadImages?: (images: AttachmentMetadata[]) => Promise<UploadedFileAttachment[] | undefined>;
  submission: MessageSubmissionWriter;
  activeTurnBehavior?: ActiveTurnBehavior;
  activeTurnId?: string;
  supportsActiveTurnSteering?: boolean;
  /** Reused only for an explicitly persisted retry/queue item. */
  clientMessageId?: string;
  /**
   * Caller-prepared payload is reused for timeline presentation. Its image
   * bytes are reused for the older-host inline fallback; capable hosts upload
   * the persisted image bytes instead.
   */
  preparedPayload?: PreparedComposerSendPayload;
  /** An immediate local row was already installed before durable preflight. */
  presentation?: MessageSubmissionPresentation;
  /** Avoid a second row when the exact presentation lease has been promoted. */
  alreadyPresented?: boolean;
  currentProvider?: AgentProvider | null;
  currentModel?: string | null;
  stagedProviderSwitch?: StagedProviderSwitch | null;
  onProviderSwitchCommitted?: (agent: AgentSnapshotPayload | undefined) => void | Promise<void>;
  onProviderSwitchQueued?: () => void;
}

function buildPendingProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  clientMessageId: string,
  timestamp: Date,
): ProviderSwitchItem | undefined {
  if (
    !input.stagedProviderSwitch ||
    !input.client.switchAgentProvider ||
    !input.currentProvider ||
    input.stagedProviderSwitch.provider === input.currentProvider
  ) {
    return undefined;
  }
  return createPendingProviderSwitchItem({
    clientMessageId,
    fromProvider: input.currentProvider,
    toProvider: input.stagedProviderSwitch.provider,
    fromModel: input.currentModel ?? null,
    toModel: input.stagedProviderSwitch.model,
    timestamp,
  });
}

function isQueuedDeliveryResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "deliveryStatus" in result &&
    result.deliveryStatus === "queued"
  );
}

/**
 * The host may already hold this enqueue after the transport lost the
 * response. A timeout is treated the same way: the request may have reached
 * the host, so automatic draft restore could duplicate it on resend.
 */
export function isUnknownComposerQueueOutcome(error: unknown): boolean {
  return (
    error instanceof DaemonConnectionError &&
    (error.outcome === "unknown" || error.code === "DAEMON_REQUEST_TIMEOUT")
  );
}

async function prepareImagePayload(
  input: Pick<DispatchComposerAgentMessageInput, "client" | "uploadImages">,
  images: AttachmentMetadata[],
  inlineImages?: ReadonlyArray<{ data: string; mimeType: string }>,
) {
  return await withRetainedAttachments(images, async () => {
    if (input.uploadImages) return { attachments: await input.uploadImages(images) };
    return await prepareImageAttachmentsForSend({
      client: input.client,
      images,
      ...(inlineImages && inlineImages.length > 0 ? { inlineImages: [...inlineImages] } : {}),
    });
  });
}

function beginDispatchSubmission(
  input: DispatchComposerAgentMessageInput,
  clientMessageId: string,
  userMessage: UserMessageItem,
  pendingProviderSwitch: ProviderSwitchItem | undefined,
): void {
  if (!input.alreadyPresented) {
    input.submission.begin(input.agentId, userMessage, {
      ...(input.presentation ? { presentation: input.presentation } : {}),
      ...(pendingProviderSwitch ? { providerSwitch: pendingProviderSwitch } : {}),
    });
    return;
  }
  const presentationToken = input.presentation?.presentationToken;
  const promotion = presentationToken
    ? input.submission.promote?.(input.agentId, clientMessageId, presentationToken)
    : undefined;
  if (promotion === "canonical-observed") {
    throw new Error("A canonical message was observed before this submission could be dispatched.");
  }
  if (promotion !== "promoted") {
    throw new Error("The submission presentation is no longer current.");
  }
}

type PreparedImagePayload = Awaited<ReturnType<typeof prepareImagePayload>>;

async function dispatchProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  clientMessageId: string,
  wirePayload: PreparedComposerSendPayload,
  imagePayload: PreparedImagePayload,
): Promise<void> {
  const staged = input.stagedProviderSwitch;
  if (!staged || !input.client.switchAgentProvider) return;
  const result = await input.client.switchAgentProvider(input.agentId, {
    provider: staged.provider,
    model: staged.model,
    modeId: staged.modeId,
    thinkingOptionId: staged.thinkingOptionId,
    providerOptions: staged.providerOptions,
    text: input.text,
    messageId: clientMessageId,
    ...(imagePayload.images ? { images: imagePayload.images } : {}),
    attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
  });
  if (isQueuedDeliveryResult(result)) {
    // Queue acceptance is host ownership, not a dispatched timeline row.
    input.submission.reject(input.agentId, clientMessageId, input.presentation?.presentationToken);
    input.onProviderSwitchQueued?.();
    return;
  }
  input.submission.accept(input.agentId, clientMessageId, input.presentation?.presentationToken);
  await input.onProviderSwitchCommitted?.(result.agent);
}

async function dispatchDirect(
  input: DispatchComposerAgentMessageInput,
  clientMessageId: string,
  wirePayload: PreparedComposerSendPayload,
  imagePayload: PreparedImagePayload,
): Promise<void> {
  const result = await input.client.sendAgentMessage(input.agentId, input.text, {
    messageId: clientMessageId,
    ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
    ...(imagePayload.images ? { images: imagePayload.images } : {}),
    attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
  });
  if (isQueuedDeliveryResult(result)) {
    // The host accepted the message into its durable queue. Remove the
    // optimistic dispatch row; the queue track presents it until the host
    // actually dispatches it.
    input.submission.reject(input.agentId, clientMessageId, input.presentation?.presentationToken);
    return;
  }
  input.submission.accept(input.agentId, clientMessageId, input.presentation?.presentationToken);
}

/**
 * The host may advertise that a running turn cannot be steered. The optimistic
 * row must not join that turn in that case, or for slash commands that start a
 * new command rather than a steering message. Old hosts omit the capability, so
 * it stays optimistic.
 */
export function resolveOptimisticSteerTurnId(input: {
  activeTurnBehavior?: ActiveTurnBehavior;
  activeTurnId?: string;
  stagedProviderSwitch?: StagedProviderSwitch | null;
  supportsActiveTurnSteering?: boolean;
  text: string;
}): string | undefined {
  if (input.activeTurnBehavior !== "steer") return undefined;
  if (!input.activeTurnId) return undefined;
  if (input.stagedProviderSwitch) return undefined;
  // COMPAT(supportsActiveTurnSteering): added in v0.21.1, remove after 2027-06-12 once daemon floor >= v0.21.1.
  if (input.supportsActiveTurnSteering === false) return undefined;
  if (isLeadingSlashCommand(input.text)) return undefined;
  return input.activeTurnId;
}

export async function dispatchComposerAgentMessage(
  input: DispatchComposerAgentMessageInput,
): Promise<void> {
  const wirePayload =
    input.preparedPayload ??
    (await prepareComposerSendPayload({
      attachments: input.attachments,
      format: input.attachmentSubmitFormat,
      // Image transport is prepared below: modern hosts receive uploads, while
      // older hosts receive inline bytes. The local timeline only needs metadata.
    }));
  const clientMessageId = input.clientMessageId ?? generateMessageId();
  const timestamp = new Date();
  const sent = separateUploadedImages(wirePayload.attachments);
  const optimisticTurnId = resolveOptimisticSteerTurnId({
    activeTurnBehavior: input.activeTurnBehavior,
    activeTurnId: input.activeTurnId,
    stagedProviderSwitch: input.stagedProviderSwitch,
    supportsActiveTurnSteering: input.supportsActiveTurnSteering,
    text: input.text,
  });
  const userMessage = createUserMessage({
    clientMessageId,
    text: input.text,
    timestamp,
    images: [...wirePayload.images, ...sent.images],
    attachments: sent.attachments,
    ...(optimisticTurnId ? { turnId: optimisticTurnId } : {}),
  });
  const pendingProviderSwitch = buildPendingProviderSwitch(input, clientMessageId, timestamp);
  beginDispatchSubmission(input, clientMessageId, userMessage, pendingProviderSwitch);
  try {
    const imagePayload = await prepareImagePayload(
      input,
      wirePayload.images,
      wirePayload.imageData,
    );
    if (input.stagedProviderSwitch && input.client.switchAgentProvider) {
      await dispatchProviderSwitch(input, clientMessageId, wirePayload, imagePayload);
      return;
    }
    await dispatchDirect(input, clientMessageId, wirePayload, imagePayload);
  } catch (error) {
    input.submission.reject(input.agentId, clientMessageId, input.presentation?.presentationToken);
    if (error instanceof AgentProviderSwitchError && error.agent) {
      await input.onProviderSwitchCommitted?.(error.agent);
    }
    throw error;
  }
}

/** Images the host already holds render as images, the way its timeline echo does. */
function separateUploadedImages(attachments: AgentAttachment[]) {
  const uploads: UploadedFileAttachment[] = [];
  const rest: AgentAttachment[] = [];
  for (const attachment of attachments) {
    if (attachment.type === "uploaded_file" && attachment.role === "image") {
      uploads.push(attachment);
    } else {
      rest.push(attachment);
    }
  }
  const images = toDaemonUploadedImageAttachments(
    uploads.map(({ id, fileName, mimeType, size, path }) => ({
      id,
      fileName,
      mimeType,
      size,
      path,
    })),
  );
  return { images: images ?? [], attachments: rest };
}

function buildOptimisticQueueItem(input: {
  messageId: string;
  text: string;
  wirePayload: PreparedComposerSendPayload;
  stagedProviderSwitch: StagedProviderSwitch | null | undefined;
  canSwitchProvider: boolean;
}) {
  const attachments: AgentAttachment[] = [
    ...input.wirePayload.attachments,
    ...input.wirePayload.images.map(
      (image): UploadedFileAttachment => ({
        type: "uploaded_file",
        id: image.id,
        fileName: image.fileName ?? "image",
        mimeType: image.mimeType,
        size: 0,
        path: "",
        role: "image",
      }),
    ),
  ];
  const sw = input.canSwitchProvider ? input.stagedProviderSwitch : null;
  const providerSwitch = sw
    ? {
        provider: sw.provider,
        ...(sw.model !== null ? { model: sw.model } : {}),
        ...(sw.modeId !== null ? { modeId: sw.modeId } : {}),
        ...(sw.thinkingOptionId !== null ? { thinkingOptionId: sw.thinkingOptionId } : {}),
        ...(sw.providerOptions ? { providerOptions: sw.providerOptions } : {}),
      }
    : undefined;
  return {
    id: input.messageId,
    enqueuedAt: new Date().toISOString(),
    text: input.text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(providerSwitch ? { providerSwitch } : {}),
    sender: { kind: "user" as const },
    held: false,
    state: "queued" as const,
  };
}

/**
 * Hands a message to the host's queue. The timeline gets no row until the host dispatches it;
 * until then the queue track shows it optimistically while the send is in flight. A staged
 * provider switch goes with the message: the host switches when the message's turn comes.
 */
export async function enqueueComposerAgentMessage(
  input: Omit<
    DispatchComposerAgentMessageInput,
    | "submission"
    | "activeTurnBehavior"
    | "activeTurnId"
    | "supportsActiveTurnSteering"
    | "onProviderSwitchCommitted"
  > & {
    clientMessageId?: string;
    onProviderSwitchQueued?: () => void;
  },
): Promise<void> {
  const text = input.text.trim();
  if (!text && input.attachments.length === 0) return;
  const messageId = input.clientMessageId ?? generateMessageId();
  // Install the optimistic row before any asynchronous preparation so the
  // queue track can clear a host `held` state immediately. Pasted text has no
  // truthful synchronous wire payload; it gets its row after the bytes resolve.
  let optimisticWirePayload = input.preparedPayload ?? null;
  if (!optimisticWirePayload) {
    try {
      optimisticWirePayload = {
        ...splitComposerAttachmentsForSubmit(input.attachments, {
          format: input.attachmentSubmitFormat,
        }),
        imageData: [],
      };
    } catch {
      // Pasted text requires asynchronous byte preparation.
    }
  }
  const buildOptimistic = (wirePayload: PreparedComposerSendPayload) =>
    input.client.sync
      ? optimisticEnqueueAgentMessage(
          { sync: input.client.sync },
          input.agentId,
          buildOptimisticQueueItem({
            messageId,
            text,
            wirePayload,
            stagedProviderSwitch: input.stagedProviderSwitch,
            canSwitchProvider: Boolean(input.client.switchAgentProvider),
          }),
        )
      : null;
  let optimistic = optimisticWirePayload ? buildOptimistic(optimisticWirePayload) : null;
  try {
    const wirePayload =
      input.preparedPayload ??
      (await prepareComposerSendPayload({
        attachments: input.attachments,
        format: input.attachmentSubmitFormat,
      }));
    optimistic ??= buildOptimistic(wirePayload);
    const imagePayload = await prepareImagePayload(
      input,
      wirePayload.images,
      wirePayload.imageData,
    );
    const queued = {
      messageId,
      activeTurnBehavior: "queue" as const,
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    };
    if (input.stagedProviderSwitch && input.client.switchAgentProvider) {
      await input.client.switchAgentProvider(input.agentId, {
        ...input.stagedProviderSwitch,
        ...queued,
        text,
      });
      optimistic?.commit();
      input.onProviderSwitchQueued?.();
      return;
    }
    await input.client.sendAgentMessage(input.agentId, text, queued);
    optimistic?.commit();
  } catch (error) {
    optimistic?.rollback();
    throw error;
  }
}

export interface OpenComposerAttachmentInput {
  attachment: ComposerAttachment;
  setLightboxMetadata: (metadata: AttachmentMetadata) => void;
  openWorkspaceAttachment: (input: { attachment: ComposerAttachment }) => boolean;
  openExternalUrl: (url: string) => void;
}

export function openComposerAttachment(input: OpenComposerAttachmentInput): void {
  if (input.attachment.kind === "image") {
    input.setLightboxMetadata(input.attachment.metadata);
    return;
  }
  if (
    input.attachment.kind === "file" ||
    input.attachment.kind === "workspace_file" ||
    input.attachment.kind === "pasted_text"
  ) {
    return;
  }
  if (input.attachment.kind === "agent_attachment") {
    // An uploaded image opens through its pill, which holds the downloaded copy.
    if ("url" in input.attachment.attachment) {
      input.openExternalUrl(input.attachment.attachment.url);
    }
    return;
  }
  if (isWorkspaceAttachment(input.attachment)) {
    input.openWorkspaceAttachment({ attachment: input.attachment });
    return;
  }
  input.openExternalUrl(input.attachment.item.url);
}

export function buildForgeAttachment(item: ForgeSearchItem): UserComposerAttachment {
  return item.kind === "change_request"
    ? { kind: "forge_change_request", item }
    : { kind: "forge_issue", item };
}

export function toggleForgeAttachment(
  current: UserComposerAttachment[],
  item: ForgeSearchItem,
): UserComposerAttachment[] {
  const itemKey = `${item.kind}:${item.number}`;
  const matches = (attachment: UserComposerAttachment) => forgeItemKey(attachment) === itemKey;
  if (current.some(matches)) {
    return current.filter((attachment) => !matches(attachment));
  }
  return [...current, buildForgeAttachment(item)];
}

interface ToggleForgeAttachmentFromPickerInput {
  current: UserComposerAttachment[];
  item: ForgeSearchItem;
  markForgeAttachmentRemoved: (attachment: UserComposerAttachment) => void;
}

export function toggleForgeAttachmentFromPicker({
  current,
  item,
  markForgeAttachmentRemoved,
}: ToggleForgeAttachmentFromPickerInput): UserComposerAttachment[] {
  const itemKey = `${item.kind}:${item.number}`;
  const existingAttachment = current.find((attachment) => forgeItemKey(attachment) === itemKey);
  if (existingAttachment) {
    markForgeAttachmentRemoved(existingAttachment);
  }
  return toggleForgeAttachment(current, item);
}

export function findForgeItemByOption(
  items: readonly ForgeSearchItem[],
  optionId: string,
): ForgeSearchItem | undefined {
  return items.find((candidate) => `${candidate.kind}:${candidate.number}` === optionId);
}

export function isAttachmentSelectedForForgeItem(
  current: readonly ComposerAttachment[],
  item: ForgeSearchItem,
): boolean {
  const itemKey = `${item.kind}:${item.number}`;
  return userAttachmentsOnly(current).some((attachment) => forgeItemKey(attachment) === itemKey);
}
