/** A live admission guard refused before any message/provider-switch RPC. */
export class ComposerSubmissionBlockedError extends Error {
  constructor() {
    super("This message was not sent while rewind is in progress. Its checkpoint is retained.");
    this.name = "ComposerSubmissionBlockedError";
  }
}

interface TargetAdmission {
  owners: Map<object, { blocked: boolean }>;
  attempts: number;
  blocked: boolean;
}

const targetAdmissions = new Map<string, TargetAdmission>();

function targetAdmission(target: string): TargetAdmission {
  let state = targetAdmissions.get(target);
  if (!state) {
    state = { owners: new Map(), attempts: 0, blocked: false };
    targetAdmissions.set(target, state);
  }
  return state;
}

function observeMountedOwners(target: string, state: TargetAdmission): void {
  if (state.owners.size > 0) {
    state.blocked = false;
    for (const entry of state.owners.values()) state.blocked ||= entry.blocked;
  }
  // Leaving is not an affirmative unblocked observation. Captured attempts
  // retain the last observed state until completion or a new owner reports it.
  if (state.owners.size === 0 && state.attempts === 0) targetAdmissions.delete(target);
}

export function createComposerSubmissionAdmissionKey(input: {
  serverId: string;
  agentId: string;
  composerOwnerIdentity: string;
  parentManaged: boolean;
}): string {
  return JSON.stringify(
    input.parentManaged
      ? ["composer", input.composerOwnerIdentity]
      : ["agent", input.serverId, input.agentId],
  );
}

/** Only committed mounted owners contribute a live block for their exact target. */
export function registerComposerSubmissionAdmission(
  target: string,
  owner: object,
  blocked: boolean,
): () => void {
  const state = targetAdmission(target);
  const entry = { blocked };
  state.owners.set(owner, entry);
  observeMountedOwners(target, state);
  return () => {
    if (state.owners.get(owner) !== entry) return;
    state.owners.delete(owner);
    observeMountedOwners(target, state);
  };
}

export function assertComposerSubmissionAdmission(target: string): void {
  if (targetAdmissions.get(target)?.blocked) throw new ComposerSubmissionBlockedError();
}

/** An attempt observes its origin even after that origin's last owner leaves. */
export function captureComposerSubmissionAdmission(target: string): {
  assert: () => void;
  release: () => void;
} {
  const state = targetAdmission(target);
  state.attempts += 1;
  let released = false;
  return {
    assert: () => {
      if (state.blocked) throw new ComposerSubmissionBlockedError();
    },
    release: () => {
      if (released) return;
      released = true;
      state.attempts -= 1;
      observeMountedOwners(target, state);
    },
  };
}
