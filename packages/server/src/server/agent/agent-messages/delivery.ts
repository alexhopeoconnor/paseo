import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  AgentTurnChangedError,
  AgentTurnStartRejectedError,
  AgentTurnStartTimeoutError,
  isCommand,
  takeOverOnceAccepted,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import type { PluginAccount } from "@getpaseo/plugin/server";
import {
  EMPTY_PLUGIN_ORIGIN,
  intersectDaemonCallers,
  intersectPermissions,
  resolveBuiltinServiceAccount,
  SYSTEM_PLUGIN_CALLER,
  type DaemonCaller,
} from "../../authorization/index.js";
import { randomUUID } from "node:crypto";
import { fingerprintRequest } from "../../message-receipts/index.js";
import type { UploadedImage, UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type {
  AgentAttachment,
  QueuedProviderSwitch,
  UploadedFileAttachment,
} from "@getpaseo/protocol/messages";
import type { AgentPromptContentBlock, AgentPromptInput } from "../agent-sdk-types.js";
import type { DeliveryEvidence, DeliveryKeys } from "../timeline/index.js";
import {
  promptTextAttachments,
  resolveAgentPrompt,
  type ResolvedAgentPrompt,
} from "../prompt-attachments.js";
import {
  deliveryKeys,
  undeliveredNoticeRequest,
  envelopeMessage,
  prepareAgentMessage,
  prepareAuthoredMessage,
  type AgentPromptSource,
} from "./envelope.js";
import {
  describeAgentMessage,
  type AgentMessageBehavior,
  type QueuedMessageReason,
} from "./guidance.js";
import { findSubmitted } from "./internal/submitted.js";
import {
  toQueuedSenderFromIdentity,
  toUserMessageAuthor,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
  type PersistedQueuedMessage,
  type PromptCallerIdentity,
  type QueuedMessageSender,
  type QueuedMessageUrgency,
  type WithdrawStoreResult,
} from "./store.js";

/** A message's quiet window closes this long after the latest arrival. */
const QUIET_MS = 2000;
/** Steady arrivals cannot keep a quiet window open longer than this. */
const MAX_COLLECTING_MS = 10_000;
/** Bound how long an urgent enqueue awaits its immediate dispatch attempt before returning queued. */
const IMMEDIATE_DISPATCH_TIMEOUT_MS = 5_000;

interface Message {
  recipientId: string;
  messageId?: string;
  source?: AgentPromptSource;
  /** Unified sender account (human or service). Service accounts never stamp `user_message.author`. */
  author?: QueuedMessageSender;
  text: string;
  /** Uploaded images are references, read when the message is dispatched. */
  attachments?: readonly AgentAttachment[];
  sessionMode?: string;
  /** The recipient moves to this provider before the message runs there, alone. */
  providerSwitch?: QueuedProviderSwitch;
  unarchive?: boolean;
  direct?: boolean;
  /** Runs once after durable admission, before any provider or history access. */
  prepare?: (isValid: () => boolean) => Promise<void>;
  clearPendingPermissions?: boolean;
  /** Absent: queue. */
  activeTurnBehavior?: AgentMessageBehavior;
  /** The sender's identity for retries of `messageId`. Another value under that id conflicts. */
  fingerprint?: string;
  beforeDispatch?: () => void;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
}
export interface DispatchedAgentMessageReceipt {
  status: "dispatched";
  disposition: PromptDispatchDisposition;
  messageId: string;
  activeTurnBehavior: AgentMessageBehavior;
  /** What happened to the message. */
  guidance: string;
  dispatched: Promise<PromptDispatchDisposition>;
}
export interface QueuedAgentMessageReceipt {
  status: "queued";
  messageId: string;
  activeTurnBehavior: AgentMessageBehavior;
  /** What happens to the message, and how the sender can change it. */
  guidance: string;
  dispatched: Promise<PromptDispatchDisposition>;
}
export type AgentMessageReceipt = DispatchedAgentMessageReceipt | QueuedAgentMessageReceipt;
export type ProjectedAgentMessageReceipt =
  | {
      disposition: PromptDispatchDisposition;
      messageId: string;
      activeTurnBehavior: AgentMessageBehavior;
      guidance: string;
    }
  | {
      deliveryStatus: "queued";
      messageId: string;
      activeTurnBehavior: AgentMessageBehavior;
      guidance: string;
    };

/** Shared wire/tool projection for an observed agent message receipt. */
export function projectAgentMessageReceipt(
  receipt: AgentMessageReceipt,
): ProjectedAgentMessageReceipt {
  if (receipt.status === "queued") {
    return {
      deliveryStatus: "queued",
      messageId: receipt.messageId,
      activeTurnBehavior: receipt.activeTurnBehavior,
      guidance: receipt.guidance,
    };
  }
  return {
    disposition: receipt.disposition,
    messageId: receipt.messageId,
    activeTurnBehavior: receipt.activeTurnBehavior,
    guidance: receipt.guidance,
  };
}

export type DirectSendResult<Result extends PromptDispatchResult> =
  | Result
  | { disposition: "queued"; receipt: QueuedAgentMessageReceipt }
  | { disposition: "dispatched"; receipt: DispatchedAgentMessageReceipt };

function toDirectReceiptResult(
  receipt: AgentMessageReceipt,
):
  | { disposition: "queued"; receipt: QueuedAgentMessageReceipt }
  | { disposition: "dispatched"; receipt: DispatchedAgentMessageReceipt } {
  if (receipt.status === "queued") {
    return { disposition: "queued", receipt };
  }
  return { disposition: "dispatched", receipt };
}
/** What a queued message is. Urgency and the hold change while it waits. */
type QueuedContent = Omit<EnqueueStoreInput, "urgency" | "held" | "insertBeforeId"> & {
  /** Internal durable uncertainty restored from the store, never set by a new sender. */
  uncertain?: boolean;
};
interface Admitted extends QueuedContent {
  /** claimed: a dispatch has it. It leaves the queue when the provider admits the prompt. */
  state: "queued" | "claimed" | "withdrawn" | "rejected";
  /** The behavior requested when this message was admitted. */
  requestedBehavior: AgentMessageBehavior;
  /** A steer or interrupt that was not released yet. After a Stop it waits like any other message. */
  urgency: QueuedMessageUrgency | null;
  /** A Stop found it in the queue. It waits for a prompt admitted after that Stop. */
  held: boolean;
  /** Crash-interrupted dispatch that saved history cannot prove was not delivered. */
  uncertain: boolean;
  /** True when explicitly released by Send now (`promote`) and allowed to replace a non-steering turn. */
  promoted: boolean;
  /** True when an urgent non-replacing steer was refused with AgentTurnBusyError. */
  steerRefused: boolean;
  outOfBandDeclined: boolean;
  /** Settles once the store holds it. Nothing dispatches it before that. */
  saved: Promise<void>;
  prepared?: Promise<void>;
  /** In-flight immediate dispatch attempt shared by concurrent idempotent retries. */
  immediateAttempt: Promise<AgentMessageReceipt> | null;
  /** Error from the latest failed dispatch attempt for this message. */
  lastDispatchError?: unknown;
  directState?: "pending" | "rolling_back";
  /** A newer direct send may reach the manager once it owns this exact starting turn. */
  startup?: { claimed(): void; superseded(): void };
  direct?: boolean;
  receipt: AgentMessageReceipt;
  resolve(disposition: PromptDispatchDisposition): void;
  reject(error: unknown): void;
  beforeDispatch?: () => void;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  /** Provider admission is known; only its durable receipt/removal may be retried. */
  completion?: PromptDispatchDisposition;
  finalizing?: boolean;
  dispatchAcknowledged?: boolean;
}
/** A queued message with the provider prompt it becomes. */
interface Ready {
  message: Admitted;
  resolved: ResolvedAgentPrompt;
}
/**
 * A recipient's queue. A dispatch in flight for the recipient is its entry in `releasing`:
 * collecting → waiting → releasing, and Stop moves the queue to held.
 */
interface Inbox {
  /**
   * Admission order. A message stays, in its place, until the provider admits the prompt that
   * carries it, so a Stop or a later prompt always finds it here.
   */
  messages: Admitted[];
  phase:
    | "collecting" // The quiet window is open.
    | "waiting" // The window closed; released as soon as the recipient is idle.
    | "held"; // A Stop held it; released with the recipient's next prompt.
  /** Restored at startup, and the recipient's interrupted turn has not been resumed yet. */
  restoring: boolean;
  /** The quiet window while collecting, the busy retry while waiting. */
  cancelTimer(): void;
  cancelCap: (() => void) | null;
  /** A polling queue step is already in line behind the recipient's current operation. */
  advancing: boolean;
  /** Stops seen. A queue step reserved before a Stop is void, whatever is admitted afterwards. */
  stops: number;
}
interface DispatchRequest {
  recipientId: string;
  messageIds: readonly string[];
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  /** Per-message uploaded images so multi-row batches keep each image on the row that owns it. */
  uploadedImagesByMessageId: ReadonlyMap<string, readonly UploadedImage[]>;
  /**
   * Per-message structured text attachments (pasted text). Enveloping flattens a batch into
   * marked provider text, so the canonical rows recover each paste from here instead of the
   * flattened prompt.
   */
  attachmentsByMessageId?: ReadonlyMap<string, readonly AgentAttachment[]>;
  /** The account behind each person's message in the batch, so every row keeps its own author. */
  authorsByMessageId: ReadonlyMap<string, UserMessageAuthor>;
  /** Resolved live caller for the batch (single sender or system with intersected permissions). */
  caller: DaemonCaller;
  activeTurnBehavior: "steer" | "interrupt";
  idleOnly: boolean;
  /** True when this batch may interrupt/replace an active turn if steering is unavailable. */
  replaceRunning: boolean;
  /**
   * Claim this exact prompt at provider admission. A withdrawn message or a Stop that reached
   * the recipient first invalidates it.
   */
  admit(phase?: "turn"): boolean;
  /** Await after history and mode preparation, before any provider prompt can be admitted. */
  beforeDispatch?: () => Promise<void>;
  /** Check preparation validity without claiming the provider prompt. */
  isValid(): boolean;
  sessionMode?: string;
  /** Set when the batch is the one message that carries it. */
  providerSwitch?: QueuedProviderSwitch;
  clearPendingPermissions: boolean;
  unarchive: boolean;
  rearchiveOnLoadFailure?: () => boolean;
}
/** A prompt that does not wait its turn: a person's, or the daemon's own. */
interface DirectPrompt {
  recipientId: string;
  identity?: PromptCallerIdentity;
  prompt: AgentPromptInput;
  /** Raw message text when the caller has it, used if queueing behind a boundary. */
  text?: string;
  /** Raw message attachments when the caller has them, used if queueing behind a boundary. */
  attachments?: readonly AgentAttachment[];
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  messageId?: string;
  sessionMode?: string;
  providerSwitch?: QueuedProviderSwitch;
  activeTurnBehavior?: QueuedMessageUrgency;
  clearPendingPermissions?: boolean;
  fingerprint?: string;
  unarchive?: boolean;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  /** It continues the turn the queue is waiting on, so it takes nothing queued with it. */
  resumesTurn?: boolean;
}
/** The provider prompt a direct prompt became. Unchanged when nothing was queued. */
interface JoinedPrompt {
  /** A prepared join must not carry riders withdrawn while its sender awaits. */
  isValid(): boolean;
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  /** Holds the prompt's author under its message id; empty without an author. */
  authorsByMessageId: ReadonlyMap<string, UserMessageAuthor>;
  messageId?: string;
  sessionMode?: string;
  unarchive: boolean;
}
/** The messages an error concerns. */
type ErrorContext = Pick<DispatchRequest, "recipientId" | "messageIds">;
export type RecipientStartupStatus =
  | { status: "deleted" }
  | { status: "active" | "archived"; clearedMessageIds?: readonly string[] };

interface Dependencies {
  /** Synchronous manager admission before a message enters the queue. */
  assertAdmission?: (recipientId: string) => void;
  /** Holds every admitted message until the provider takes it. */
  store: AgentMessageQueueStore;
  /** Where uploaded image attachments are read from at dispatch. */
  paseoHome?: string;
  /** What startup recovery may do with a recipient's saved messages. Absent: active. */
  recipientStatus?: (recipientId: string) => Promise<RecipientStartupStatus>;
  /** Called after startup recovery confirms durable removal of `clearedMessageIds` rows. */
  onClearedMessageIdsPurged?: (recipientId: string, ids: readonly string[]) => Promise<void> | void;
  /** The recipient's history, to tell which interrupted dispatches already reached it. */
  isDelivered?: (
    message: Pick<EnqueueStoreInput, "recipientId" | "id" | "fingerprint">,
  ) => Promise<boolean>;
  readDeliveryEvidence?: (recipientId: string, keys: DeliveryKeys) => Promise<DeliveryEvidence>;
  /** A message reached its recipient. Resolves before the message leaves the store. */
  onDelivered?: (
    message: Pick<EnqueueStoreInput, "recipientId" | "id" | "fingerprint">,
  ) => Promise<void>;
  /** Includes admitted starts and provider turns, including compaction. */
  isRunning?: (recipientId: string) => boolean;
  /** The recipient's provider can take a message into a running turn. */
  canSteer?: (recipientId: string) => boolean;
  hasPendingPermission?: (recipientId: string) => boolean;
  /** Notify when recipient state changes; admission still checks whether it is idle. */
  subscribe?: (listener: (recipientId: string) => void) => () => void;
  /** The recipient accepted a person's or an agent's prompt. Daemon notices do not count. */
  onPrompt?: (recipientId: string) => boolean;
  /** Notify before a recipient's turn is stopped with no prompt replacing it. */
  onStop?: (listener: (recipientId: string) => void) => () => void;
  /** Notify whenever a recipient no longer has a ready follow-up so a pending turn claim can release. */
  onFollowUpCleared?: (recipientId: string) => void;
  tryRunOutOfBand?(
    request: DispatchRequest,
    onAccepted: () => boolean | void | Promise<boolean | void>,
  ): Promise<boolean>;
  /** Live account lookup for resolving queued batch sender identity at dispatch. */
  resolveSenderAccount?: (sender: QueuedMessageSender) => PluginAccount | null;
  /** The dispatcher awaits request.beforeDispatch immediately before starting a prompt. */
  deferDispatchMark?: boolean;
  /** Hand a batch to the recipient. Resolves once the provider admitted it. */
  dispatch(request: DispatchRequest): Promise<PromptDispatchDisposition>;
  /** Bound the wait for the provider to admit a direct prompt. Unbounded when absent. */
  awaitStart?(recipientId: string, started: Promise<void>): Promise<void>;
  onError(error: unknown, context: ErrorContext): void;
  /** Return a cancellation function. Production uses the daemon's event loop. */
  schedule?: (
    delayMs: number,
    callback: () => void,
    kind?: "quiet" | "collecting" | "dispatch_deadline",
  ) => () => void;
}
export const RECIPIENT_CLOSURE_REASONS = ["archived", "deleted"] as const;
export type RecipientClosureReason = (typeof RECIPIENT_CLOSURE_REASONS)[number];
export type AgentMessageRemovalReason = "withdrawn" | RecipientClosureReason;

export class AgentMessageWithdrawnError extends DOMException {
  readonly reason: AgentMessageRemovalReason;

  constructor(reason: AgentMessageRemovalReason) {
    super("Agent message withdrawn", "AbortError");
    this.reason = reason;
  }
}

export interface AgentMessageDelivery {
  /**
   * Restore the queues saved before the daemon stopped. Call before finish subscriptions,
   * change request watches and clients can ask about a recipient.
   */
  start(options?: {
    /** Resolves once the recipient's restart resume was sent or abandoned. */
    waitForResume?: (recipientId: string) => Promise<void>;
  }): Promise<void>;
  /**
   * Admit a message and resolve once it is saved. A queued one waits for the running turn to
   * end; a steer or an interrupt releases at once, and human or promoted ones take queued items
   * ahead of them.
   */
  enqueue(message: Message): Promise<AgentMessageReceipt>;
  /**
   * Send a prompt directly without sweeping queued messages. Queued messages remain in the queue
   * and dispatch once the turn settles. A non-command prompt that starts after a Stop reopens any
   * Stop-held queue so it drains after this turn.
   */
  sendDirect<Result extends PromptDispatchResult>(
    direct: DirectPrompt,
    send: (joined: JoinedPrompt) => Promise<Result>,
  ): Promise<DirectSendResult<Result>>;
  /**
   * Run an operation on the recipient that starts no turn, in its place among the prompts sent to
   * it. A prompt admitted meanwhile reaches the recipient after the operation.
   */
  runInOrder<Result>(recipientId: string, operation: () => Promise<Result>): Promise<Result>;
  /** The saved queue in delivery order. `held`: it waits for the recipient's next prompt. */
  list(
    recipientId: string,
    options?: { visibleOnly: boolean },
  ): Promise<{ held: boolean; items: PersistedQueuedMessage[] }>;
  /** Settles with the delivery of a message still in the queue. Undefined once it has left. */
  dispatchOf(recipientId: string, messageId: string): Promise<unknown> | undefined;
  /** Take one message back, unless a dispatch already has it. */
  withdraw(recipientId: string, messageId: string): Promise<WithdrawStoreResult>;
  /** Release a message now, with everything queued before it. */
  promote(
    recipientId: string,
    messageId: string,
    urgency: QueuedMessageUrgency,
  ): Promise<
    | { status: "promoted"; dispatched: Promise<readonly string[]> }
    | { status: "not_found" | "already_dispatching" }
  >;
  /** Drop the recipient's queue because the recipient is archived or deleted. */
  clearRecipient(
    recipientId: string,
    reason: RecipientClosureReason,
    options?: { actorAgentId?: string; recipientTitle?: string | null },
  ): Promise<void>;
  /** Message IDs currently queued in memory or awaiting startup purge after a failed clear. */
  pendingMessageIds(recipientId: string): string[];
  /** Sources of messages currently queued in memory for `recipientId`. */
  pendingMessageSources(recipientId: string): Array<AgentPromptSource | null>;
  /** Message IDs whose durable clear failed and still require startup purge. */
  unclearedMessageIds(recipientId: string): string[];
  /** Remove matching messages that the queue still owns before dispatcher handoff. */
  withdrawPending(recipientId: string, matches: (source: AgentPromptSource) => boolean): number;
  /** Archive invalidates queued messages and still-owned direct-prompt riders. */
  withdrawForArchive(recipientId: string): number;
  /** The recipient's saved queue changed. */
  onChange(listener: (recipientId: string) => void): () => void;
  /** A message was admitted to a recipient's queue. */
  onEnqueued(
    listener: (message: {
      recipientId: string;
      id: string;
      source: AgentPromptSource | null;
    }) => void,
  ): () => void;
  /** A message left the queue without being delivered. */
  onWithdrawn(
    listener: (message: {
      recipientId: string;
      recipientTitle?: string | null;
      id: string;
      reason: AgentMessageRemovalReason;
      source: AgentPromptSource | null;
      actorAgentId?: string;
      /** True when startup purged a row whose live archive already announced withdrawal. */
      alreadyAnnounced?: boolean;
    }) => void | Promise<void>,
  ): () => void;
  /**
   * Messages and dispatches that will proceed without a new prompt. Held messages do not count.
   * Pass `{ includeNotifications: false }` to exclude all finish notices (`agent-notification`),
   * or `{ excludeNotificationFrom }` to exclude only `agent-notification` items from those agents.
   */
  hasPending(
    recipientId: string,
    options?: {
      includeNotifications?: boolean;
      excludeNotificationFrom?: ReadonlySet<string>;
    },
  ): boolean;
  /** True when an unheld queued message is ready to drain as soon as the current turn finishes. */
  hasReadyFollowUp(recipientId: string): boolean;
  /** Wake the recipient's queue immediately after its foreground turn finishes. */
  notifyTurnEnded(recipientId: string): void;
  /** Stop admission and wait for the dispatches in flight. The rest of the queue stays saved. */
  close(): Promise<void>;
  /** Completion waits include admitted messages, but return at permission checkpoints and holds. */
  waitForDispatch(recipientId: string, signal: AbortSignal): Promise<void>;
}

const isQueued = (message: Admitted): boolean => message.state === "queued";
/** Uncertain crash recovery is never released by a Stop, prompt or enqueue. */
const isDispatchable = (message: Admitted): boolean =>
  isQueued(message) && !message.uncertain && message.directState !== "rolling_back";
/** A claimed start still has an outcome to await; a known delivery only awaits its receipt. */
const isPendingDelivery = (message: Admitted): boolean =>
  isDispatchable(message) || (message.state === "claimed" && message.completion === undefined);
const isWithdrawn = (message: Admitted): boolean => message.state === "withdrawn";
const isUrgent = (message: Admitted): boolean =>
  isDispatchable(message) && message.urgency !== null;
const isHumanQueued = (message: Admitted): boolean =>
  message.source === null && message.urgency === null;
const isDirectUrgent = (message: Admitted): boolean =>
  isUrgent(message) && (message.promoted || message.source === null);
const canInterruptOrDirectSteer = (message: Admitted): boolean =>
  isUrgent(message) && (message.urgency === "interrupt" || isDirectUrgent(message));
const isOfferable = (message: Admitted): boolean =>
  isDispatchable(message) &&
  !message.outOfBandDeclined &&
  message.sessionMode === undefined &&
  message.providerSwitch === undefined;
const offerable = ({ message }: Ready): boolean => isOfferable(message);

/** The provider reads a person's command itself, so queuing one asks for no turn. */
const isOwnCommand = (message: {
  source: AgentPromptSource | null | undefined;
  text: string;
}): boolean => message.source === null && isCommand(message.text);

function toUploadedImageAttachments(
  uploadedImages: readonly UploadedImage[] | undefined,
): Array<UploadedFileAttachment & { role: "image" }> {
  return (uploadedImages ?? []).map((image) => ({
    type: "uploaded_file",
    role: "image",
    id: image.id,
    fileName: image.fileName,
    mimeType: image.mimeType,
    size: image.size,
    path: image.path,
  }));
}

function isPlainTextBlock(block: AgentPromptContentBlock): block is { type: "text"; text: string } {
  return block.type === "text" && !("contextKind" in block);
}

function directQueueContent(direct: DirectPrompt): {
  text: string;
  attachments: AgentAttachment[];
} {
  if (direct.text !== undefined || direct.attachments !== undefined) {
    return {
      text: direct.text ?? "",
      attachments: [...(direct.attachments ?? [])],
    };
  }
  const uploadedAttachments = toUploadedImageAttachments(direct.uploadedImages);
  if (typeof direct.prompt === "string") {
    return { text: direct.prompt, attachments: uploadedAttachments };
  }
  const textParts: string[] = [];
  const otherAttachments: AgentAttachment[] = [];
  for (const block of direct.prompt) {
    if (isPlainTextBlock(block)) {
      textParts.push(block.text);
    } else if (block.type !== "image") {
      otherAttachments.push(block);
    }
  }
  return {
    text: textParts.join("\n\n"),
    attachments: [...uploadedAttachments, ...otherAttachments],
  };
}

function combine(prompts: AgentPromptInput[]): AgentPromptInput {
  return prompts.every((entry) => typeof entry === "string")
    ? prompts.join("\n\n")
    : prompts.flatMap((entry): AgentPromptContentBlock[] =>
        typeof entry === "string" ? [{ type: "text", text: entry }] : entry,
      );
}

function envelopeEntry({ message, resolved }: Ready): AgentPromptInput {
  return envelopeMessage(resolved.prompt, message.source, message.id).prompt;
}

function formatBatch(batch: Ready[]): AgentPromptInput {
  if (batch.length === 1) {
    const [{ message, resolved }] = batch as [Ready];
    return prepareAgentMessage(resolved.prompt, message.source ?? undefined, message.id).prompt;
  }
  return combine(batch.map(envelopeEntry));
}

const uploadedImagesOf = (batch: Ready[]): UploadedImage[] =>
  batch.flatMap(({ resolved }) => resolved.uploadedImages);
const uploadedImagesByMessageIdOf = (
  batch: Ready[],
): ReadonlyMap<string, readonly UploadedImage[]> =>
  new Map(batch.map(({ message, resolved }) => [message.id, resolved.uploadedImages]));
const attachmentsByMessageIdOf = (
  batch: Ready[],
): ReadonlyMap<string, readonly AgentAttachment[]> =>
  new Map(
    batch
      .map(({ message, resolved }): [string, readonly AgentAttachment[]] => [
        message.id,
        promptTextAttachments(resolved.prompt),
      ])
      .filter(([, attachments]) => attachments.length > 0),
  );
const authorsByMessageIdOf = (batch: Ready[]): ReadonlyMap<string, UserMessageAuthor> =>
  new Map(
    batch.flatMap(({ message }) => {
      // An agent's message or service account never reads as a person's, whatever else it carries.
      const author = message.source ? undefined : toUserMessageAuthor(message.author);
      return author ? [[message.id, author] as const] : [];
    }),
  );
const messagesOf = (batch: Ready[]): Admitted[] => batch.map(({ message }) => message);
const idsOf = (messages: Admitted[]): string[] => messages.map((message) => message.id);

/** What precedes the first provider switch: the part meant for the current provider. */
function beforeSwitch(messages: Admitted[]): Admitted[] {
  const index = messages.findIndex((message) => message.providerSwitch);
  return index < 0 ? messages : messages.slice(0, index);
}

interface DispatchBoundary {
  readonly prompt: AgentPromptInput;
  readonly source: AgentPromptSource | null | undefined;
  readonly sessionMode?: string;
  readonly providerSwitch?: QueuedProviderSwitch;
}

function travelsAlone(entry: DispatchBoundary): boolean {
  return Boolean(entry.providerSwitch) || (!entry.source && isCommand(entry.prompt));
}

function hasConflictingSessionMode(input: {
  groupMode: string | undefined;
  nextMode: string | undefined;
}): boolean {
  // An explicit sessionMode switches modes for this message and onward, so it cannot coalesce
  // onto an earlier group with either a different mode or an unset (implicit) mode.
  return input.nextMode !== undefined && input.groupMode !== input.nextMode;
}

/**
 * Provider switches, explicitly conflicting session modes and non-agent commands require
 * separate, ordered dispatches.
 */
function dispatchGroups<Entry>(input: {
  entries: readonly Entry[];
  boundaryOf: (entry: Entry) => DispatchBoundary;
}): Entry[][] {
  const groups: Entry[][] = [];
  let group: Entry[] = [];
  let mode: string | undefined;
  for (const entry of input.entries) {
    const boundary = input.boundaryOf(entry);
    if (travelsAlone(boundary)) {
      if (group.length) {
        groups.push(group);
        group = [];
        mode = undefined;
      }
      groups.push([entry]);
      continue;
    }
    if (
      group.length > 0 &&
      hasConflictingSessionMode({ groupMode: mode, nextMode: boundary.sessionMode })
    ) {
      groups.push(group);
      group = [];
      mode = undefined;
    }
    group.push(entry);
    mode ??= boundary.sessionMode;
  }
  if (group.length) groups.push(group);
  return groups;
}

function boundaryOfAdmitted(message: Admitted): DispatchBoundary {
  return {
    prompt: message.text,
    source: message.source,
    sessionMode: message.sessionMode,
    providerSwitch: message.providerSwitch,
  };
}

function modeGroups(messages: readonly Admitted[]): Admitted[][] {
  return dispatchGroups({ entries: messages, boundaryOf: boundaryOfAdmitted });
}

/**
 * Owns the order in which prompts reach a recipient. Delivery order equals admission order:
 * only a prefix of the queue is ever dispatched, except a command a provider runs out of band.
 *
 * Every prompt for a recipient takes its place when it is admitted, and one operation at a
 * time acts on the queue. A message stays in the queue until the provider admits the prompt
 * that carries it, so agent messages, a person's prompts, and Stop all decide over the same list.
 *
 * The store holds the same queue. A message is saved before admission resolves, marked
 * dispatching before a provider can receive it, and removed once the provider admitted it.
 * The in-memory list decides order and timing; the store decides what survives the daemon.
 */
export function createAgentMessageDelivery(dependencies: Dependencies): AgentMessageDelivery {
  const { store } = dependencies;
  const schedule =
    dependencies.schedule ??
    ((delayMs, callback) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  const inboxes = new Map<string, Inbox>();
  const unclearedIds = new Map<string, Set<string>>();
  const releasing = new Map<string, Promise<void>>();
  const starting = new Set<Promise<void>>();
  /** Active bounded-wait timers cancelled immediately when delivery closes. */
  const cancelPendingWaits = new Set<() => void>();
  /** Store writes that no caller awaits. Shutdown waits for them. */
  const writes = new Set<Promise<void>>();
  const changeListeners = new Set<(recipientId: string) => void>();
  const enqueuedListeners = new Set<Parameters<AgentMessageDelivery["onEnqueued"]>[0]>();
  const withdrawnListeners = new Set<Parameters<AgentMessageDelivery["onWithdrawn"]>[0]>();
  // Direct sends run independently of the queue, but an archive still owns cancellation
  // of preparations that have not crossed provider admission for this recipient.
  const directPreparations = new Map<string, Set<AbortController>>();
  function abortDirectPreparations(recipientId: string) {
    for (const controller of directPreparations.get(recipientId) ?? []) controller.abort();
    directPreparations.delete(recipientId);
  }
  let closed = false;
  let closing: Promise<void> | undefined;

  const isRunning = (recipientId: string): boolean =>
    Boolean(dependencies.isRunning?.(recipientId));
  const canSteer = (recipientId: string): boolean =>
    dependencies.canSteer ? dependencies.canSteer(recipientId) : true;
  const isHeld = (recipientId: string): boolean => inboxes.get(recipientId)?.phase === "held";

  function noteUnclearedIds(recipientId: string, ids: Iterable<string>): void {
    const existing = unclearedIds.get(recipientId) ?? new Set<string>();
    for (const id of ids) existing.add(id);
    if (existing.size) unclearedIds.set(recipientId, existing);
  }

  function report(error: unknown, recipientId: string, messageIds: readonly string[] = []): void {
    dependencies.onError(error, { recipientId, messageIds });
  }

  function changed(recipientId: string): void {
    for (const listener of changeListeners) listener(recipientId);
  }

  function announceEnqueued(
    recipientId: string,
    id: string,
    source: AgentPromptSource | null,
  ): void {
    for (const listener of enqueuedListeners)
      try {
        listener({ recipientId, id, source });
      } catch (error) {
        report(error, recipientId, [id]);
      }
  }

  async function announceWithdrawn(
    recipientId: string,
    id: string,
    reason: AgentMessageRemovalReason,
    source: AgentPromptSource | null,
    options?: { actorAgentId?: string; alreadyAnnounced?: boolean; recipientTitle?: string | null },
  ): Promise<void> {
    for (const listener of withdrawnListeners)
      try {
        await listener({
          recipientId,
          ...(options?.recipientTitle !== undefined
            ? { recipientTitle: options.recipientTitle }
            : {}),
          id,
          reason,
          source,
          ...(options?.actorAgentId ? { actorAgentId: options.actorAgentId } : {}),
          ...(options?.alreadyAnnounced ? { alreadyAnnounced: true } : {}),
        });
      } catch (error) {
        report(error, recipientId, [id]);
      }
  }

  /** A store write whose failure is reported. The queue in memory carries on without it. */
  function write(
    operation: Promise<unknown>,
    recipientId: string,
    messageIds: readonly string[] = [],
  ): Promise<void> {
    const written = operation.then(
      () => changed(recipientId),
      (error) => report(error, recipientId, messageIds),
    );
    writes.add(written);
    void written.then(() => writes.delete(written));
    return written;
  }

  /** Tells whether a Stop has reached the recipient since this call. */
  function watchForStop(inbox: Inbox): () => boolean {
    const seen = inbox.stops;
    return () => inbox.stops !== seen;
  }

  function requestFor(
    recipientId: string,
    batch: Ready[],
    stopped: () => boolean,
    options: {
      idleOnly: boolean;
      activeTurnBehavior?: QueuedMessageUrgency;
      allowReplace?: boolean;
    },
  ): DispatchRequest {
    const { idleOnly, activeTurnBehavior, allowReplace = false } = options;
    const messages = messagesOf(batch);
    const isValid = () => !closed && !messages.some(isWithdrawn) && !stopped();
    const resolvedBehavior =
      activeTurnBehavior ??
      (messages.some((message) => message.urgency === "interrupt") ? "interrupt" : "steer");
    return {
      isValid,
      recipientId,
      idleOnly,
      admit(phase) {
        if (!isValid()) return false;
        for (const message of messages) {
          message.state = "claimed";
          if (phase === "turn") message.startup?.claimed();
        }
        return true;
      },
      rearchiveOnLoadFailure: () => {
        // Restoring the archive clears the whole inbox, including later admissions.
        const pending = inboxes.get(recipientId)?.messages;
        const item = pending?.[0];
        if (pending?.length !== 1 || item?.directState !== "pending" || !messages.includes(item))
          return false;
        // Commit before native archive work can cross the queued reply deadline.
        item.directState = "rolling_back";
        return true;
      },
      messageIds: idsOf(messages),
      prompt: formatBatch(batch),
      uploadedImages: uploadedImagesOf(batch),
      uploadedImagesByMessageId: uploadedImagesByMessageIdOf(batch),
      attachmentsByMessageId: attachmentsByMessageIdOf(batch),
      authorsByMessageId: authorsByMessageIdOf(batch),
      caller: resolveBatchCaller(messages.map((message) => message.author)),
      // A batch that waited for the turn to end is dispatched idle-only, so it never steers.
      activeTurnBehavior: resolvedBehavior,
      replaceRunning: !idleOnly && (resolvedBehavior === "interrupt" || allowReplace),
      // Every message in a batch belongs to one compatible mode group.
      sessionMode: messages.findLast((message) => message.sessionMode)?.sessionMode,
      providerSwitch: messages[0]?.providerSwitch,
      clearPendingPermissions: messages.some((message) => message.clearPendingPermissions),
      unarchive: messages.some((message) => message.unarchive),
    };
  }

  function resolveBatchCaller(senders: readonly (QueuedMessageSender | undefined)[]): DaemonCaller {
    const resolveSenderAccount = dependencies.resolveSenderAccount;
    if (senders.length === 0) {
      return SYSTEM_PLUGIN_CALLER;
    }
    const resolveOne = (sender: QueuedMessageSender | undefined): DaemonCaller => {
      if (!sender) {
        return SYSTEM_PLUGIN_CALLER;
      }
      const account =
        (sender.service ? resolveBuiltinServiceAccount(sender.accountId) : null) ??
        resolveSenderAccount?.(sender) ??
        null;
      if (!account) {
        return SYSTEM_PLUGIN_CALLER;
      }
      return {
        account: {
          ...account,
          permissions: intersectPermissions(account.permissions, sender.permissionCeiling),
        },
        origin: sender.origin ?? EMPTY_PLUGIN_ORIGIN,
      };
    };
    let merged = resolveOne(senders[0]);
    for (let index = 1; index < senders.length; index += 1) {
      merged = intersectDaemonCallers(merged, resolveOne(senders[index]));
    }
    return merged;
  }

  function clearCap(inbox: Inbox): void {
    inbox.cancelCap?.();
    inbox.cancelCap = null;
  }

  function retire(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    clearCap(inbox);
    if (inboxes.get(recipientId) === inbox) inboxes.delete(recipientId);
  }

  /** The message reached its end: delivered, failed, or withdrawn. */
  function settle(message: Admitted, state: "claimed" | "rejected" | "withdrawn"): void {
    message.state = state;
    const inbox = inboxes.get(message.recipientId);
    const index = inbox?.messages.indexOf(message) ?? -1;
    if (!inbox || index < 0) return;
    inbox.messages.splice(index, 1);
    if (!inbox.messages.length) retire(message.recipientId, inbox);
    notifyIfFollowUpCleared(message.recipientId);
  }

  interface CompletionContext {
    activeTurnBehavior?: AgentMessageBehavior;
    interruptedRunningTurn: boolean;
  }

  function acknowledge(message: Admitted, disposition: PromptDispatchDisposition): void {
    if (message.dispatchAcknowledged || isWithdrawn(message)) return;
    message.dispatchAcknowledged = true;
    try {
      message.onDispatch?.(disposition);
    } catch (error) {
      report(error, message.recipientId, [message.id]);
    }
    message.resolve(disposition);
  }

  function fail(message: Admitted, error: unknown): void {
    if (isWithdrawn(message)) return;
    settle(message, "rejected");
    message.reject(error);
  }

  function withdrawFromInbox(message: Admitted, reason: AgentMessageRemovalReason): void {
    settle(message, "withdrawn");
    message.reject(new AgentMessageWithdrawnError(reason));
  }

  /** The provider may receive these from here on. Returns the ones that are still saved. */
  async function markDispatching(recipientId: string, batch: Ready[]): Promise<Ready[]> {
    if (!batch.length) return [];
    const requested = idsOf(messagesOf(batch));
    try {
      const marked = await store.markDispatching(recipientId, requested, new Date().toISOString());
      changed(recipientId);
      const ids = new Set(marked.map((record) => record.id));
      return batch.filter(({ message }) => ids.has(message.id));
    } catch (error) {
      // Unsaved, nothing goes to the provider. The messages stay queued.
      report(error, recipientId, requested);
      return [];
    }
  }

  /** A dispatch that did not happen leaves its messages queued, each still in its place. */
  async function handBack(recipientId: string, messages: Admitted[]): Promise<void> {
    if (!messages.length) return;
    const ids = idsOf(messages.filter((message) => !isWithdrawn(message)));
    if (!ids.length) return;
    const reverted = write(store.revertDispatching(recipientId, ids), recipientId, ids);
    for (const message of messages) if (message.state === "claimed") message.state = "queued";
    await reverted;
  }

  function dispatchedReceiptFor(
    message: Admitted,
    disposition: PromptDispatchDisposition,
    completion: CompletionContext,
  ): DispatchedAgentMessageReceipt {
    const activeTurnBehavior: AgentMessageBehavior =
      disposition === "steered"
        ? "steer"
        : (completion.activeTurnBehavior ?? message.urgency ?? message.requestedBehavior);
    return {
      status: "dispatched",
      disposition,
      messageId: message.id,
      activeTurnBehavior,
      guidance: describeAgentMessage({
        status: "dispatched",
        disposition,
        activeTurnBehavior,
        interruptedRunningTurn: completion.interruptedRunningTurn,
      }),
      dispatched: message.receipt.dispatched,
    };
  }

  function describeQueuedMessage(
    recipientId: string,
    source: AgentPromptSource | null,
    options: { reason: QueuedMessageReason; activeTurnBehavior: AgentMessageBehavior },
  ): Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance"> {
    return {
      activeTurnBehavior: options.activeTurnBehavior,
      guidance: describeAgentMessage({
        status: "queued",
        reason: options.reason,
        activeTurnBehavior: options.activeTurnBehavior,
        running: isRunning(recipientId),
        canSteer: canSteer(recipientId),
        immediateWhenIdle: !source,
      }),
    };
  }

  function resolveEffectiveBehavior(
    recipientId: string,
    requestedBehavior: AgentMessageBehavior,
  ): AgentMessageBehavior {
    if (requestedBehavior === "steer" && isRunning(recipientId) && !canSteer(recipientId)) {
      return "queue";
    }
    return requestedBehavior;
  }

  function queuedReceiptFor(
    message: Admitted,
    options: { reason: QueuedMessageReason; activeTurnBehavior: AgentMessageBehavior },
  ): Extract<AgentMessageReceipt, { status: "queued" }> {
    return {
      status: "queued",
      messageId: message.id,
      ...describeQueuedMessage(message.recipientId, message.source, options),
      dispatched: message.receipt.dispatched,
    };
  }

  function overrideQueuedReceipt(
    item: Admitted,
  ): Extract<AgentMessageReceipt, { status: "queued" }> | null {
    const inbox = inboxes.get(item.recipientId);
    if (item.held || inbox?.phase === "held") {
      return queuedReceiptFor(item, { reason: "held", activeTurnBehavior: "queue" });
    }
    if (inbox?.restoring) {
      return queuedReceiptFor(item, { reason: "restoring", activeTurnBehavior: "queue" });
    }
    if (item.steerRefused) {
      return queuedReceiptFor(item, { reason: "steer_refused", activeTurnBehavior: "queue" });
    }
    return null;
  }

  function classifyPostAttemptQueuedReceipt(
    item: Admitted,
    timedOut: boolean,
  ): Extract<AgentMessageReceipt, { status: "queued" }> {
    const override = overrideQueuedReceipt(item);
    if (override) return override;
    if (resolveEffectiveBehavior(item.recipientId, item.requestedBehavior) === "queue") {
      return queuedReceiptFor(item, { reason: "queued", activeTurnBehavior: "queue" });
    }
    if (timedOut) {
      return queuedReceiptFor(item, {
        reason: "dispatch_pending",
        activeTurnBehavior: item.urgency ?? "queue",
      });
    }
    return queuedReceiptFor(item, { reason: "blocked", activeTurnBehavior: "queue" });
  }

  /** The provider admitted these, or already had them. */
  async function complete(
    recipientId: string,
    messages: Admitted[],
    disposition: PromptDispatchDisposition,
    completion: CompletionContext,
  ): Promise<void> {
    if (!messages.length) return;
    for (const message of messages) {
      if (isWithdrawn(message)) continue;
      message.state = "claimed";
      message.completion = disposition;
      message.receipt = dispatchedReceiptFor(message, disposition, completion);
      // A sender can hold the receipt serializer until this attempt resolves.
      acknowledge(message, disposition);
    }
    await write(finalizeReceipts(recipientId, messages), recipientId, idsOf(messages));
  }

  /** Keep each failed receipt's dispatching row. Successful siblings can retire independently. */
  async function finalizeReceipts(recipientId: string, messages: Admitted[]): Promise<void> {
    const owned = messages.filter(
      (message) => message.completion && !message.finalizing && !isWithdrawn(message),
    );
    for (const message of owned) message.finalizing = true;
    try {
      await recordReceipts(recipientId, owned);
    } finally {
      for (const message of owned) delete message.finalizing;
    }
  }

  async function recordReceipts(recipientId: string, messages: Admitted[]): Promise<void> {
    const recorded: Admitted[] = [];
    for (const message of messages) {
      if (isWithdrawn(message)) continue;
      try {
        await dependencies.onDelivered?.(message);
        recorded.push(message);
      } catch (error) {
        report(error, message.recipientId, [message.id]);
      }
    }
    if (!recorded.length) return;
    try {
      const owned = recorded.filter((message) => !isWithdrawn(message));
      await store.remove(recipientId, idsOf(owned));
      for (const message of owned) {
        if (isWithdrawn(message)) continue;
        delete message.completion;
        settle(message, "claimed");
      }
    } catch (error) {
      report(error, recipientId, idsOf(recorded));
    }
  }

  /** Unknown post-admission outcomes must never return to the ordinary retry lane. */
  async function fenceUncertain(recipientId: string, messages: Admitted[]): Promise<void> {
    const retained = messages.filter((message) => !isWithdrawn(message));
    for (const message of retained) {
      message.state = "queued";
      message.uncertain = true;
      message.held = true;
      message.urgency = null;
    }
    // If this write fails, the original dispatching row remains a restart fence.
    await write(store.markUncertain(recipientId, idsOf(retained)), recipientId, idsOf(retained));
    notifyIfFollowUpCleared(recipientId);
  }

  /** These can never be delivered. They leave the queue so later messages are not stuck. */
  async function discard(recipientId: string, messages: Admitted[], error: unknown): Promise<void> {
    const ids = idsOf(messages);
    const removed = write(store.remove(recipientId, ids), recipientId, ids);
    for (const message of messages) fail(message, error);
    report(error, recipientId, ids);
    await removed;
  }

  /** The saved messages of a batch that are still queued, as the prompts they become. */
  async function prepare(recipientId: string, batch: Admitted[]): Promise<Ready[]> {
    await Promise.allSettled(batch.map((message) => message.saved));
    const ready: Ready[] = [];
    for (const message of batch.filter(isDispatchable)) {
      try {
        const resolved = await resolveAgentPrompt({
          paseoHome: dependencies.paseoHome,
          text: message.text,
          attachments: message.attachments,
        });
        ready.push({ message, resolved });
      } catch (error) {
        if (!isDispatchable(message)) continue;
        // A copied queue can outlive its uploads. Never send a partial prompt or
        // delete the only copy of a message already acknowledged as queued.
        if (message.directState === "pending") {
          message.lastDispatchError = error;
          message.directState = "rolling_back";
        } else {
          message.held = true;
          message.uncertain = true;
          message.urgency = null;
          await write(store.markUncertain(recipientId, [message.id], "queued"), recipientId, [
            message.id,
          ]);
          notifyIfFollowUpCleared(recipientId);
        }
        report(error, recipientId, [message.id]);
      }
    }
    return ready.filter(({ message }) => isDispatchable(message));
  }

  /** One operation per recipient at a time, whether the queue or a person started it. */
  function run(recipientId: string, operation: () => Promise<void>): void {
    const previous = releasing.get(recipientId) ?? Promise.resolve();
    // An operation reports its own failure. The recipient's next one runs regardless.
    const tracked = previous
      .then(async () => {
        const pending = inboxes.get(recipientId)?.messages.filter((message) => message.completion);
        if (pending?.length)
          await write(finalizeReceipts(recipientId, pending), recipientId, idsOf(pending));
        return operation();
      })
      .catch(() => undefined)
      .then(() => rest(recipientId));
    releasing.set(recipientId, tracked);
    void tracked.then(() => {
      if (releasing.get(recipientId) === tracked) {
        releasing.delete(recipientId);
        notifyIfFollowUpCleared(recipientId);
      }
      return undefined;
    });
  }

  function hasReadyFollowUp(recipientId: string): boolean {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.phase !== "waiting" || inbox.restoring) return false;
    if (dependencies.hasPendingPermission?.(recipientId)) return false;
    return inbox.messages.some(isDispatchable);
  }

  function notifyIfFollowUpCleared(recipientId: string): void {
    if (!hasReadyFollowUp(recipientId)) {
      dependencies.onFollowUpCleared?.(recipientId);
    }
  }

  /** After an operation, a waiting queue keeps polling for the turn to end. */
  function rest(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.advancing || inbox.phase !== "waiting") return;
    inbox.cancelTimer();
    if (!inbox.messages.some(isDispatchable)) return;
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId), "quiet");
  }

  async function clearUrgency(recipientId: string, messages: Admitted[]): Promise<void> {
    if (!messages.length) return;
    for (const message of messages) {
      message.urgency = null;
      message.promoted = false;
    }
    const ids = idsOf(messages);
    await write(store.clearUrgency(recipientId, ids), recipientId, ids);
  }

  function isKnownDispatchRefusal(error: unknown): boolean {
    return (
      error instanceof AgentTurnStartRejectedError ||
      error instanceof AgentTurnBusyError ||
      error instanceof AgentTurnChangedError ||
      error instanceof AgentModeUnavailableError
    );
  }

  /** Return `"retry"` to loop with remaining messages, or `"done"` once handled. */
  async function handleDispatchError(input: {
    error: unknown;
    recipientId: string;
    messages: Admitted[];
    request: DispatchRequest;
    stopped: () => boolean;
  }): Promise<"retry" | "done"> {
    const { error, recipientId, messages, request, stopped } = input;
    const refused = isKnownDispatchRefusal(error);
    if (messages.some((message) => message.state === "claimed") && !refused) {
      await fenceUncertain(recipientId, messages);
      report(error, recipientId, request.messageIds);
      return "done";
    }
    // A Stop reached the recipient before the provider admitted the prompt.
    if (stopped()) {
      await handBack(recipientId, messages);
      return "done";
    }
    if (
      !(error instanceof AgentTurnBusyError) &&
      !(error instanceof AgentTurnChangedError) &&
      !(error instanceof AgentMessageWithdrawnError)
    ) {
      for (const message of messages) message.lastDispatchError = error;
    }
    // A withdrawal invalidated this exact prompt, or a steer's turn ended first: try again.
    if (messages.some(isWithdrawn) || error instanceof AgentTurnChangedError) {
      await handBack(recipientId, messages);
      return "retry";
    }
    // Only the messages that asked for the mode can never be delivered. The rest go on.
    if (error instanceof AgentModeUnavailableError) {
      const unavailable = messages.filter((message) => message.sessionMode !== undefined);
      if (unavailable.length) {
        await discard(recipientId, unavailable, error);
        await handBack(
          recipientId,
          messages.filter((message) => message.sessionMode === undefined),
        );
        return "retry";
      }
    }
    if (error instanceof AgentTurnBusyError) {
      await handBack(recipientId, messages);
      // A non-replacing steer that found a busy/non-steering turn drops its urgency so it
      // waits for turn end rather than spinning immediately.
      if (!request.idleOnly && !request.replaceRunning && request.activeTurnBehavior === "steer") {
        for (const message of messages) message.steerRefused = true;
        await clearUrgency(recipientId, messages);
      }
      return "done";
    }
    // Shutdown cut this dispatch off. The next start tries it again.
    if (closed) {
      await handBack(recipientId, messages);
      return "done";
    }
    // A provably pre-admission failure or explicit refused start may retry after a prompt.
    await handBack(recipientId, messages);
    const inbox = inboxes.get(recipientId);
    if (inbox) hold(recipientId, inbox);
    report(error, recipientId, request.messageIds);
    return "done";
  }

  // A deadline ends only the wait. Keep the exact claim while its start can still
  // succeed. Never hold the lane or shutdown open on that unbounded promise.
  function trackLateStart(
    timeout: AgentTurnStartTimeoutError,
    recipientId: string,
    messages: Admitted[],
    completion: CompletionContext,
  ): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || messages.every(isWithdrawn)) return;
    // Starting an iterator can stall before its final synchronous admission check.
    // Its original waiter still owns the row even if a later prompt reopens the inbox.
    for (const message of messages) if (!isWithdrawn(message)) message.state = "claimed";
    hold(recipientId, inbox);
    report(timeout, recipientId, idsOf(messages));
    const settleLate = (outcome: { started: true } | { started: false; error: unknown }) => {
      if (closed || inboxes.get(recipientId) !== inbox) return;
      run(recipientId, async () => {
        if (closed || inboxes.get(recipientId) !== inbox) return;
        const owned = messages.filter(
          (message) =>
            inbox.messages.includes(message) && message.state === "claimed" && !message.completion,
        );
        if (!owned.length) return;
        if (outcome.started) {
          await complete(recipientId, owned, "turn_started", completion);
        } else if (outcome.error instanceof AgentTurnStartRejectedError) {
          // A fresh send may have reopened the inbox during the wait.
          hold(recipientId, inbox);
          await handBack(recipientId, owned);
        } else {
          await fenceUncertain(recipientId, owned);
          report(outcome.error, recipientId, idsOf(owned));
        }
      });
    };
    void timeout.started.then(
      () => settleLate({ started: true }),
      (error: unknown) => settleLate({ started: false, error }),
    );
  }

  /** Dispatch one batch. A batch that finds the recipient stopped, or busy when idle-only, stays queued. */
  async function deliver(
    recipientId: string,
    batch: Admitted[],
    stopped: () => boolean,
    options: {
      idleOnly: boolean;
      activeTurnBehavior?: QueuedMessageUrgency;
      allowReplace?: boolean;
      onDispatched?: (ids: readonly string[]) => void;
    },
  ): Promise<void> {
    for (;;) {
      const prepared = await prepare(recipientId, batch);
      if (!prepared.length || stopped() || closed) return;
      // Keep an ordinary cold send queued while loading history. A provider switch itself
      // has durable effects, so its fence must be in place before opening the target.
      const deferMark =
        dependencies.deferDispatchMark && !prepared.some(({ message }) => message.providerSwitch);
      const dispatching = deferMark ? prepared : await markDispatching(recipientId, prepared);
      if (!dispatching.length) return;
      const messages = messagesOf(dispatching);
      if (stopped() || closed) return handBack(recipientId, messages);
      if (messages.some(isWithdrawn)) {
        await handBack(recipientId, messages);
        continue;
      }
      const request = requestFor(recipientId, dispatching, stopped, options);
      if (deferMark) {
        let marked = false;
        const claim = request.admit;
        request.admit = (phase) => marked && claim(phase);
        request.beforeDispatch = async () => {
          if (marked) return;
          if (!request.isValid()) throw new AgentMessageWithdrawnError("withdrawn");
          const saved = await markDispatching(recipientId, dispatching);
          if (!request.isValid()) throw new AgentMessageWithdrawnError("withdrawn");
          if (saved.length !== dispatching.length) {
            throw new Error("Could not persist the complete agent message dispatch");
          }
          marked = true;
        };
      }
      const completion = {
        activeTurnBehavior: request.activeTurnBehavior,
        interruptedRunningTurn: isRunning(recipientId),
      };
      for (const message of messages) message.lastDispatchError = undefined;
      try {
        for (const message of messages) {
          message.beforeDispatch?.();
        }
        const disposition = await dependencies.dispatch(request);
        await complete(recipientId, messages, disposition, completion);
        options.onDispatched?.(idsOf(messages));
        return;
      } catch (error) {
        if (error instanceof AgentTurnStartTimeoutError) {
          trackLateStart(error, recipientId, messages, completion);
          return;
        }
        const outcome = await handleDispatchError({
          error,
          recipientId,
          messages,
          request,
          stopped,
        });
        if (outcome === "retry") continue;
        return;
      }
    }
  }

  /** A provider may run a command beside the turn. Each message is offered once, alone. */
  async function offerOutOfBand(
    recipientId: string,
    candidates: Admitted[],
    stopped: () => boolean,
    stillDue: () => boolean = () => true,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<void> {
    const tryRunOutOfBand = dependencies.tryRunOutOfBand;
    if (!tryRunOutOfBand) return;
    const due = (): boolean => !closed && !stopped() && stillDue();
    for (const candidate of candidates) {
      if (!due()) return;
      if (!isOfferable(candidate)) continue;
      const prepared = (await prepare(recipientId, [candidate])).filter(offerable);
      if (!due() || !prepared.length) continue;
      const [ready] = prepared as [Ready];
      const { message } = ready;
      if (!isQueued(message)) continue;
      const request = requestFor(recipientId, [ready], stopped, { idleOnly: true });
      let acceptedByProvider = false;
      let marked = false;
      try {
        const accepted = await tryRunOutOfBand(request, async () => {
          acceptedByProvider = true;
          if (isWithdrawn(message) || stopped()) return false;
          const dispatching = await markDispatching(recipientId, [ready]);
          if (!dispatching.length) return false;
          marked = true;
          if (!request.admit()) {
            await handBack(recipientId, [message]);
            return false;
          }
          message.beforeDispatch?.();
          return true;
        });
        if (accepted) {
          await complete(recipientId, [message], "out_of_band", {
            activeTurnBehavior: request.activeTurnBehavior,
            interruptedRunningTurn: isRunning(recipientId),
          });
          onDispatched?.([message.id]);
        } else if (!acceptedByProvider) {
          message.outOfBandDeclined = true;
        }
      } catch (error) {
        if (marked && message.state === "claimed") {
          await handleDispatchError({ error, recipientId, messages: [message], request, stopped });
        } else if (isWithdrawn(message) || (stopped() && isQueued(message))) {
          if (marked) await handBack(recipientId, [message]);
        } else {
          // Loading failures are declined by the manager and reach ordinary dispatch.
          await discard(recipientId, [message], error);
        }
      }
    }
  }

  function canReleaseDirectly(target: Admitted, earlier: Admitted[]): boolean {
    return Boolean(
      target.direct && !target.providerSwitch && !earlier.some((item) => item.providerSwitch),
    );
  }

  /**
   * Dispatch what the latest steer or interrupt releases: it does not jump the queue, so
   * everything admitted before it goes first. The first compatible boundary group runs now
   * (respecting provider switches, conflicting session modes and non-agent commands), and
   * later groups follow as turns end. False when nothing may go into the running turn.
   */
  function selectReleasePrefix(prefix: Admitted[]): {
    segment: Admitted[];
    effectivePrefix: Admitted[];
    bypassesHeld: boolean;
  } | null {
    const unheldPrefix = prefix.filter((message) => !message.held);
    const bypassesHeld =
      unheldPrefix.length > 0 &&
      unheldPrefix.length < prefix.length &&
      unheldPrefix.every(
        (message) => message.source === null && !message.providerSwitch && isUrgent(message),
      );
    const effectivePrefix = bypassesHeld ? unheldPrefix : prefix;
    const [first] = effectivePrefix;
    // Only releasing the switch itself replaces the running turn with it.
    if (!first || (first.providerSwitch && !isUrgent(first))) return null;
    // Do not jump over a queued provider switch ahead of urgent items.
    const segment = first.providerSwitch ? effectivePrefix : beforeSwitch(effectivePrefix);
    return { segment, effectivePrefix, bypassesHeld };
  }

  async function release(
    recipientId: string,
    ahead: Admitted[],
    stopped: () => boolean,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<boolean> {
    const last = ahead.findLastIndex(isUrgent);
    if (last < 0) return false;
    const target = ahead[last]!;
    // A direct human prompt still runs alone. Do not sweep human drafts or queued
    // messages into an interrupt just because the direct send is now durable.
    const earlier = ahead.slice(0, last).filter(isDispatchable);
    if (canReleaseDirectly(target, earlier)) {
      await deliver(recipientId, [target], stopped, {
        idleOnly: false,
        activeTurnBehavior: target.urgency ?? "interrupt",
        allowReplace: true,
        onDispatched,
      });
      if (isDispatched(target)) await settleBypassedHeld(recipientId, [target], stopped);
      return true;
    }
    const prefix = [...earlier, target];
    const selected = selectReleasePrefix(prefix);
    if (!selected) return false;
    const { segment, effectivePrefix, bypassesHeld } = selected;
    const behavior: QueuedMessageUrgency = effectivePrefix.some(
      (message) => message.urgency === "interrupt",
    )
      ? "interrupt"
      : "steer";
    const sweepsHumanQueued = effectivePrefix.some(isDirectUrgent);
    const replaceActiveTurn = behavior === "interrupt" || sweepsHumanQueued;
    const running = isRunning(recipientId);
    // While a turn is running, agent steers and interrupts leave human-queued items untouched.
    // Once idle, release in strict FIFO order so agent steers never overtake waiting human items.
    const released =
      sweepsHumanQueued || !running
        ? segment
        : segment.filter((message) => !isHumanQueued(message));
    const [head] = released;
    if (!head) return false;
    const now = head.providerSwitch ? [head] : (modeGroups(released)[0] ?? []);
    // A non-steering provider keeps agent/finish steer messages queued until turn end rather
    // than interrupting it. Human promotions ("Send now") and interrupts still replace it.
    if (running && behavior === "steer" && !replaceActiveTurn && !canSteer(recipientId)) {
      await clearUrgency(recipientId, released);
      return false;
    }
    // The rest follows when the turn these start ends. Persist the downgrade before dispatching
    // so a daemon restart while the first group runs does not revive consumed urgency.
    const nowIds = new Set(idsOf(now));
    const deferred = effectivePrefix.filter(
      (message) => isUrgent(message) && !nowIds.has(message.id),
    );
    await clearUrgency(recipientId, deferred);
    let dispatchedAny = false;
    await deliver(recipientId, now, stopped, {
      idleOnly: !replaceActiveTurn && isHumanQueued(head),
      activeTurnBehavior: behavior,
      allowReplace: replaceActiveTurn,
      onDispatched: (ids) => {
        if (ids.length > 0) dispatchedAny = true;
        onDispatched?.(ids);
      },
    });
    if (bypassesHeld && dispatchedAny) {
      await settleBypassedHeld(recipientId, now, stopped);
    }
    return true;
  }

  async function settleBypassedHeld(
    recipientId: string,
    dispatched: Admitted[],
    stopped: () => boolean,
  ): Promise<void> {
    if (dispatched.some((message) => !isOwnCommand(message))) {
      await reopenHeld(recipientId, stopped);
    } else {
      holdIfNothingReopensIt(recipientId);
    }
  }

  /**
   * Move the queue forward: a steer or an interrupt takes it now, a closed window once the turn
   * has ended.
   * `ahead` is what was admitted before this step got in line; it leaves later messages alone.
   */
  async function advance(
    recipientId: string,
    inbox: Inbox,
    ahead: Admitted[],
    stopped: () => boolean,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<void> {
    await Promise.allSettled(ahead.map((message) => message.prepared ?? message.saved));
    if (stopped() || inbox.restoring) return;
    const urgent = ahead.filter(isUrgent);
    if (urgent.length) {
      // A command the provider runs beside the turn replaces nothing, so it takes nothing along.
      await offerOutOfBand(
        recipientId,
        beforeSwitch(ahead).filter(isUrgent),
        stopped,
        () => true,
        onDispatched,
      );
      holdIfNothingReopensIt(recipientId);
      if (await release(recipientId, ahead, stopped, onDispatched)) return;
    }
    const waiting = (): boolean => inbox.phase === "waiting" && !inbox.restoring;
    if (!waiting()) return;
    const running = (): boolean => waiting() && isRunning(recipientId);
    if (running())
      await offerOutOfBand(recipientId, beforeSwitch(ahead), stopped, running, onDispatched);
    // Later mode groups stay queued for the turn ends that follow.
    if (waiting() && !isRunning(recipientId))
      await deliver(recipientId, modeGroups(ahead.filter(isDispatchable))[0] ?? [], stopped, {
        idleOnly: true,
        onDispatched,
      });
  }

  /**
   * Line up a queue step behind the recipient's current operation, for what is queued now.
   * A Stop voids the steps reserved before it: what they covered waits for the next prompt.
   */
  function lineUp(
    recipientId: string,
    inbox: Inbox,
    hooks?: {
      onStart?: () => void;
      onDispatched?: (ids: readonly string[]) => void;
      onDone?: () => void;
      direct?: Admitted;
    },
  ): void {
    const ahead = [...inbox.messages];
    const stopped = watchForStop(inbox);
    const direct = hooks?.direct;
    const rescue =
      direct &&
      new Promise<void>((resolve) => {
        let claimed = false;
        let superseded = false;
        direct.startup = {
          claimed() {
            claimed = true;
            if (superseded) resolve();
          },
          superseded() {
            superseded = true;
            if (claimed) resolve();
          },
        };
      });
    run(recipientId, async () => {
      hooks?.onStart?.();
      const operation = async () => {
        try {
          if (!stopped()) await advance(recipientId, inbox, ahead, stopped, hooks?.onDispatched);
        } finally {
          if (direct) delete direct.startup;
          hooks?.onDone?.();
        }
      };
      if (!rescue) return operation();
      // The manager serializes replacements and bounds the wait for a stalled start.
      // Yield only to a later direct send after a real turn claim, never during load,
      // a steer, a provider switch or an out-of-band command. Keep the first receipt
      // and shutdown tied to its own bounded dispatch result.
      const dispatching: Promise<void> = operation().finally(() => {
        starting.delete(dispatching);
      });
      starting.add(dispatching);
      await Promise.race([dispatching, rescue]);
    });
  }

  /** Polling lines up one step at a time; a steer or an interrupt always reserves its own place. */
  function nudge(recipientId: string, inbox: Inbox): void {
    if (inbox.advancing) return;
    inbox.advancing = true;
    lineUp(recipientId, inbox, {
      onStart: () => {
        inbox.advancing = false;
      },
    });
  }

  /** The quiet window closed, a retry came due, or the recipient settled. */
  function attempt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.phase === "held" || inbox.restoring) return;
    inbox.cancelTimer();
    clearCap(inbox);
    if (!inbox.messages.some(isDispatchable)) {
      if (!inbox.messages.some(isPendingDelivery)) inbox.phase = "held";
      notifyIfFollowUpCleared(recipientId);
      return;
    }
    inbox.phase = "waiting";
    const running = isRunning(recipientId);
    if (running) inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId), "quiet");
    const hasSteerableUrgent = inbox.messages.some(
      (message) =>
        canInterruptOrDirectSteer(message) || (isUrgent(message) && canSteer(recipientId)),
    );
    const hasOfferable = Boolean(dependencies.tryRunOutOfBand) && inbox.messages.some(isOfferable);
    if (running && !hasOfferable && !hasSteerableUrgent) return;
    nudge(recipientId, inbox);
  }

  function emptyInbox(): Inbox {
    return {
      messages: [],
      phase: "waiting",
      restoring: false,
      cancelTimer: () => {},
      cancelCap: null,
      advancing: false,
      stops: 0,
    };
  }

  function canScheduleSwitchImmediately(item: Admitted, inbox: Inbox): boolean {
    return Boolean(
      item.directState &&
      item.providerSwitch &&
      inbox.messages.length === 1 &&
      !inbox.restoring &&
      !isRunning(item.recipientId),
    );
  }

  function admit(
    item: Admitted,
    insertBeforeId?: string,
  ): { kind: "scheduled"; done: Promise<void> } | { kind: "restoring" } | { kind: "queued" } {
    const inbox = inboxes.get(item.recipientId) ?? emptyInbox();
    inboxes.set(item.recipientId, inbox);
    const boundary = inbox.messages.findIndex((entry) => entry.id === insertBeforeId);
    inbox.messages.splice(boundary < 0 ? inbox.messages.length : boundary, 0, item);
    inbox.cancelTimer();
    const batchesInQuietWindow =
      item.source?.kind === "agent-notification" && item.urgency !== "interrupt";
    if (item.urgency && !batchesInQuietWindow) {
      // A steer or an interrupt closes the window and releases at once without waiting for the
      // quiet spell; reserving its place now stops a later prompt from overtaking it.
      clearCap(inbox);
      inbox.phase = "waiting";
      if (inbox.restoring) {
        return { kind: "restoring" };
      }
      const direct = item.direct && !item.providerSwitch ? item : undefined;
      if (direct) {
        for (const earlier of inbox.messages) earlier.startup?.superseded();
      }
      return {
        kind: "scheduled",
        done: lineUpAttempt(item.recipientId, inbox, undefined, direct),
      };
    }
    if (canScheduleSwitchImmediately(item, inbox)) {
      // A legacy compound request is idle-only. Observe its real immediate outcome.
      clearCap(inbox);
      inbox.phase = "waiting";
      return { kind: "scheduled", done: lineUpAttempt(item.recipientId, inbox) };
    }
    if (!item.source) {
      // A non-agent queued message skips the coalescing quiet window: it starts a turn now if the
      // recipient is idle, or waits for the running turn to end.
      clearCap(inbox);
      inbox.phase = "waiting";
      attempt(item.recipientId);
      return { kind: "queued" };
    }
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(item.recipientId), "quiet");
    const hasWaitingHuman =
      inbox.phase === "waiting" &&
      inbox.messages.some((entry) => isQueued(entry) && entry.source === null);
    if (inbox.phase === "collecting" || (hasWaitingHuman && inbox.cancelCap)) {
      return { kind: "queued" };
    }
    // Keep `waiting` intact when a human prompt is waiting so turn end drains immediately, while
    // still capping continuous finish reports at MAX_COLLECTING_MS.
    if (!hasWaitingHuman) inbox.phase = "collecting";
    inbox.cancelCap = schedule(MAX_COLLECTING_MS, () => attempt(item.recipientId), "collecting");
    return { kind: "queued" };
  }

  function createAdmitted(
    content: QueuedContent,
    state: Pick<Admitted, "urgency" | "held" | "requestedBehavior">,
    receipt: Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance">,
  ): Admitted {
    let resolve!: Admitted["resolve"];
    let reject!: Admitted["reject"];
    const dispatched = new Promise<PromptDispatchDisposition>((accepted, failed) => {
      resolve = accepted;
      reject = failed;
    });
    void dispatched.catch(() => undefined);
    return {
      ...content,
      ...state,
      receipt: { status: "queued", messageId: content.id, ...receipt, dispatched },
      resolve,
      reject,
      state: "queued",
      uncertain: content.uncertain ?? false,
      promoted: false,
      steerRefused: false,
      outOfBandDeclined: false,
      saved: Promise.resolve(),
      immediateAttempt: null,
    };
  }

  function receiptFor(
    recipientId: string,
    activeTurnBehavior: AgentMessageBehavior,
    source: AgentPromptSource | null,
  ): Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance"> {
    return describeQueuedMessage(recipientId, source, { reason: "queued", activeTurnBehavior });
  }

  /** The store is called before this first yields. */
  async function save(item: Admitted, insertBeforeId?: string): Promise<void> {
    const { recipientId, id } = item;
    try {
      if (!item.text.trim() && !item.attachments.length) {
        throw new Error("Agent message is empty");
      }
      const result = await store.enqueue({
        insertBeforeId,
        recipientId,
        id,
        enqueuedAt: item.enqueuedAt,
        text: item.text,
        attachments: item.attachments,
        source: item.source,
        ...(item.author ? { author: item.author } : {}),
        sessionMode: item.sessionMode,
        providerSwitch: item.providerSwitch,
        unarchive: item.unarchive,
        clearPendingPermissions: item.clearPendingPermissions,
        fingerprint: item.fingerprint,
        urgency: item.urgency,
        held: item.held,
      });
      if (result.status === "conflict") throw new Error("agent_request_key_conflict");
      if (result.status === "full")
        throw new Error(`Agent ${recipientId} already has ${result.limit} queued messages`);
      if (isWithdrawn(item)) {
        // Withdrawn while an async store.enqueue was in flight; clean up so it cannot replay.
        void write(
          store.remove(recipientId, [id]).catch((error) => {
            noteUnclearedIds(recipientId, [id]);
            throw error;
          }),
          recipientId,
          [id],
        );
        return;
      }
      if (result.status === "duplicate") {
        // Restore the original row, including absent optional fields and its permission ceiling.
        const record = result.record;
        Object.assign(item, {
          text: record.text,
          source: record.source,
          author: record.author,
          attachments: record.attachments,
          sessionMode: record.sessionMode,
          providerSwitch: record.providerSwitch,
          clearPendingPermissions: record.clearPendingPermissions,
          unarchive: record.unarchive,
          held: record.held,
          urgency: record.urgency,
          uncertain: record.uncertain,
        });
        if (record.state === "dispatching") {
          // Never await the sender's serialized receipt completion from inside its own save.
          item.uncertain = true;
          item.held = true;
          item.urgency = null;
          run(recipientId, () => reconcile(recipientId, [item]));
        }
      }
      changed(recipientId);
    } catch (error) {
      fail(item, error);
      throw error;
    }
  }

  function prepareDirectPrompt(direct: DirectPrompt, isValid: () => boolean): JoinedPrompt {
    const own = prepareAuthoredMessage({
      prompt: direct.prompt,
      source: direct.source,
      id: direct.messageId,
      author: toUserMessageAuthor(toQueuedSenderFromIdentity(direct.identity)),
    });
    return {
      isValid,
      prompt: own.prompt,
      uploadedImages: direct.uploadedImages ?? [],
      authorsByMessageId: own.authorsByMessageId,
      messageId: own.messageId,
      sessionMode: direct.sessionMode,
      unarchive: direct.unarchive !== false,
    };
  }

  /**
   * The stopped recipient stays stopped. Its queue, steers and interrupts included, waits until
   * a later prompt reopens it or a queued item is promoted.
   */
  function hold(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    clearCap(inbox);
    inbox.phase = "held";
    inbox.stops++;
    for (const message of inbox.messages) {
      message.urgency = null;
      message.promoted = false;
      message.held = true;
    }
    void write(store.markHeld(recipientId), recipientId);
    notifyIfFollowUpCleared(recipientId);
  }

  /** A prompt admitted after a Stop unpauses any held queue so it drains after this turn. */
  async function reopenHeld(recipientId: string, stopped: () => boolean): Promise<void> {
    const inbox = inboxes.get(recipientId);
    if (closed || stopped() || !inbox) return;
    if (inbox.phase !== "held" && !inbox.messages.some((message) => message.held)) return;
    for (const message of inbox.messages) {
      if (!message.uncertain) message.held = false;
    }
    inbox.phase = inbox.messages.some(isDispatchable) ? "waiting" : "held";
    if (inbox.messages.length) {
      await write(store.clearHeld(recipientId), recipientId);
    } else {
      changed(recipientId);
    }
    if (!closed && !stopped() && !isRunning(recipientId)) {
      attempt(recipientId);
    }
  }

  /** Without a message admitted since the Stop, the queue is held again. */
  function holdIfNothingReopensIt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (inbox?.messages.every((message) => message.held)) hold(recipientId, inbox);
  }

  /**
   * Settle the dispatches a crash or shutdown interrupted, from what the history
   * can prove. The fork never auto-replays an uncertain submission: a message
   * counts as delivered only when saved history contains its submitted marker.
   * Every other interrupted message stays saved and is held for an explicit
   * retry/withdraw instead of being sent twice or silently dropped.
   */
  async function reconcile(recipientId: string, interrupted: Admitted[]): Promise<void> {
    const queued: Admitted[] = [];
    for (const message of interrupted.filter(isQueued)) {
      try {
        if (await dependencies.isDelivered?.(message)) {
          await complete(recipientId, [message], "turn_started", { interruptedRunningTurn: false });
          continue;
        }
      } catch (error) {
        report(error, recipientId, [message.id]);
      }
      queued.push(message);
    }
    if (!queued.length) return;
    let evidence: DeliveryEvidence = { matches: [], lastPrompt: null };
    try {
      const keys = deliveryKeys(idsOf(queued));
      evidence = (await dependencies.readDeliveryEvidence?.(recipientId, keys)) ?? evidence;
    } catch (error) {
      report(error, recipientId, idsOf(interrupted));
    }
    const submitted = findSubmitted(evidence, queued);
    await complete(
      recipientId,
      queued.filter((message) => submitted.has(message.id)),
      "turn_started",
      { interruptedRunningTurn: false },
    );
    const uncertain = queued.filter((message) => !submitted.has(message.id));
    if (!uncertain.length) return;
    // Preserve the exact records in one durable transition. `uncertain` is a
    // distinct per-item fence: the ordinary Stop-held release on the next prompt
    // does not clear it, and no enqueue or fresh prompt may dispatch it. Only an
    // explicit promote/withdraw for this item can decide it.
    const ids = idsOf(uncertain);
    for (const message of uncertain) {
      message.held = true;
      message.uncertain = true;
      message.urgency = null;
    }
    await write(store.markUncertain(recipientId, ids), recipientId, ids);
    changed(recipientId);
  }

  /**
   * The recipient's restart resume is over, so its restored queue may move. Only the first call
   * moves it. `reserve` takes the queue step the caller already has in mind; otherwise an urgent
   * message gets one. Returns the step it reserved.
   */
  function releaseRestored(
    recipientId: string,
    inbox: Inbox,
    reserve?: () => Promise<void>,
  ): Promise<void> | null {
    if (!inbox.restoring) return null;
    inbox.restoring = false;
    if (closed || inboxes.get(recipientId) !== inbox) return null;
    if (reserve) return reserve();
    if (inbox.messages.some(isUrgent)) return lineUpAttempt(recipientId, inbox);
    attempt(recipientId);
    return null;
  }

  function restore(
    recipientId: string,
    records: PersistedQueuedMessage[],
    waitForResume: ((recipientId: string) => Promise<void>) | undefined,
  ): void {
    const existing = inboxes.get(recipientId);
    const admitted = new Set(existing?.messages.map((message) => message.id));
    const saved = records.filter((record) => !admitted.has(record.id));
    if (!saved.length) return;
    const restored = saved.map(
      ({ seq: _seq, state: _state, dispatchAttemptedAt: _at, ...record }) => {
        // A v2 notice may already be in the queue at upgrade. Give that owner the
        // same identity before it can dispatch or match a pending journal replay.
        const notice = undeliveredNoticeRequest(record.id, record.source);
        if (notice && record.fingerprint === undefined)
          record.fingerprint = fingerprintRequest(notice);
        const item = createAdmitted(
          record,
          {
            urgency: record.urgency,
            held: record.held,
            requestedBehavior: record.urgency ?? "queue",
          },
          receiptFor(recipientId, record.urgency ?? "queue", record.source),
        );
        return item;
      },
    );
    const inbox = existing ?? emptyInbox();
    if (!existing && saved.every((record) => record.held)) inbox.phase = "held";
    inbox.messages.unshift(...restored);
    inbox.restoring = true;
    inboxes.set(recipientId, inbox);
    const interrupted = restored.filter((_, index) => saved[index]!.state === "dispatching");
    if (interrupted.length) run(recipientId, () => reconcile(recipientId, interrupted));
    void Promise.resolve(waitForResume?.(recipientId))
      .catch((error) => report(error, recipientId))
      .then(() => releaseRestored(recipientId, inbox));
  }

  const unsubscribe = dependencies.subscribe?.((recipientId) => {
    if (inboxes.get(recipientId)?.phase === "waiting" && !isRunning(recipientId))
      attempt(recipientId);
  });
  const unsubscribeStop = dependencies.onStop?.((recipientId) => {
    const inbox = inboxes.get(recipientId);
    if (inbox) hold(recipientId, inbox);
  });

  async function drain(): Promise<void> {
    const saves = Array.from(inboxes.values()).flatMap((inbox) =>
      inbox.messages.map((message) => message.saved),
    );
    await Promise.allSettled([...saves, ...releasing.values(), ...starting]);
    await Promise.all(writes);
  }

  /**
   * The recipient takes a new turn's request. A queue restored for after its restart resume
   * stops waiting when the request replaces that resume.
   */
  function takeOver(recipientId: string, reserve?: () => Promise<void>): Promise<void> | null {
    if (!dependencies.onPrompt?.(recipientId)) return null;
    const inbox = inboxes.get(recipientId);
    return inbox ? releaseRestored(recipientId, inbox, reserve) : null;
  }

  /** The daemon's own notices do not take the recipient over. */
  function isRequest(source: AgentPromptSource | null | undefined): boolean {
    return !source || source.kind === "agent-message";
  }

  /** Reserve the recipient's next queue step; resolves when that step is over. */
  function lineUpAttempt(
    recipientId: string,
    inbox: Inbox,
    onDispatched?: (ids: readonly string[]) => void,
    direct?: Admitted,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      lineUp(recipientId, inbox, { onDispatched, onDone: resolve, direct });
    });
  }

  const isDispatched = (message: Admitted): boolean => message.receipt.status === "dispatched";

  async function awaitImmediateAttempt(
    item: Admitted,
    attemptDone: Promise<void>,
  ): Promise<AgentMessageReceipt> {
    await item.saved;
    if (isDispatched(item)) return item.receipt;
    type WaitOutcome =
      | { kind: "dispatched" }
      | { kind: "settled_error"; error: unknown }
      | { kind: "attempt_done" }
      | { kind: "timeout" };
    const dispatchedWait: Promise<WaitOutcome> = item.receipt.dispatched.then(
      () => ({ kind: "dispatched" as const }),
      (error: unknown) => ({ kind: "settled_error" as const, error }),
    );
    const doneWait: Promise<WaitOutcome> = attemptDone.then(() => ({
      kind: "attempt_done" as const,
    }));
    let cancelTimeout: (() => void) | undefined;
    const timeoutWait = new Promise<WaitOutcome>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        cancelPendingWaits.delete(cancel);
        resolve({ kind: "timeout" });
      };
      const cancelScheduled = schedule(IMMEDIATE_DISPATCH_TIMEOUT_MS, finish, "dispatch_deadline");
      const cancel = () => {
        cancelScheduled();
        finish();
      };
      cancelPendingWaits.add(cancel);
      cancelTimeout = () => {
        settled = true;
        cancelScheduled();
        cancelPendingWaits.delete(cancel);
      };
    });
    let outcome: WaitOutcome;
    try {
      outcome = await Promise.race([dispatchedWait, doneWait, timeoutWait]);
      if (outcome.kind === "timeout" && item.directState === "rolling_back") {
        outcome = await Promise.race([dispatchedWait, doneWait]);
      }
    } finally {
      cancelTimeout?.();
    }
    if (outcome.kind === "settled_error") {
      if (
        outcome.error instanceof AgentMessageWithdrawnError &&
        outcome.error.reason === "archived"
      ) {
        await attemptDone;
        if (item.lastDispatchError !== undefined) throw item.lastDispatchError;
      }
      throw outcome.error;
    }
    if (outcome.kind === "dispatched" || isDispatched(item)) {
      return item.receipt;
    }
    const receipt = classifyPostAttemptQueuedReceipt(item, outcome.kind === "timeout");
    item.receipt = receipt;
    if (
      item.directState &&
      !item.uncertain &&
      outcome.kind !== "timeout" &&
      item.lastDispatchError !== undefined &&
      isQueued(item)
    ) {
      const result = await withdraw(item.recipientId, item.id);
      if (result.status === "withdrawn") throw item.lastDispatchError;
    }
    return receipt;
  }

  function findDuplicate(
    recipientId: string,
    id: string,
    fingerprint: string | undefined,
  ): Admitted | null {
    const queued = inboxes.get(recipientId)?.messages.find((entry) => entry.id === id);
    if (!queued) return null;
    if (queued.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    return queued;
  }

  async function receiptForQueuedDuplicate(queued: Admitted): Promise<AgentMessageReceipt> {
    await queued.saved;
    if (queued.immediateAttempt) return await queued.immediateAttempt;
    if (isDispatched(queued)) return queued.receipt;
    if (isQueued(queued)) {
      const override = overrideQueuedReceipt(queued);
      if (override) return override;
    }
    return queued.receipt;
  }

  function startImmediateAttempt(item: Admitted, attemptDone: Promise<void>): void {
    const immediateAttempt = awaitImmediateAttempt(item, attemptDone).finally(() => {
      if (item.immediateAttempt === immediateAttempt) item.immediateAttempt = null;
    });
    void immediateAttempt.catch(() => undefined);
    item.immediateAttempt = immediateAttempt;
  }

  function buildAdmittedItem(
    message: Message,
    id: string,
    attachments: AgentAttachment[],
  ): Admitted {
    const requestedBehavior = message.activeTurnBehavior ?? "queue";
    // A switch follows everything admitted for the current provider. Re-evaluate here,
    // after any asynchronous policy/preflight, in the same step that reserves its place.
    const waitsForEarlier =
      message.providerSwitch &&
      inboxes.get(message.recipientId)?.messages.some((entry) => !entry.completion);
    let activeTurnBehavior = requestedBehavior;
    if (waitsForEarlier) activeTurnBehavior = "queue";
    else if (!message.direct) {
      activeTurnBehavior = resolveEffectiveBehavior(message.recipientId, requestedBehavior);
    }
    const source = message.source ?? null;
    const urgency: QueuedMessageUrgency | null =
      activeTurnBehavior === "queue" ? null : activeTurnBehavior;
    const item = createAdmitted(
      {
        recipientId: message.recipientId,
        id,
        enqueuedAt: new Date().toISOString(),
        text: message.text,
        attachments,
        source,
        ...(message.author ? { author: message.author } : {}),
        sessionMode: message.sessionMode,
        providerSwitch: message.providerSwitch,
        unarchive: message.unarchive !== false,
        clearPendingPermissions: message.clearPendingPermissions === true,
        fingerprint: message.fingerprint,
      },
      { urgency, held: false, requestedBehavior },
      receiptFor(message.recipientId, activeTurnBehavior, source),
    );
    item.beforeDispatch = message.beforeDispatch;
    item.onDispatch = message.onDispatch;
    return item;
  }

  async function withdraw(recipientId: string, messageId: string): Promise<WithdrawStoreResult> {
    const result = await store.withdraw(recipientId, messageId);
    const message = inboxes.get(recipientId)?.messages.find((entry) => entry.id === messageId);
    if (result.status === "withdrawn") {
      if (message) withdrawFromInbox(message, "withdrawn");
      holdIfNothingReopensIt(recipientId);
      changed(recipientId);
      await announceWithdrawn(recipientId, messageId, "withdrawn", result.item.source);
    }
    // The provider admitted it and the store already let it go.
    if (result.status === "not_found" && message?.state === "claimed")
      return { status: "already_dispatching" };
    return result;
  }

  function switchInsertionPoint(message: Message): string | undefined {
    if (!message.direct || !message.providerSwitch) return;
    const current = inboxes.get(message.recipientId)?.messages ?? [];
    const ahead = beforeSwitch(current);
    if (ahead.some(isQueued)) return current[ahead.length]?.id;
  }

  async function enqueueMessage(
    message: Message,
    insertBeforeId?: string,
  ): Promise<AgentMessageReceipt> {
    if (closed) throw new Error("Agent message delivery is closed");
    const { recipientId, fingerprint } = message;
    const attachments = [...(message.attachments ?? [])];
    if (!message.text.trim() && !attachments.length) {
      throw new Error("Agent message is empty");
    }
    const id = message.messageId ?? randomUUID();
    // Restoring the archive clears the inbox. Admit later sends after that clear.
    const first = inboxes.get(recipientId)?.messages[0];
    if (first?.directState === "rolling_back" && first.immediateAttempt) {
      await first.immediateAttempt.catch(() => undefined);
      dependencies.assertAdmission?.(recipientId);
      return enqueueMessage(message, insertBeforeId);
    }
    const duplicate = findDuplicate(recipientId, id, fingerprint);
    if (duplicate) return await receiptForQueuedDuplicate(duplicate);

    insertBeforeId ??= switchInsertionPoint(message);
    const item = buildAdmittedItem(message, id, attachments);
    if (message.direct) {
      item.direct = true;
      item.directState = "pending";
    }
    try {
      return await admitAndWait(item, message.prepare, insertBeforeId);
    } finally {
      if (item.directState) {
        item.directState = undefined;
        changed(recipientId);
      }
    }
  }

  async function admitAndWait(
    item: Admitted,
    prepareMessage?: Message["prepare"],
    insertBeforeId?: string,
  ): Promise<AgentMessageReceipt> {
    const { recipientId, id } = item;
    const admitted = admit(item, insertBeforeId);
    item.saved = save(item, insertBeforeId);
    if (prepareMessage) {
      const isValid = () => !closed && isDispatchable(item);
      item.prepared = item.saved.then(async () => {
        if (!isValid()) return;
        try {
          await prepareMessage(isValid);
        } catch (error) {
          if (!isValid()) return;
          if (item.directState === "pending") {
            item.lastDispatchError = error;
            // Mark this before the deadline can acknowledge a failed preparation.
            item.directState = "rolling_back";
            const result = await store.withdraw(recipientId, id);
            if (result.status === "withdrawn") {
              fail(item, error);
              changed(recipientId);
              await announceWithdrawn(recipientId, id, "withdrawn", item.source);
              return;
            }
          }
          // An acknowledged queue entry stays owned, including on a slow failure.
          const inbox = inboxes.get(recipientId);
          if (inbox) hold(recipientId, inbox);
          report(error, recipientId, [id]);
        }
        return;
      });
      void item.prepared.catch((error) => report(error, recipientId, [id]));
    }
    item.saved.catch(() => undefined);
    if (admitted.kind === "scheduled") {
      startImmediateAttempt(item, admitted.done);
    }
    await item.saved;
    if (!isWithdrawn(item)) announceEnqueued(recipientId, id, item.source);
    const asksForTurn = isRequest(item.source) && !isOwnCommand(item);
    const released = asksForTurn ? takeOver(recipientId) : null;
    if (isDispatched(item)) {
      return item.receipt;
    }
    if (admitted.kind === "restoring" && released) {
      // It was held for the resume it has just replaced, so it goes now.
      startImmediateAttempt(item, released);
    } else if (admitted.kind === "restoring") {
      const receipt = queuedReceiptFor(item, {
        reason: "restoring",
        activeTurnBehavior: "queue",
      });
      item.receipt = receipt;
      return receipt;
    }
    return item.immediateAttempt ? await item.immediateAttempt : item.receipt;
  }

  function enqueueDirect(input: {
    direct: DirectPrompt;
    insertBeforeId?: string;
  }): Promise<AgentMessageReceipt> {
    const { direct, insertBeforeId } = input;
    const { text, attachments } = directQueueContent(direct);
    return enqueueMessage(
      {
        recipientId: direct.recipientId,
        messageId: direct.messageId,
        source: direct.source,
        author: toQueuedSenderFromIdentity(direct.identity),
        text,
        attachments,
        sessionMode: direct.sessionMode,
        providerSwitch: direct.providerSwitch,
        unarchive: direct.unarchive,
        clearPendingPermissions: direct.clearPendingPermissions,
        activeTurnBehavior: "queue",
        fingerprint: direct.fingerprint,
        onDispatch: direct.onDispatch,
      },
      insertBeforeId,
    );
  }

  return {
    /**
     * Compatibility helper for synchronous archive callers and tests. The real
     * archive path awaits `clearRecipient`, which owns the durable delete; this
     * must still remove the in-memory queue before the operation can dispatch.
     */
    withdrawForArchive(recipientId) {
      abortDirectPreparations(recipientId);
      const messages = [...(inboxes.get(recipientId)?.messages ?? [])];
      for (const message of messages) withdrawFromInbox(message, "archived");
      if (!messages.length) return 0;
      const ids = idsOf(messages);
      void write(
        store.clearRecipient(recipientId).catch((error) => {
          noteUnclearedIds(recipientId, ids);
          throw error;
        }),
        recipientId,
        ids,
      );
      for (const message of messages) {
        void announceWithdrawn(recipientId, message.id, "archived", message.source);
      }
      changed(recipientId);
      return messages.length;
    },
    async start({ waitForResume } = {}) {
      const queues = new Map<string, PersistedQueuedMessage[]>();
      for (const record of await store.listAll()) {
        const queue = queues.get(record.recipientId) ?? [];
        queue.push(record);
        queues.set(record.recipientId, queue);
      }
      for (const [recipientId, records] of queues) {
        const recipient = (await dependencies.recipientStatus?.(recipientId)) ?? {
          status: "active" as const,
        };
        const clearedIds =
          recipient.status === "deleted" || !recipient.clearedMessageIds?.length
            ? null
            : new Set(recipient.clearedMessageIds);
        const purged = records.filter(
          (record) =>
            recipient.status === "deleted" ||
            (clearedIds !== null && clearedIds.has(record.id)) ||
            (recipient.status === "archived" && !record.unarchive),
        );
        if (purged.length) {
          const purgedIds = purged.map((record) => record.id);
          await store.remove(recipientId, purgedIds);
          if (clearedIds !== null) {
            const removedClearedIds = purgedIds.filter((id) => clearedIds.has(id));
            if (removedClearedIds.length) {
              await dependencies.onClearedMessageIdsPurged?.(recipientId, removedClearedIds);
            }
          }
          const reason = recipient.status === "deleted" ? "deleted" : "archived";
          for (const record of purged)
            await announceWithdrawn(recipientId, record.id, reason, record.source, {
              alreadyAnnounced: clearedIds !== null && clearedIds.has(record.id),
            });
        }
        restore(
          recipientId,
          records.filter((record) => !purged.includes(record)),
          waitForResume,
        );
      }
    },
    enqueue(message) {
      if (closed) throw new Error("Agent message delivery is closed");
      dependencies.assertAdmission?.(message.recipientId);
      return enqueueMessage(message);
    },
    async sendDirect<Result extends PromptDispatchResult>(
      direct: DirectPrompt,
      send: (joined: JoinedPrompt) => Promise<Result>,
    ): Promise<DirectSendResult<Result>> {
      const { recipientId } = direct;
      dependencies.assertAdmission?.(recipientId);
      // A retried direct send whose earlier attempt was queued must return that queued entry
      // rather than duplicating or interrupting the turn ahead of it.
      if (direct.messageId) {
        const duplicate = findDuplicate(recipientId, direct.messageId, direct.fingerprint);
        if (duplicate) {
          return toDirectReceiptResult(await receiptForQueuedDuplicate(duplicate));
        }
      }

      const stopsBefore = inboxes.get(recipientId)?.stops ?? 0;
      const stopped = () => (inboxes.get(recipientId)?.stops ?? 0) !== stopsBefore;
      const hasHeldMessages = (): boolean =>
        Boolean(inboxes.get(recipientId)?.messages.some((message) => message.held));
      const queuedBehindCurrentProvider = (): { insertBeforeId: string | undefined } | null => {
        if (closed || !direct.providerSwitch) return null;
        const current = [...(inboxes.get(recipientId)?.messages ?? [])];
        const ahead = beforeSwitch(current);
        return ahead.some(isQueued) ? { insertBeforeId: current[ahead.length]?.id } : null;
      };

      // A direct provider switch must not move queued messages meant for the current provider
      // onto the target provider, so queue it right after them and release them first.
      const boundary = queuedBehindCurrentProvider();
      if (boundary) {
        const receipt = await enqueueDirect({ direct, insertBeforeId: boundary.insertBeforeId });
        return toDirectReceiptResult(receipt);
      }

      const controller = new AbortController();
      const preparations = directPreparations.get(recipientId) ?? new Set<AbortController>();
      preparations.add(controller);
      directPreparations.set(recipientId, preparations);
      const releasePreparation = () => {
        preparations.delete(controller);
        if (!preparations.size && directPreparations.get(recipientId) === preparations) {
          directPreparations.delete(recipientId);
        }
      };
      return new Promise<DirectSendResult<Result>>((resolve, reject) => {
        run(recipientId, async () => {
          let result: Result;
          let joined: JoinedPrompt;
          try {
            if (controller.signal.aborted)
              throw new DOMException("Agent message withdrawn", "AbortError");
            const deferredBoundary = queuedBehindCurrentProvider();
            if (deferredBoundary) {
              const receipt = await enqueueDirect({
                direct,
                insertBeforeId: deferredBoundary.insertBeforeId,
              });
              releasePreparation();
              resolve(toDirectReceiptResult(receipt));
              return;
            }
            joined = prepareDirectPrompt(direct, () => !controller.signal.aborted && !closed);
            result = await send(joined);
            if (result.disposition === "turn_started")
              void result.started.then(releasePreparation, releasePreparation);
            else releasePreparation();
          } catch (error) {
            releasePreparation();
            reject(error);
            return;
          }
          if (!direct.resumesTurn && isRequest(direct.source)) {
            // Beside this step, so later operations do not wait for the turn to start.
            void takeOverOnceAccepted({
              prompt: joined.prompt,
              result,
              takeOver: () => void takeOver(recipientId),
            });
          }
          resolve(result);
          const mayReopenHeld = !direct.resumesTurn && !isCommand(direct.prompt);
          if (mayReopenHeld && hasHeldMessages() && result.disposition === "turn_started") {
            try {
              await (dependencies.awaitStart?.(recipientId, result.started) ?? result.started);
            } catch {
              return;
            }
          }
          if (mayReopenHeld) {
            await reopenHeld(recipientId, stopped);
          }
        });
      });
    },
    runInOrder<Result>(recipientId: string, operation: () => Promise<Result>): Promise<Result> {
      return new Promise<Result>((resolve, reject) => {
        run(recipientId, async () => {
          try {
            resolve(await operation());
          } catch (error) {
            reject(error);
          }
        });
      });
    },
    async list(recipientId, options) {
      const records = await store.listByRecipient(recipientId);
      const hidden = new Set(unclearedIds.get(recipientId));
      if (options?.visibleOnly) {
        for (const message of inboxes.get(recipientId)?.messages ?? []) {
          if (message.directState) hidden.add(message.id);
        }
      }
      const items = records.filter((item) => !hidden.has(item.id));
      return { held: isHeld(recipientId), items };
    },
    dispatchOf(recipientId, messageId) {
      return inboxes.get(recipientId)?.messages.find((message) => message.id === messageId)?.receipt
        .dispatched;
    },
    withdraw,
    async promote(recipientId, messageId, urgency) {
      if (closed) throw new Error("Agent message delivery is closed");
      const before = inboxes.get(recipientId);
      const stopped = before ? watchForStop(before) : () => false;
      const result = await store.promote(recipientId, messageId, urgency);
      if (result.status !== "promoted") return { status: result.status };
      // Send now is a person asking for the turn, whoever wrote the message.
      const asksForTurn = result.promoted.some((record) => !isOwnCommand(record));
      const inbox = inboxes.get(recipientId);
      // A Stop that arrived during the write holds the queue it just released.
      if (!inbox || stopped()) {
        if (asksForTurn) void takeOver(recipientId);
        changed(recipientId);
        return { status: "promoted", dispatched: Promise.resolve([]) };
      }
      const promoted = new Set(result.promoted.map((record) => record.id));
      for (const message of inbox.messages) {
        if (!promoted.has(message.id)) continue;
        message.urgency = urgency;
        message.held = false;
        // The explicit promote was the decision about this item.
        message.uncertain = false;
        message.promoted = true;
      }
      inbox.cancelTimer();
      clearCap(inbox);
      inbox.phase = "waiting";
      const dispatchedIds: string[] = [];
      const sendPromoted = (): Promise<void> =>
        lineUpAttempt(recipientId, inbox, (ids) => {
          dispatchedIds.push(...ids);
        });
      // A takeover that releases a restored queue sends the promoted messages as that release.
      const released = asksForTurn ? takeOver(recipientId, sendPromoted) : null;
      const dispatched = (released ?? sendPromoted()).then(() => {
        if (dispatchedIds.length === 0) changed(recipientId);
        return dispatchedIds;
      });
      return { status: "promoted", dispatched };
    },
    async clearRecipient(recipientId, reason, options) {
      abortDirectPreparations(recipientId);
      // A copy: withdrawing takes the message out of the inbox.
      const inboxMessages = inboxes.get(recipientId)?.messages.slice() ?? [];
      for (const message of inboxMessages) withdrawFromInbox(message, reason);
      let removed: PersistedQueuedMessage[] = [];
      let clearFailed = false;
      try {
        removed = await store.clearRecipient(recipientId);
      } catch (error) {
        clearFailed = true;
        throw error;
      } finally {
        const sourcesById = new Map<string, AgentPromptSource | null>();
        for (const message of inboxMessages) sourcesById.set(message.id, message.source);
        for (const record of removed) {
          if (!sourcesById.has(record.id)) sourcesById.set(record.id, record.source);
        }
        if (clearFailed) {
          if (sourcesById.size) noteUnclearedIds(recipientId, sourcesById.keys());
        } else {
          unclearedIds.delete(recipientId);
        }
        if (sourcesById.size) {
          changed(recipientId);
          for (const [id, source] of sourcesById) {
            await announceWithdrawn(recipientId, id, reason, source, {
              actorAgentId: options?.actorAgentId,
              recipientTitle: options?.recipientTitle,
            });
          }
        }
      }
    },
    pendingMessageIds(recipientId) {
      const ids = new Set<string>(unclearedIds.get(recipientId));
      for (const message of inboxes.get(recipientId)?.messages ?? []) ids.add(message.id);
      return Array.from(ids);
    },
    pendingMessageSources(recipientId) {
      return (inboxes.get(recipientId)?.messages ?? []).map((message) => message.source);
    },
    unclearedMessageIds(recipientId) {
      return Array.from(unclearedIds.get(recipientId) ?? []);
    },
    withdrawPending(recipientId, matches) {
      const withdrawn = (inboxes.get(recipientId)?.messages ?? []).filter(
        (message) => isDispatchable(message) && message.source !== null && matches(message.source),
      );
      if (!withdrawn.length) return 0;
      for (const message of withdrawn) withdrawFromInbox(message, "withdrawn");
      const ids = idsOf(withdrawn);
      void write(store.remove(recipientId, ids), recipientId, ids);
      for (const message of withdrawn)
        void announceWithdrawn(recipientId, message.id, "withdrawn", message.source);
      holdIfNothingReopensIt(recipientId);
      return withdrawn.length;
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    onEnqueued(listener) {
      enqueuedListeners.add(listener);
      return () => enqueuedListeners.delete(listener);
    },
    onWithdrawn(listener) {
      withdrawnListeners.add(listener);
      return () => withdrawnListeners.delete(listener);
    },
    hasPending(recipientId, options) {
      const inbox = inboxes.get(recipientId);
      if (!inbox || inbox.phase === "held") return false;
      return inbox.messages.some((message) => {
        if (
          options?.includeNotifications === false &&
          message.source?.kind === "agent-notification"
        ) {
          return false;
        }
        if (
          options?.excludeNotificationFrom &&
          message.source?.kind === "agent-notification" &&
          options.excludeNotificationFrom.has(message.source.agentId)
        ) {
          return false;
        }
        return isPendingDelivery(message);
      });
    },
    hasReadyFollowUp,
    notifyTurnEnded(recipientId) {
      const inbox = inboxes.get(recipientId);
      if (closed || !inbox || inbox.phase !== "waiting" || inbox.restoring) return;
      if (!isRunning(recipientId)) attempt(recipientId);
    },
    async waitForDispatch(recipientId, signal) {
      signal.throwIfAborted();
      const waiting = Array.from(
        (inboxes.get(recipientId)?.messages ?? []).filter(isPendingDelivery),
        (message) =>
          message.receipt.dispatched.catch((error) => {
            if (message.state !== "withdrawn") throw error;
            return undefined;
          }),
      );
      let unsubscribeCheckpoint: (() => void) | undefined;
      let onChange: ((agentId: string) => void) | undefined;
      const checkpoint = new Promise<void>((resolve) => {
        const check = (agentId: string) => {
          if (agentId !== recipientId) return;
          if (
            dependencies.hasPendingPermission?.(recipientId) ||
            isHeld(recipientId) ||
            !inboxes.get(recipientId)?.messages.some(isPendingDelivery)
          )
            resolve();
        };
        unsubscribeCheckpoint = dependencies.subscribe?.(check);
        // A refused turn start holds the queue after the recipient's last state event.
        onChange = check;
        changeListeners.add(check);
        check(recipientId);
      });
      let aborted!: () => void;
      const cancellation = new Promise<never>((_resolve, reject) => {
        aborted = () => reject(new DOMException("Wait aborted", "AbortError"));
        signal.addEventListener("abort", aborted, { once: true });
      });
      try {
        await Promise.race([
          Promise.all([releasing.get(recipientId), ...waiting]),
          cancellation,
          checkpoint,
        ]);
      } finally {
        signal.removeEventListener("abort", aborted);
        unsubscribeCheckpoint?.();
        if (onChange) changeListeners.delete(onChange);
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      unsubscribe?.();
      unsubscribeStop?.();
      for (const cancel of cancelPendingWaits) cancel();
      for (const [recipientId, inbox] of inboxes) {
        inbox.cancelTimer();
        clearCap(inbox);
        dependencies.onFollowUpCleared?.(recipientId);
      }
      closing = drain();
      return closing;
    },
  };
}
