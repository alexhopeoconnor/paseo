// Each submission allocates its own lock object, including a retry of the same occurrence.
export interface ComposerSubmissionOwnerLock {
  draftOccurrenceKey: string | null;
}

export type ComposerSubmissionOwnerLocks = Map<string, ComposerSubmissionOwnerLock>;

/**
 * Releases only the lock created by this exact lifecycle. A newer submission
 * with the same owner identity keeps its own lock.
 */
export function releaseComposerSubmissionOwnerLock(
  locks: ComposerSubmissionOwnerLocks,
  ownerIdentity: string,
  lock: ComposerSubmissionOwnerLock,
): boolean {
  return locks.get(ownerIdentity) === lock && locks.delete(ownerIdentity);
}

/**
 * Releases the locks that belong to the occurrence a fresh draft replaced.
 * The in-flight admission lock is released only for workspace creation; an
 * active-chat send must keep it until its own lifecycle settles.
 */
export function releaseSupersededComposerSubmissionLocks(input: {
  inFlight: ComposerSubmissionOwnerLocks;
  preparing: ComposerSubmissionOwnerLocks;
  ownerIdentity: string;
  supersededOccurrenceKey: string | null;
  releaseInFlight: boolean;
}): { releasedInFlight: boolean; releasedPreparing: boolean } {
  const belongsToSupersededOccurrence = (lock: ComposerSubmissionOwnerLock) =>
    lock.draftOccurrenceKey === input.supersededOccurrenceKey;

  const inFlight = input.inFlight.get(input.ownerIdentity);
  const releasedInFlight =
    input.releaseInFlight && inFlight !== undefined && belongsToSupersededOccurrence(inFlight);
  if (releasedInFlight) input.inFlight.delete(input.ownerIdentity);

  const preparing = input.preparing.get(input.ownerIdentity);
  const releasedPreparing = preparing !== undefined && belongsToSupersededOccurrence(preparing);
  if (releasedPreparing) input.preparing.delete(input.ownerIdentity);

  return { releasedInFlight, releasedPreparing };
}
