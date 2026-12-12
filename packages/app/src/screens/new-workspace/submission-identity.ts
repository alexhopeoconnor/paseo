/** Stable client-side slot for one New workspace draft occurrence. */
export function workspaceSubmissionCoalescingKey(input: {
  serverId: string;
  draftKey: string;
  draftOccurrenceKey?: string | null;
}): string {
  return JSON.stringify([input.serverId, input.draftKey, input.draftOccurrenceKey ?? null]);
}

export interface PendingSubmissionTokenRef {
  current: number;
}

export function nextPendingSubmissionToken(ref: PendingSubmissionTokenRef): number {
  ref.current += 1;
  return ref.current;
}

export function isCurrentPendingSubmissionToken(
  ref: PendingSubmissionTokenRef,
  token: number,
): boolean {
  return ref.current === token;
}

export interface SubmissionFailureResolution {
  /** Whether this failure may replace the screen's current feedback. */
  visible: boolean;
  /** Whether this call removed the pending action it allocated. */
  clearedPending: boolean;
}

/**
 * Resolve a submission failure against the exact pending action and the current
 * draft. An allocated token is always released, even when its draft ownership
 * became stale, but only a current action that still owns the draft may publish
 * feedback. Before a token is allocated, an owning action may publish only if
 * no newer action has started; a non-owning resume stays background.
 */
export function resolveSubmissionFailure(input: {
  pendingToken: number | null;
  capturedToken: number;
  pendingTokenRef: PendingSubmissionTokenRef;
  publishWithoutToken: boolean;
  ownsCurrentDraft: boolean;
  clearPendingAction: (token: number) => boolean;
}): SubmissionFailureResolution {
  if (input.pendingToken !== null) {
    const clearedPending = input.clearPendingAction(input.pendingToken);
    return {
      visible: clearedPending && input.ownsCurrentDraft,
      clearedPending,
    };
  }
  return {
    visible:
      input.publishWithoutToken &&
      isCurrentPendingSubmissionToken(input.pendingTokenRef, input.capturedToken) &&
      input.ownsCurrentDraft,
    clearedPending: false,
  };
}
