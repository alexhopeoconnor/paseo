import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { UserComposerAttachment } from "@/attachments/types";
import type { TextReplacement } from "@/composer/types";
import type { DraftAgentControlsProps } from "@/composer/agent-controls";
import type { DraftCommandTarget } from "@/agent-commands";
import {
  useAgentFormState,
  type CreateAgentInitialValues,
  type UseAgentFormStateResult,
} from "@/hooks/use-agent-form-state";
import { useDraftProviderOptions } from "@/hooks/use-draft-provider-options";
import { useKeyedState } from "@/hooks/use-keyed-state";
import {
  buildDraftAgentControls,
  resolveDraftKey,
  type DraftKeyInput,
} from "@/composer/draft/input-draft-core";
import {
  buildDraftCommandTarget,
  resolveEffectiveComposerModeId,
  resolveEffectiveComposerModelId,
  resolveEffectiveComposerThinkingOptionId,
  type ProviderSelectionState,
} from "@/provider-selection/provider-selection";
import { findThinkingOptionReplacement } from "@/provider-selection/resolve-agent-form";
import {
  flushDraftPersistStorage,
  useDraftStore,
  type DraftInput,
  type DraftSubmissionRestoreSnapshot,
  type DraftSubmissionSnapshot,
  type ReleaseAcceptedDraftResult,
  type StartFreshDraftResult,
} from "@/stores/draft-store";
import { useShallow } from "zustand/shallow";
import type { ComposerTextSource } from "@/composer/text-source";
import { isWeb } from "@/constants/platform";

const NO_METADATA: Record<string, JsonValue> = {};

type AttachmentUpdater =
  | UserComposerAttachment[]
  | ((prev: UserComposerAttachment[]) => UserComposerAttachment[]);

function haveSameAttachmentIdentity(
  left: readonly UserComposerAttachment[],
  right: readonly UserComposerAttachment[],
): boolean {
  return (
    left.length === right.length && left.every((attachment, index) => attachment === right[index])
  );
}

interface AgentInputDraftComposerOptions {
  initialServerId: string | null;
  initialValues?: CreateAgentInitialValues;
  initialProviderOptions?: Record<string, unknown>;
  /** Which composer a plugin's `useComposer()` reports. */
  context?: "draft" | "new-workspace";
  isVisible?: boolean;
  lockedWorkingDir?: string;
}

interface UseAgentInputDraftInput {
  draftKey: DraftKeyInput;
  composer?: AgentInputDraftComposerOptions;
}

type DraftComposerState = UseAgentFormStateResult & {
  workingDir: string;
  effectiveModeId: string;
  effectiveModelId: string;
  effectiveThinkingOptionId: string;
  providerOptions: Record<string, unknown> | undefined;
  /** What plugins set on the agent this draft creates. */
  metadata: Record<string, JsonValue>;
  agentControls: DraftAgentControlsProps;
  commandDraft: DraftCommandTarget;
};

export interface AgentInputDraft {
  textSource: ComposerTextSource;
  editText: (text: string) => void;
  replaceText: (text: string) => void;
  restoreIfEmpty: (draft: DraftInput) => boolean;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  setAttachments: (updater: AttachmentUpdater) => void;
  getRevision: () => number;
  clear: (lifecycle: "sent" | "abandoned") => void;
  /**
   * Replaces exactly the observed occurrence with a fresh empty draft. The old
   * recovery attempt and its attachment references stay in durable history.
   */
  startFreshDraft: (expected: DraftSubmissionRestoreSnapshot) => Promise<StartFreshDraftResult>;
  submissionBinding: DraftSubmissionBinding;
  submissionSnapshot: DraftSubmissionSnapshot | null;
  isHydrated: boolean;
  attachmentFocusRequestId: number;
  composerState: DraftComposerState | null;
}

export type { StartFreshDraftResult } from "@/stores/draft-store";

export interface DraftSubmissionBinding {
  flushAfterPaint: () => void;
  capture: () => DraftSubmissionSnapshot | null;
  ensureEmptyForSubmission: () => DraftSubmissionSnapshot | null;
  captureRestore: () => DraftSubmissionRestoreSnapshot;
  isCurrent: (snapshot: DraftSubmissionSnapshot) => boolean;
  bind: (input: {
    snapshot: DraftSubmissionSnapshot;
    submissionCheckpointId: string;
  }) => DraftSubmissionSnapshot | null;
  replaceForSubmission: (input: {
    snapshot: DraftSubmissionSnapshot;
    draft: { text: string; attachments: UserComposerAttachment[] };
  }) => DraftSubmissionSnapshot | null;
  restore: (input: {
    snapshot: DraftSubmissionRestoreSnapshot;
    submissionCheckpointId: string;
    draftOccurrenceKey?: string;
    draft: { text: string; attachments: UserComposerAttachment[] };
  }) => DraftSubmissionSnapshot | null;
  detach: (snapshot: DraftSubmissionSnapshot) => boolean;
  releaseAccepted: (snapshot: DraftSubmissionSnapshot) => Promise<ReleaseAcceptedDraftResult>;
}

type BaseAgentInputDraft = Omit<AgentInputDraft, "composerState">;

function useDraftInputCore(draftKey: string): BaseAgentInputDraft {
  const attachments = useDraftStore(
    useShallow((state) =>
      state.drafts[draftKey]?.lifecycle === "active"
        ? (state.drafts[draftKey].input.attachments ?? [])
        : [],
    ),
  );
  // Text is published through textSource without rerendering this parent.
  // Notices only need an active checkpoint identity; capture() reads the
  // current version and input imperatively at Send time.
  const draftSubmissionState = useDraftStore(
    useShallow((state) => {
      const record = state.drafts[draftKey];
      return {
        isActive: record?.lifecycle === "active",
        submissionCheckpointId: record?.submissionCheckpointId ?? null,
      };
    }),
  );
  const submissionSnapshot = useMemo<DraftSubmissionSnapshot | null>(() => {
    if (!draftSubmissionState.isActive || !draftSubmissionState.submissionCheckpointId) {
      return null;
    }
    const snapshot = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
    return snapshot?.submissionCheckpointId === draftSubmissionState.submissionCheckpointId
      ? snapshot
      : null;
  }, [draftKey, draftSubmissionState.isActive, draftSubmissionState.submissionCheckpointId]);
  const textSource = useMemo<ComposerTextSource>(
    () => ({
      getSnapshot: () => {
        const record = useDraftStore.getState().drafts[draftKey];
        return record?.lifecycle === "active" ? record.input.text : "";
      },
      subscribe: (listener) =>
        useDraftStore.subscribe((state, previous) => {
          if (
            state.drafts[draftKey]?.input.text !== previous.drafts[draftKey]?.input.text ||
            state.drafts[draftKey]?.lifecycle !== previous.drafts[draftKey]?.lifecycle
          )
            listener();
        }),
    }),
    [draftKey],
  );
  const attachmentFocusRequestId = useDraftStore(
    (state) => state.attachmentFocusRequestByDraftKey[draftKey] ?? 0,
  );
  const [hydratedDraftKey, setHydratedDraftKey] = useState<string | null>(null);
  const isHydrated = hydratedDraftKey === draftKey;
  const textReplacementRevisionRef = useRef(0);
  // The input shows another draft from the first render with its key: a composer that stays
  // mounted never draws the text of the draft it left.
  const initialTextReplacement = useMemo<TextReplacement>(
    () => ({
      kind: "initial",
      key: `${draftKey}:0`,
      documentKey: draftKey,
      text: textSource.getSnapshot(),
    }),
    [draftKey, textSource],
  );
  const [textReplacement, setTextReplacement] = useKeyedState<TextReplacement>(
    draftKey,
    initialTextReplacement,
  );

  const publishTextReplacement = useCallback(
    (kind: "hydrated" | "replace", nextText: string) => {
      textReplacementRevisionRef.current += 1;
      setTextReplacement({
        kind,
        key: `${draftKey}:${textReplacementRevisionRef.current}`,
        documentKey: draftKey,
        text: nextText,
      });
    },
    [draftKey, setTextReplacement],
  );

  const saveDraft = useCallback(
    (update: (draft: DraftInput) => DraftInput) =>
      useDraftStore.getState().updateDraftInput({ draftKey, update }),
    [draftKey],
  );

  // Text another module put in the draft (a plugin writing to a composer that is not on screen)
  // reaches the input the way a rewind restore does.
  const replacementRequest = useDraftStore(
    (state) => state.textReplacementRequestByDraftKey[draftKey] ?? 0,
  );
  const shownReplacementRequestRef = useRef({ draftKey, request: replacementRequest });
  useEffect(() => {
    const shown = shownReplacementRequestRef.current;
    if (shown.draftKey === draftKey && shown.request === replacementRequest) return;
    shownReplacementRequestRef.current = { draftKey, request: replacementRequest };
    // Another draft's text is already on screen, as that draft's initial text.
    if (shown.draftKey !== draftKey) return;
    publishTextReplacement("replace", textSource.getSnapshot());
  }, [draftKey, publishTextReplacement, replacementRequest, textSource]);

  const editText = useCallback(
    (nextText: string) => {
      const currentRecord = useDraftStore.getState().drafts[draftKey];
      // Submission-owned clear/restore writes the draft record before it
      // mirrors the same text into the platform input. Some inputs emit that
      // mirror through onChange. It is not a fresh user edit and must not
      // detach the checkpoint that owns the just-written state.
      if (
        currentRecord?.lifecycle === "active" &&
        currentRecord.submissionCheckpointId !== undefined &&
        currentRecord.input.text === nextText
      ) {
        return;
      }
      if (isWeb) {
        if (currentRecord?.input.text !== nextText) {
          useDraftStore.getState().detachDraftSubmissionCheckpoint({ draftKey });
        }
        useDraftStore.getState().stageDraftText({ draftKey, text: nextText });
      } else {
        useDraftStore.getState().editDraftText({ draftKey, text: nextText });
      }
    },
    [draftKey],
  );

  const replaceText = useCallback(
    (nextText: string) => {
      useDraftStore.getState().replaceDraftText({ draftKey, text: nextText });
      publishTextReplacement("replace", nextText);
    },
    [draftKey, publishTextReplacement],
  );

  const restoreIfEmpty = useCallback(
    (draft: DraftInput) => {
      if (!useDraftStore.getState().restoreDraftInputIfEmpty({ draftKey, draft })) return false;
      if (draft.text.length > 0) publishTextReplacement("replace", draft.text);
      return true;
    },
    [draftKey, publishTextReplacement],
  );

  const setAttachments = useCallback(
    (updater: AttachmentUpdater) => {
      const store = useDraftStore.getState();
      const current = store.getDraftInput(draftKey) ?? { text: "", attachments: [] };
      const nextAttachments =
        typeof updater === "function" ? updater(current.attachments) : updater;
      if (haveSameAttachmentIdentity(current.attachments, nextAttachments)) {
        return;
      }
      // `updateDraftInput` flushes staged web text before applying this
      // updater. Build from that fresh draft so an attachment change in the
      // same act as typing cannot overwrite the staged text with a stale
      // pre-flush snapshot.
      saveDraft((draft) => ({ ...draft, attachments: nextAttachments }));
      // Start the serialized write now. A reload after the first visible pill
      // can outrun the normal text checkpoint, and pagehide cannot wait for a
      // Web Lock. Preserve the store's hydration, generation and retry guards.
      void flushDraftPersistStorage();
    },
    [draftKey, saveDraft],
  );

  const getRevision = useCallback(
    () => useDraftStore.getState().getDraftRevision(draftKey),
    [draftKey],
  );

  const clear = useCallback(
    (lifecycle: "sent" | "abandoned") => {
      useDraftStore.getState().clearDraftInput({ draftKey, lifecycle });
      if (lifecycle === "sent") useDraftStore.getState().clearDraftMetadata({ draftKey });
    },
    [draftKey],
  );

  const startFreshDraft = useCallback(
    (expected: DraftSubmissionRestoreSnapshot) => {
      if (expected.draftKey !== draftKey) {
        return Promise.resolve<StartFreshDraftResult>({ status: "changed", snapshot: null });
      }
      return useDraftStore.getState().startFreshDraft(expected);
    },
    [draftKey],
  );

  const submissionBinding = useMemo<DraftSubmissionBinding>(
    () => ({
      flushAfterPaint: () => useDraftStore.getState().flushDraftText(draftKey),
      capture: () => useDraftStore.getState().getDraftSubmissionSnapshot(draftKey),
      ensureEmptyForSubmission: () =>
        useDraftStore.getState().ensureEmptyDraftSubmissionSnapshot({ draftKey }),
      captureRestore: () => useDraftStore.getState().getDraftSubmissionRestoreSnapshot(draftKey),
      isCurrent: (snapshot) => {
        const current = useDraftStore.getState().getDraftSubmissionSnapshot(draftKey);
        return (
          current?.draftKey === snapshot.draftKey &&
          current.version === snapshot.version &&
          current.draftOccurrenceKey === snapshot.draftOccurrenceKey &&
          current.submissionCheckpointId === snapshot.submissionCheckpointId
        );
      },
      bind: ({ snapshot, submissionCheckpointId }) =>
        useDraftStore.getState().bindDraftSubmissionCheckpoint({
          draftKey,
          expectedVersion: snapshot.version,
          submissionCheckpointId,
        }),
      replaceForSubmission: ({ snapshot, draft }) => {
        if (!snapshot.submissionCheckpointId) {
          return null;
        }
        return useDraftStore.getState().replaceDraftSubmissionInput({
          draftKey,
          expectedVersion: snapshot.version,
          submissionCheckpointId: snapshot.submissionCheckpointId,
          draft,
        });
      },
      restore: ({ snapshot, submissionCheckpointId, draftOccurrenceKey, draft }) =>
        useDraftStore.getState().restoreDraftSubmissionInput({
          draftKey,
          expectedVersion: snapshot.version,
          expectedSubmissionCheckpointId: snapshot.submissionCheckpointId,
          submissionCheckpointId,
          draftOccurrenceKey,
          draft,
        }),
      detach: (snapshot) => {
        if (!snapshot.submissionCheckpointId) {
          return false;
        }
        return useDraftStore.getState().detachDraftSubmissionCheckpoint({
          draftKey,
          expectedVersion: snapshot.version,
          submissionCheckpointId: snapshot.submissionCheckpointId,
        });
      },
      releaseAccepted: (snapshot) => {
        if (snapshot.draftKey !== draftKey || !snapshot.submissionCheckpointId) {
          return Promise.resolve({ status: "changed", record: undefined });
        }
        return useDraftStore.getState().releaseAcceptedDraft({
          draftKey,
          expectedVersion: snapshot.version,
          expectedDraftOccurrenceKey: snapshot.draftOccurrenceKey,
          expectedSubmissionCheckpointId: snapshot.submissionCheckpointId,
          expectedInput: snapshot.input,
        });
      },
    }),
    [draftKey],
  );

  useEffect(() => {
    const flush = () => useDraftStore.getState().flushDraftText(draftKey);
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    const canListenForPageHide =
      isWeb && typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (isWeb && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", flushWhenHidden);
    }
    if (canListenForPageHide) {
      window.addEventListener("pagehide", flush);
    }
    return () => {
      if (isWeb && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", flushWhenHidden);
      }
      if (canListenForPageHide) {
        window.removeEventListener("pagehide", flush);
      }
      flush();
    };
  }, [draftKey]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await useDraftStore.getState().hydrateDraftInput({ draftKey });
      if (!cancelled) {
        const hydratedText = useDraftStore.getState().getDraftInput(draftKey)?.text ?? "";
        publishTextReplacement("hydrated", hydratedText);
        setHydratedDraftKey(draftKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [draftKey, publishTextReplacement]);

  return {
    textSource,
    editText,
    replaceText,
    restoreIfEmpty,
    textReplacement,
    attachments,
    setAttachments,
    getRevision,
    clear,
    startFreshDraft,
    submissionBinding,
    submissionSnapshot,
    isHydrated,
    attachmentFocusRequestId,
  };
}

/**
 * Draft text and attachment state for a live agent composer, without the create-agent form state
 * and provider-option subscriptions needed by draft/new-workspace composers.
 */
export function useLiveAgentInputDraft(draftKey: string): AgentInputDraft {
  const baseDraft = useDraftInputCore(draftKey);
  return {
    ...baseDraft,
    composerState: null,
  };
}

export function useAgentInputDraft(input: UseAgentInputDraftInput): AgentInputDraft {
  const composerOptions = input.composer ?? null;
  const workingDir = composerOptions?.lockedWorkingDir?.trim() || "";
  const formState = useAgentFormState({
    workingDir,
    serverId: composerOptions?.initialServerId ?? null,
    initialValues: composerOptions?.initialValues,
    isVisible: composerOptions?.isVisible ?? false,
    isCreateFlow: true,
  });
  const draftKey = useMemo(
    () =>
      resolveDraftKey({
        draftKey: input.draftKey,
        selectedServerId: formState.selectedServerId,
      }),
    [formState.selectedServerId, input.draftKey],
  );
  const baseDraft = useDraftInputCore(draftKey);

  const metadata = useDraftStore((state) => state.metadataByDraftKey[draftKey] ?? NO_METADATA);
  const setMetadata = useCallback(
    (patch: Record<string, JsonValue>) =>
      useDraftStore.getState().patchDraftMetadata({ draftKey, patch }),
    [draftKey],
  );

  const providerSelection = useMemo<ProviderSelectionState>(
    () => ({
      provider: formState.selectedProvider,
      modelId: formState.selectedModel,
      modeId: formState.selectedMode,
      thinkingOptionId: formState.selectedThinkingOptionId,
      availableModels: formState.availableModels,
      modeOptions: formState.modeOptions,
    }),
    [
      formState.availableModels,
      formState.modeOptions,
      formState.selectedMode,
      formState.selectedModel,
      formState.selectedProvider,
      formState.selectedThinkingOptionId,
    ],
  );

  const effectiveModeId = useMemo(
    () => resolveEffectiveComposerModeId(providerSelection, formState.isModelLoading),
    [formState.isModelLoading, providerSelection],
  );

  const effectiveModelId = useMemo(
    () => resolveEffectiveComposerModelId(providerSelection),
    [providerSelection],
  );

  const effectiveThinkingOptionId = useMemo(
    () => resolveEffectiveComposerThinkingOptionId(providerSelection, effectiveModelId),
    [effectiveModelId, providerSelection],
  );

  const {
    optionControls: draftOptionControls,
    options: draftOptions,
    shownOptions: draftShownOptions,
    setOption: setDraftOption,
    retainLegacyUltracode,
    applyProfile: applyProfileOptions,
  } = useDraftProviderOptions({
    serverId: formState.selectedServerId,
    provider: formState.selectedProvider,
    getProvider: formState.getSelectedProvider,
    cwd: workingDir,
    modeId: formState.selectedMode,
    modelId: effectiveModelId,
    thinkingOptionId: effectiveThinkingOptionId,
    initialOptions: composerOptions?.initialProviderOptions,
  });

  const applyDraftAgentProfile = useCallback(
    (profile: Parameters<typeof formState.applyProfileFromUser>[0]) => {
      formState.applyProfileFromUser(profile);
      applyProfileOptions({ provider: profile.provider, options: profile.options });
    },
    [applyProfileOptions, formState],
  );
  const setDraftThinking = useCallback(
    (thinkingOptionId: string) =>
      formState.setThinkingOptionFromUser(thinkingOptionId, retainLegacyUltracode()),
    [formState, retainLegacyUltracode],
  );

  const commandDraft = useMemo(
    () =>
      buildDraftCommandTarget({
        selection: providerSelection,
        cwd: workingDir,
        effectiveModelId,
        effectiveThinkingOptionId,
        providerOptions: draftOptions,
      }),
    [effectiveModelId, effectiveThinkingOptionId, draftOptions, providerSelection, workingDir],
  );

  const composerState = useMemo<DraftComposerState | null>(() => {
    if (!composerOptions) {
      return null;
    }

    // COMPAT(claudeUltracodePreference): added in v0.17.0, remove after 2027-05-18.
    const draftForm = {
      ...formState,
      selectedThinkingOptionId:
        findThinkingOptionReplacement(
          formState.availableThinkingOptions,
          formState.selectedThinkingOptionId,
        ) ?? formState.selectedThinkingOptionId,
      setThinkingOptionFromUser: setDraftThinking,
    };
    return {
      ...draftForm,
      workingDir,
      effectiveModeId,
      effectiveModelId,
      effectiveThinkingOptionId,
      providerOptions: draftOptions,
      metadata,
      agentControls: buildDraftAgentControls({
        formState: draftForm,
        effectiveModelId,
        optionControls: draftOptionControls,
        options: draftShownOptions,
        onSetOption: setDraftOption,
        onApplyAgentProfile: applyDraftAgentProfile,
        context: composerOptions.context ?? "draft",
        metadata,
        onSetMetadata: setMetadata,
      }),
      commandDraft,
    };
  }, [
    commandDraft,
    composerOptions,
    effectiveModeId,
    effectiveModelId,
    effectiveThinkingOptionId,
    draftOptionControls,
    draftOptions,
    draftShownOptions,
    setDraftOption,
    setDraftThinking,
    applyDraftAgentProfile,
    formState,
    metadata,
    setMetadata,
    workingDir,
  ]);

  return {
    ...baseDraft,
    composerState,
  };
}

export const __private__ = {
  resolveDraftKey,
  resolveEffectiveComposerModeId,
  resolveEffectiveComposerModelId,
  resolveEffectiveComposerThinkingOptionId,
  buildDraftCommandTarget,
  buildDraftAgentControls,
};
