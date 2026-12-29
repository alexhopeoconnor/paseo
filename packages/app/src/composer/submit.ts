import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { i18n } from "@/i18n/i18next";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";

export type AgentInputSubmitResult = "noop" | "queued" | "submitted" | "failed";

function collectManagedAttachmentIds(attachments: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const attachment of attachments) {
    if (typeof attachment !== "object" || attachment === null || !("kind" in attachment)) {
      continue;
    }
    if (
      attachment.kind === "image" &&
      "metadata" in attachment &&
      typeof attachment.metadata === "object" &&
      attachment.metadata !== null &&
      "id" in attachment.metadata &&
      typeof attachment.metadata.id === "string"
    ) {
      ids.push(attachment.metadata.id);
      continue;
    }
    if (
      attachment.kind === "browser_element" &&
      "attachment" in attachment &&
      typeof attachment.attachment === "object" &&
      attachment.attachment !== null &&
      "screenshot" in attachment.attachment &&
      typeof attachment.attachment.screenshot === "object" &&
      attachment.attachment.screenshot !== null &&
      "id" in attachment.attachment.screenshot &&
      typeof attachment.attachment.screenshot.id === "string"
    ) {
      ids.push(attachment.attachment.screenshot.id);
    }
  }
  return ids;
}

export interface AgentInputSubmitActionInput<TAttachment> {
  message: string;
  attachments: TAttachment[];
  hasExternalContent?: boolean;
  allowEmptySubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  forceSend?: boolean;
  isAgentRunning: boolean;
  canSubmit: boolean;
  /** Resolves once the host has the message in its queue. */
  queueMessage: (input: { message: string; attachments: TAttachment[] }) => Promise<void>;
  submitMessage: (input: { message: string; attachments: TAttachment[] }) => Promise<void>;
  clearDraft: (lifecycle: "sent" | "abandoned") => Promise<void> | void;
  setUserInput: (text: string, selection?: { start: number; end: number }) => void;
  setAttachments: (attachments: TAttachment[]) => void;
  getDraftRevision: () => number;
  /** Snapshot captured before asynchronous preparation; don't overwrite newer typing on failure. */
  canRestoreSnapshot?: () => boolean;
  /**
   * A queue/enqueue failure whose delivery outcome is unknown must keep the
   * cleared composer and its durable recovery record instead of replaying the
   * text. Known pre-acceptance failures may restore the snapshot.
   */
  shouldRestoreOnError?: (error: unknown) => boolean;
  restoreMessage?: string;
  restoreSelection?: { start: number; end: number };
  setSendError: (message: string | null) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  onSubmitError?: (error: unknown) => void;
  failedToSendMessage?: string;
}

function hasSubmittableContent<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  trimmedMessage: string,
): boolean {
  return (
    Boolean(trimmedMessage) ||
    input.attachments.length > 0 ||
    Boolean(input.hasExternalContent) ||
    Boolean(input.allowEmptySubmit)
  );
}

function shouldRestoreRejectedSnapshot<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  error: unknown,
  shouldClearOnSubmit: boolean,
  submittedRevision: number | null,
): boolean {
  if (!shouldClearOnSubmit) return false;
  if (!(input.shouldRestoreOnError?.(error) ?? true)) return false;
  if (!(input.canRestoreSnapshot?.() ?? true)) return false;
  return input.getDraftRevision() === submittedRevision;
}

function restoreRejectedSnapshot<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  trimmedMessage: string,
  attachments: TAttachment[],
): void {
  input.setUserInput(input.restoreMessage ?? trimmedMessage, input.restoreSelection);
  input.setAttachments(attachments);
}

async function clearAcceptedDraft<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
  shouldClearOnSubmit: boolean,
  submittedRevision: number | null,
): Promise<void> {
  if (shouldClearOnSubmit && input.getDraftRevision() !== submittedRevision) return;
  try {
    await input.clearDraft("sent");
  } catch (error) {
    console.warn("[Composer] Accepted submission could not clear its local draft", error);
  }
}

export async function submitAgentInput<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
): Promise<AgentInputSubmitResult> {
  const trimmedMessage = input.message.trim();
  const attachments = input.attachments;
  const shouldClearOnSubmit = input.submitBehavior !== "preserve-and-lock";

  if (!hasSubmittableContent(input, trimmedMessage) || !input.canSubmit) {
    return "noop";
  }

  const shouldQueue = input.isAgentRunning && !input.forceSend;
  const releaseAttachments = collectManagedAttachmentIds(attachments).map(
    retainAttachmentForGarbageCollection,
  );
  try {
    // Clear immediately so the submitted timeline row and composer state stay in sync.
    if (shouldClearOnSubmit) {
      input.setUserInput("");
      input.setAttachments([]);
    }
    const submittedRevision = shouldClearOnSubmit ? input.getDraftRevision() : null;
    input.setSendError(null);
    input.setIsProcessing(true);

    try {
      const deliver = shouldQueue ? input.queueMessage : input.submitMessage;
      await deliver({ message: trimmedMessage, attachments });
    } catch (error) {
      input.onSubmitError?.(error);
      if (shouldRestoreRejectedSnapshot(input, error, shouldClearOnSubmit, submittedRevision)) {
        restoreRejectedSnapshot(input, trimmedMessage, attachments);
      }
      if (!(error instanceof SubmitErrorShownByCaller)) {
        input.setSendError(describeSendError(error, input.failedToSendMessage));
      }
      input.setIsProcessing(false);
      return "failed";
    }

    // Delivery has been accepted (including durable host-queue acceptance).
    // A later local draft-clear/storage failure must not restore the source or
    // report a failed send: either could replay an accepted message.
    await clearAcceptedDraft(input, shouldClearOnSubmit, submittedRevision);
    input.setIsProcessing(false);
    return shouldQueue ? "queued" : "submitted";
  } finally {
    for (const release of releaseAttachments) release();
  }
}

/**
 * A rejection whose message the caller already shows through the composer's `error` prop. The
 * composer restores the draft and keeps no copy of the message.
 */
export class SubmitErrorShownByCaller extends Error {}

function describeSendError(error: unknown, fallback?: string): string {
  if (isDaemonConnectionLostError(error)) {
    return i18n.t("composer.errors.sendConnectionLost");
  }
  return error instanceof Error
    ? error.message
    : (fallback ?? i18n.t("composer.errors.failedToSend"));
}
