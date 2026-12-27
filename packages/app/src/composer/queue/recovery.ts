import {
  createSubmissionRecoveryOwnerKey,
  createSubmissionRecoveryRecord,
  getSubmissionRecoveryStore,
  hasEquivalentSubmissionPayload,
  type SubmissionRecoveryOwnerScope,
  type SubmissionRecoveryRecord,
} from "@/stores/workspace-draft-submission-recovery";
import { generateMessageId } from "@/types/stream";
import type { RestoredQueuedMessage } from "./actions";

/** A new wire identity: the withdrawn queue item's old identity was already host-owned. */
export async function retainQueuedMessageEdit(
  owner: SubmissionRecoveryOwnerScope,
  message: RestoredQueuedMessage,
): Promise<SubmissionRecoveryRecord> {
  const id = generateMessageId();
  const record = createSubmissionRecoveryRecord({
    id,
    clientMessageId: id,
    submission: {
      kind: "agent_message",
      ...owner,
      draftId: null,
      text: message.text,
      attachments: message.attachments,
    },
    originalDraft: {
      ownerKey: createSubmissionRecoveryOwnerKey({
        kind: "agent_message",
        ...owner,
        draftId: null,
      }),
      text: message.text,
      attachments: message.attachments,
      selection: { start: message.text.length, end: message.text.length },
    },
    providerSwitch: message.providerSwitch,
  });
  // Until the host confirms withdrawal, the old queue item may still dispatch.
  // Do not expose this snapshot as a known-unsent reservation in another window.
  return await getSubmissionRecoveryStore().putIfAbsent({
    ...record,
    state: "needs_review",
    errorMessage:
      "Queue withdrawal has not been confirmed. Inspect the host queue before retrying.",
  });
}

export async function cancelQueuedMessageEdit(record: SubmissionRecoveryRecord): Promise<void> {
  await getSubmissionRecoveryStore().retireBeforeWrite({
    id: record.id,
    expectedRevision: record.revision,
    expectedClientMessageId: record.clientMessageId,
    lease: null,
    now: Date.now(),
  });
}

export async function confirmQueuedMessageEdit(
  pending: SubmissionRecoveryRecord,
  message: RestoredQueuedMessage,
): Promise<SubmissionRecoveryRecord> {
  const acknowledged: SubmissionRecoveryRecord = {
    ...pending,
    submission: {
      ...pending.submission,
      text: message.text,
      attachments: message.attachments,
      providerSwitch: message.providerSwitch ?? undefined,
    },
    originalDraft: {
      ...pending.originalDraft,
      text: message.text,
      attachments: message.attachments,
    },
  };
  let record = pending;
  if (!hasEquivalentSubmissionPayload(pending, acknowledged)) {
    // Prefer the authoritative reply if the host's snapshot changed. Persist
    // it before retiring the earlier copy or touching any current draft.
    const owner = pending.submission;
    if (!owner.agentId) throw new Error("Queue Edit has no agent owner.");
    record = await retainQueuedMessageEdit({ ...owner, agentId: owner.agentId }, message);
    await cancelQueuedMessageEdit(pending);
  }
  const result = await getSubmissionRecoveryStore().retainUnsent({
    id: record.id,
    expectedRevision: record.revision,
    expectedClientMessageId: record.clientMessageId,
    lease: null,
    errorMessage: "This message was withdrawn from the host queue. Restore it when ready.",
    now: Date.now(),
  });
  if (result.status !== "retained") {
    throw new Error("The retained queue Edit changed. Inspect its saved checkpoint.");
  }
  return result.record;
}
