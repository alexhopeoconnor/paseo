import type { SelectedFile } from "@/attachments/selected-file";
import {
  type ImageSendClient,
  type ImageUploadClient,
  prepareImageAttachmentsForSend,
  withRetainedAttachments,
} from "@/attachments/service";
import {
  assertUploadSize,
  FileUploadTooLargeError,
  getUploadMaxBytes,
} from "@/attachments/upload-limit";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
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
import { ComposerProviderSwitchOutcomeError } from "@/composer/submission/provider-switch-outcome";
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

interface ComposerMessagePayload {
  messageId: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments: ReturnType<typeof splitComposerAttachmentsForSubmit>["attachments"];
}

export interface ComposerSendClient extends ImageSendClient {
  getLastServerInfoMessage: () => {
    features?: { uploadedImageAttachments?: boolean; imperativeProviderSwitch?: boolean };
  } | null;
  sendAgentMessage: (
    agentId: string,
    text: string,
    options: ComposerMessagePayload & {
      activeTurnBehavior?: AgentActiveTurnBehavior;
      providerSwitch?: StagedProviderSwitch;
    },
  ) => Promise<unknown>;
  switchAgentProvider: (
    agentId: string,
    target: StagedProviderSwitch,
  ) => Promise<{ agent: AgentSnapshotPayload }>;
  // COMPAT(legacyCompoundProviderSwitch): added in v0.23.0, remove after 2027-06-27.
  switchAgentProviderAndSendLegacy: (
    agentId: string,
    options: StagedProviderSwitch & ComposerMessagePayload & { text: string },
  ) => Promise<{ agent?: AgentSnapshotPayload; deliveryStatus?: "queued" }>;
  listAgentQueue: (agentId: string) => Promise<{ items: readonly unknown[] }>;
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
  client: ImageUploadClient;
  files: SelectedFile[];
}): Promise<Extract<ComposerAttachment, { kind: "file" }>[]> {
  const result = await uploadFileAttachmentBatch(input);
  if (result.failed.length > 0) {
    throw (
      result.failed[0]?.sizeError ?? new Error(result.failed[0]?.errorMessage ?? "Upload failed.")
    );
  }
  return result.uploaded;
}

export interface FileUploadBatchFailure {
  file: SelectedFile;
  errorMessage: string;
  sizeError?: FileUploadTooLargeError;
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
  client: Pick<ComposerSendClient, "uploadFile" | "isRelayed">;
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

  const maxBytes = getUploadMaxBytes(input.client);

  for (const file of input.files) {
    try {
      const bytes = await file.readBytes(maxBytes);
      assertUploadSize({ fileName: file.fileName, size: bytes.byteLength, maxBytes });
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
        ...(error instanceof FileUploadTooLargeError ? { sizeError: error } : {}),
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
  waitForAgentArchiveSettled?: () => Promise<void>;
  /** Synchronous, target-bound admission after all preparation and immediately before transport. */
  assertAdmission?: () => void;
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
    error instanceof ComposerProviderSwitchOutcomeError ||
    (error instanceof DaemonConnectionError &&
      (error.outcome === "unknown" || error.code === "DAEMON_REQUEST_TIMEOUT"))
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

function assertFinalAdmission(
  input: Pick<DispatchComposerAgentMessageInput, "assertAdmission">,
): void {
  input.assertAdmission?.();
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

async function publishObservedSwitchFailure(
  input: Pick<DispatchComposerAgentMessageInput, "onProviderSwitchCommitted">,
  error: unknown,
): Promise<void> {
  if (!(error instanceof AgentProviderSwitchError) || !error.agent) return;
  try {
    await input.onProviderSwitchCommitted?.(error.agent);
  } catch {
    // The original switch error remains the cause after publishing its snapshot.
  }
}

function isKnownUnwritten(error: unknown): boolean {
  return error instanceof DaemonConnectionError && error.outcome === "not-written";
}

async function sendLegacyProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  staged: StagedProviderSwitch,
  message: ComposerMessagePayload,
): Promise<unknown> {
  assertFinalAdmission(input);
  let result: Awaited<ReturnType<ComposerSendClient["switchAgentProviderAndSendLegacy"]>>;
  try {
    result = await input.client.switchAgentProviderAndSendLegacy(input.agentId, {
      ...staged,
      ...message,
      text: input.text,
    });
  } catch (error) {
    if (isKnownUnwritten(error)) throw error;
    await publishObservedSwitchFailure(input, error);
    throw new ComposerProviderSwitchOutcomeError("unknown", error);
  }
  try {
    if (isQueuedDeliveryResult(result)) input.onProviderSwitchQueued?.();
    else await input.onProviderSwitchCommitted?.(result.agent);
  } catch (error) {
    throw new ComposerProviderSwitchOutcomeError("unknown", error);
  }
  return result;
}

async function sendQueuedProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  staged: StagedProviderSwitch,
  message: ComposerMessagePayload,
): Promise<unknown> {
  let result: unknown;
  try {
    result = await input.client.sendAgentMessage(input.agentId, input.text, {
      ...message,
      activeTurnBehavior: "queue",
      providerSwitch: staged,
    });
  } catch (error) {
    if (isKnownUnwritten(error)) throw error;
    await publishObservedSwitchFailure(input, error);
    throw new ComposerProviderSwitchOutcomeError("unknown", error);
  }
  try {
    if (isQueuedDeliveryResult(result)) input.onProviderSwitchQueued?.();
    else await input.onProviderSwitchCommitted?.(undefined);
  } catch (error) {
    throw new ComposerProviderSwitchOutcomeError("unknown", error);
  }
  return result;
}

async function sendAfterProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  staged: StagedProviderSwitch,
  message: ComposerMessagePayload,
): Promise<unknown> {
  let agent: AgentSnapshotPayload;
  try {
    ({ agent } = await input.client.switchAgentProvider(input.agentId, staged));
  } catch (error) {
    if (isKnownUnwritten(error)) throw error;
    await publishObservedSwitchFailure(input, error);
    throw new ComposerProviderSwitchOutcomeError("known-unsent", error);
  }
  try {
    await input.onProviderSwitchCommitted?.(agent);
    assertFinalAdmission(input);
  } catch (error) {
    throw new ComposerProviderSwitchOutcomeError("known-unsent", error);
  }
  try {
    return await input.client.sendAgentMessage(input.agentId, input.text, {
      ...message,
      ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
    });
  } catch (error) {
    throw new ComposerProviderSwitchOutcomeError(
      isKnownUnwritten(error) ? "known-unsent" : "unknown",
      error,
    );
  }
}

async function switchProviderAndSend(
  input: DispatchComposerAgentMessageInput,
  staged: StagedProviderSwitch,
  message: ComposerMessagePayload,
): Promise<unknown> {
  if (input.client.getLastServerInfoMessage()?.features?.imperativeProviderSwitch !== true) {
    return await sendLegacyProviderSwitch(input, staged, message);
  }
  const { items } = await input.client.listAgentQueue(input.agentId);
  assertFinalAdmission(input);
  return items.length > 0
    ? await sendQueuedProviderSwitch(input, staged, message)
    : await sendAfterProviderSwitch(input, staged, message);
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
  const userMessage = createUserMessage({
    clientMessageId,
    text: input.text,
    timestamp,
    images: [...wirePayload.images, ...sent.images],
    attachments: sent.attachments,
  });
  const pendingProviderSwitch = buildPendingProviderSwitch(input, clientMessageId, timestamp);
  beginDispatchSubmission(input, clientMessageId, userMessage, pendingProviderSwitch);
  try {
    await input.waitForAgentArchiveSettled?.();
    const imagePayload = await prepareImagePayload(
      input,
      wirePayload.images,
      wirePayload.imageData,
    );
    const message: ComposerMessagePayload = {
      messageId: clientMessageId,
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    };
    let result: unknown;
    if (input.stagedProviderSwitch) {
      result = await switchProviderAndSend(input, input.stagedProviderSwitch, message);
    } else {
      assertFinalAdmission(input);
      result = await input.client.sendAgentMessage(input.agentId, input.text, {
        ...message,
        ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
      });
    }
    if (isQueuedDeliveryResult(result)) {
      input.submission.reject(
        input.agentId,
        clientMessageId,
        input.presentation?.presentationToken,
      );
      return;
    }
    input.submission.accept(input.agentId, clientMessageId, input.presentation?.presentationToken);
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
  const sw = input.stagedProviderSwitch;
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
type EnqueueComposerAgentMessageInput = Omit<
  DispatchComposerAgentMessageInput,
  "submission" | "activeTurnBehavior"
> & { onProviderSwitchQueued?: () => void };

async function writeQueuedMessage(
  input: EnqueueComposerAgentMessageInput,
  text: string,
  queued: Parameters<ComposerSendClient["sendAgentMessage"]>[2],
): Promise<void> {
  try {
    await input.client.sendAgentMessage(input.agentId, text, queued);
  } catch (error) {
    if (input.stagedProviderSwitch && !isKnownUnwritten(error)) {
      await publishObservedSwitchFailure(input, error);
      throw new ComposerProviderSwitchOutcomeError("unknown", error);
    }
    throw error;
  }
}

function settleQueuedProviderSwitch(input: EnqueueComposerAgentMessageInput): void {
  if (!input.stagedProviderSwitch) return;
  try {
    input.onProviderSwitchQueued?.();
  } catch (error) {
    throw new ComposerProviderSwitchOutcomeError("unknown", error);
  }
}

export async function enqueueComposerAgentMessage(
  input: EnqueueComposerAgentMessageInput,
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
          }),
        )
      : null;
  let optimistic = optimisticWirePayload ? buildOptimistic(optimisticWirePayload) : null;
  try {
    await input.waitForAgentArchiveSettled?.();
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
      ...(input.stagedProviderSwitch ? { providerSwitch: input.stagedProviderSwitch } : {}),
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    };
    assertFinalAdmission(input);
    await writeQueuedMessage(input, text, queued);
    optimistic?.commit();
    settleQueuedProviderSwitch(input);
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
