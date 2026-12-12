/** Client-side identity for one New workspace chat submission. */
export function workspaceSubmissionCoalescingKey(input: {
  serverId: string;
  draftId: string;
  draftOccurrenceKey?: string | null;
}): string {
  return JSON.stringify([input.serverId, input.draftId, input.draftOccurrenceKey ?? null]);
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
