import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import { create } from "zustand";
import { createJSONStorage, persist, type PersistStorage } from "zustand/middleware";
import { creationOperationId, creationRequestFingerprint } from "@/composer/draft/creation-key";

export type CreationAttemptKind = "chat" | "empty-workspace" | "terminal";

type CreatedWorkspace = NonNullable<CreationSnapshot["workspace"]>;
type CreatedAgent = NonNullable<CreationSnapshot["agent"]>;

export interface CreationMilestones {
  revision: number;
  phase: CreationSnapshot["phase"] | null;
  workspaceId: string | null;
  agentId: string | null;
  workspace: CreatedWorkspace | null;
  agent: CreatedAgent | null;
  setupSkippedReason: string | null;
  /** A terminal create request crossed the transport boundary. */
  terminalCreationStarted: boolean;
  terminalId: string | null;
  /** The shell command crossed the transport boundary. Never repeat it after this. */
  terminalInputSent: boolean;
}

export interface CreationAttempt {
  /** The daemon idempotency key. Independent of the initial message's clientMessageId. */
  id: string;
  serverId: string;
  /** Stable screen/draft owner, not a generated message id. */
  ownerKey: string;
  /** The screen's draft id, so a reload can target the same draft. */
  draftId: string | null;
  draftOccurrenceKey: string | null;
  /** Draft revision and recovery binding observed when the operation began. */
  draftVersion: number | null;
  submissionCheckpointId: string | null;
  kind: CreationAttemptKind;
  /** Editor launch identity, e.g. chat or a terminal profile. */
  launchTargetKey: string;
  /**
   * Hash of what the user authored (prompt, attachments, launch target). While it is unchanged,
   * the operation and its frozen request are reused. Editing it starts a new operation.
   */
  authoredInputKey: string | null;
  requestFingerprint: string;
  /** Frozen wire request, replayed only under the same idempotency key. */
  request: Record<string, unknown>;
  worktreeSlug: string | null;
  clientMessageId: string | null;
  /** The typed shell command or profile prompt. Persisted so a reload cannot lose it. */
  terminalPrompt: string | null;
  milestones: CreationMilestones;
  state: "active" | "completed" | "failed" | "unknown";
  error: string | null;
  updatedAt: number;
  /** Result already handed to the screen; a later submission starts a new operation. */
  consumedAt: number | null;
}

export interface BeginCreationAttemptInput {
  serverId: string;
  ownerKey: string;
  draftId: string | null;
  draftOccurrenceKey: string | null;
  draftVersion?: number | null;
  submissionCheckpointId?: string | null;
  kind: CreationAttemptKind;
  launchTargetKey: string;
  authoredInputKey: string | null;
  request: Record<string, unknown>;
  worktreeSlug: string | null;
  clientMessageId?: string | null;
  terminalPrompt?: string | null;
}

export interface CreationOwnerIdentity {
  serverId: string;
  ownerKey: string;
  draftId: string;
  worktreeSlug: string;
  updatedAt: number;
}

export interface ResolveCreationOwnerIdentityInput {
  serverId: string;
  ownerKey: string;
  draftId?: string | null;
  worktreeSlug?: string | null;
  createDraftId: () => string;
  createWorktreeSlug: () => string;
}

interface CreationAttemptStoreState {
  attempts: Record<string, CreationAttempt>;
  latestByOwner: Record<string, string>;
  owners: Record<string, CreationOwnerIdentity>;
  begin: (input: BeginCreationAttemptInput) => CreationAttempt;
  resolveOwnerIdentity: (input: ResolveCreationOwnerIdentityInput) => CreationOwnerIdentity;
  recordSnapshot: (input: { attemptId: string; snapshot: CreationSnapshot }) => void;
  recordTerminalCreationStarted: (attemptId: string) => void;
  recordTerminalCreated: (input: { attemptId: string; terminalId: string }) => void;
  recordTerminalInputSent: (attemptId: string) => void;
  complete: (input: {
    attemptId: string;
    workspace: CreatedWorkspace | null;
    agent: CreatedAgent | null;
  }) => void;
  fail: (input: { attemptId: string; error: string; unknown?: boolean }) => void;
  consume: (attemptId: string) => void;
}

function snapshotAttemptState(snapshot: CreationSnapshot): CreationAttempt["state"] {
  if (snapshot.phase === "completed") return "completed";
  if (snapshot.phase === "failed") return snapshot.outcomeUnknown ? "unknown" : "failed";
  return "active";
}

function emptyMilestones(): CreationMilestones {
  return {
    revision: -1,
    phase: null,
    workspaceId: null,
    agentId: null,
    workspace: null,
    agent: null,
    setupSkippedReason: null,
    terminalCreationStarted: false,
    terminalId: null,
    terminalInputSent: false,
  };
}

export function creationAttemptOwnerScope(input: {
  serverId: string;
  ownerKey: string;
  draftOccurrenceKey: string | null;
  kind: CreationAttemptKind;
  launchTargetKey: string;
}): string {
  return JSON.stringify([
    input.serverId,
    input.ownerKey,
    input.draftOccurrenceKey,
    input.kind,
    input.launchTargetKey,
  ]);
}

export function creationOwnerIdentityScope(serverId: string, ownerKey: string): string {
  return JSON.stringify([serverId, ownerKey]);
}

/**
 * The operation a screen may reconcile after reload. Unknown and known-failed attempts are
 * deliberately excluded: an unknown outcome needs review, not an automatic second request.
 */
export function selectResumableCreationAttempt(
  state: Pick<CreationAttemptStoreState, "attempts">,
  input: { serverId: string; ownerKey: string },
): CreationAttempt | null {
  return (
    Object.values(state.attempts)
      .filter(
        (attempt) =>
          attempt.consumedAt === null &&
          attempt.serverId === input.serverId &&
          attempt.ownerKey === input.ownerKey &&
          (attempt.state === "active" || attempt.state === "completed"),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
  );
}

function sameAttemptIdentity(
  attempt: CreationAttempt,
  input: BeginCreationAttemptInput,
  fingerprint: string,
  id: string,
): boolean {
  return (
    attempt.id === id &&
    attempt.serverId === input.serverId &&
    attempt.ownerKey === input.ownerKey &&
    attempt.draftOccurrenceKey === input.draftOccurrenceKey &&
    attempt.kind === input.kind &&
    attempt.launchTargetKey === input.launchTargetKey &&
    attempt.authoredInputKey === input.authoredInputKey &&
    attempt.requestFingerprint === fingerprint
  );
}

type PersistedCreationAttempts = Pick<
  CreationAttemptStoreState,
  "attempts" | "latestByOwner" | "owners"
>;

const pendingStorageWrites = new Set<Promise<void>>();
const baseStorage = createJSONStorage<PersistedCreationAttempts>(() => AsyncStorage);
const creationAttemptStorage: PersistStorage<PersistedCreationAttempts> | undefined =
  baseStorage && {
    getItem: (name) => baseStorage.getItem(name),
    setItem: (name, value) => {
      const write = Promise.resolve(baseStorage.setItem(name, value)).then(() => undefined);
      pendingStorageWrites.add(write);
      void write.then(
        () => pendingStorageWrites.delete(write),
        () => pendingStorageWrites.delete(write),
      );
      return write;
    },
    removeItem: (name) => baseStorage.removeItem(name),
  };

/** Wait until every checkpoint written so far has reached storage. Terminal effects cross a process boundary. */
export async function flushCreationAttempts(): Promise<void> {
  while (pendingStorageWrites.size > 0) {
    await Promise.all(pendingStorageWrites);
  }
}

export const useCreationAttemptStore = create<CreationAttemptStoreState>()(
  persist(
    (set, get) => ({
      attempts: {},
      latestByOwner: {},
      owners: {},
      begin: (input) => {
        const scope = creationAttemptOwnerScope(input);
        const latestId = get().latestByOwner[scope];
        const latest = latestId ? get().attempts[latestId] : undefined;
        // A reloaded screen may no longer have the transient setup that produced the frozen
        // request. Reuse it only while both the authored input and the draft occurrence are
        // unchanged; a fresh occurrence is a new operation even if its bytes match.
        if (
          latest &&
          latest.consumedAt === null &&
          latest.authoredInputKey !== null &&
          latest.authoredInputKey === input.authoredInputKey &&
          latest.draftOccurrenceKey === input.draftOccurrenceKey
        ) {
          set((state) => ({ attempts: { ...state.attempts } }));
          return latest;
        }

        const fingerprint = creationRequestFingerprint(input.request);
        const baseId = creationOperationId(input.ownerKey, {
          draftOccurrenceKey: input.draftOccurrenceKey,
          kind: input.kind,
          launchTargetKey: input.launchTargetKey,
          request: input.request,
        });
        let id = baseId;
        for (let ordinal = 1; get().attempts[id]; ordinal += 1) {
          const existing = get().attempts[id];
          if (
            existing.consumedAt === null &&
            sameAttemptIdentity(existing, input, fingerprint, id)
          ) {
            set((state) => ({
              attempts: { ...state.attempts },
              ...(get().latestByOwner[scope] !== id
                ? { latestByOwner: { ...state.latestByOwner, [scope]: id } }
                : {}),
            }));
            return existing;
          }
          id = `${baseId}#${ordinal}`;
        }

        const attempt: CreationAttempt = {
          id,
          serverId: input.serverId,
          ownerKey: input.ownerKey,
          draftId: input.draftId,
          draftOccurrenceKey: input.draftOccurrenceKey,
          draftVersion: input.draftVersion ?? null,
          submissionCheckpointId: input.submissionCheckpointId ?? null,
          kind: input.kind,
          launchTargetKey: input.launchTargetKey,
          authoredInputKey: input.authoredInputKey,
          requestFingerprint: fingerprint,
          request: input.request,
          worktreeSlug: input.worktreeSlug,
          clientMessageId: input.clientMessageId?.trim() || null,
          terminalPrompt: input.terminalPrompt ?? null,
          milestones: emptyMilestones(),
          state: "active",
          error: null,
          updatedAt: Date.now(),
          consumedAt: null,
        };
        set((state) => ({
          attempts: { ...state.attempts, [id]: attempt },
          latestByOwner: { ...state.latestByOwner, [scope]: id },
        }));
        return attempt;
      },
      resolveOwnerIdentity: (input) => {
        const scope = creationOwnerIdentityScope(input.serverId, input.ownerKey);
        const existing = get().owners[scope];
        if (existing) return existing;
        const owner: CreationOwnerIdentity = {
          serverId: input.serverId,
          ownerKey: input.ownerKey,
          draftId: input.draftId?.trim() || input.createDraftId(),
          worktreeSlug: input.worktreeSlug?.trim() || input.createWorktreeSlug(),
          updatedAt: Date.now(),
        };
        set((state) => ({ owners: { ...state.owners, [scope]: owner } }));
        return owner;
      },
      recordSnapshot: ({ attemptId, snapshot }) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (!current || current.consumedAt !== null) return state;
          if (snapshot.revision < current.milestones.revision) return state;
          const milestones: CreationMilestones = {
            ...current.milestones,
            revision: snapshot.revision,
            phase: snapshot.phase,
            workspaceId: snapshot.workspaceId ?? current.milestones.workspaceId,
            agentId: snapshot.agentId ?? current.milestones.agentId,
            workspace:
              (snapshot.workspace as CreatedWorkspace | undefined) ?? current.milestones.workspace,
            agent: (snapshot.agent as CreatedAgent | undefined) ?? current.milestones.agent,
            setupSkippedReason:
              snapshot.setupSkippedReason ?? current.milestones.setupSkippedReason,
          };
          const nextState = snapshotAttemptState(snapshot);
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: {
                ...current,
                milestones,
                state: nextState,
                error: snapshot.error ?? null,
                updatedAt: Date.now(),
              },
            },
          };
        }),
      recordTerminalCreationStarted: (attemptId) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (
            !current ||
            current.consumedAt !== null ||
            current.milestones.terminalCreationStarted
          ) {
            return state;
          }
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: {
                ...current,
                milestones: { ...current.milestones, terminalCreationStarted: true },
                updatedAt: Date.now(),
              },
            },
          };
        }),
      recordTerminalCreated: ({ attemptId, terminalId }) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (!current || current.consumedAt !== null) return state;
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: {
                ...current,
                milestones: {
                  ...current.milestones,
                  terminalCreationStarted: true,
                  terminalId,
                },
                updatedAt: Date.now(),
              },
            },
          };
        }),
      recordTerminalInputSent: (attemptId) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (!current || current.consumedAt !== null) return state;
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: {
                ...current,
                milestones: { ...current.milestones, terminalInputSent: true },
                updatedAt: Date.now(),
              },
            },
          };
        }),
      complete: ({ attemptId, workspace, agent }) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (!current || current.consumedAt !== null) return state;
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: {
                ...current,
                milestones: {
                  ...current.milestones,
                  phase: "completed",
                  workspaceId: workspace?.id ?? current.milestones.workspaceId,
                  agentId: agent?.id ?? current.milestones.agentId,
                  workspace: workspace ?? current.milestones.workspace,
                  agent: agent ?? current.milestones.agent,
                },
                state: "completed",
                error: null,
                updatedAt: Date.now(),
              },
            },
          };
        }),
      fail: ({ attemptId, error, unknown = false }) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (!current || current.consumedAt !== null) return state;
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: {
                ...current,
                state: unknown ? "unknown" : "failed",
                error,
                updatedAt: Date.now(),
              },
            },
          };
        }),
      consume: (attemptId) =>
        set((state) => {
          const current = state.attempts[attemptId];
          if (!current || current.consumedAt !== null) return state;
          const {
            [creationOwnerIdentityScope(current.serverId, current.ownerKey)]: _owner,
            ...owners
          } = state.owners;
          return {
            attempts: {
              ...state.attempts,
              [attemptId]: { ...current, consumedAt: Date.now(), updatedAt: Date.now() },
            },
            owners,
          };
        }),
    }),
    {
      name: "@paseo:creation-attempts",
      version: 1,
      storage: creationAttemptStorage,
      partialize: ({ attempts, latestByOwner, owners }) => ({
        attempts,
        latestByOwner,
        owners,
      }),
    },
  ),
);

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key !== "@paseo:creation-attempts") return;
    // A newer tab wrote an authoritative attempt. Rehydrate so this tab's selector sees it;
    // Zustand snapshots are per-tab and are not exclusion by themselves.
    void Promise.resolve(useCreationAttemptStore.persist.rehydrate()).catch((error: unknown) => {
      console.warn("[CreationAttempts] Failed to refresh another tab's creation", error);
    });
  });
}

/** AsyncStorage hydration may still be in flight when a screen submits immediately. */
export async function ensureCreationAttemptsHydrated(): Promise<void> {
  if (!useCreationAttemptStore.persist.hasHydrated()) {
    await useCreationAttemptStore.persist.rehydrate();
  }
}

/**
 * Another tab may have written the authoritative owner/attempt after this tab hydrated. Flush
 * local checkpoints, then read storage again before claiming a creation. Independent Zustand
 * snapshots are not exclusion; the shared durable record and daemon key are.
 */
export async function refreshCreationAttempts(): Promise<void> {
  await flushCreationAttempts();
  await useCreationAttemptStore.persist.rehydrate();
}
