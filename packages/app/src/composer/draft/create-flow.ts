import { useCallback, useMemo, useReducer, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import {
  prepareComposerSendPayload,
  resolveComposerAttachmentSubmitFormat,
  type PreparedComposerSendPayload,
} from "@/composer/attachments/submit";
import { SubmitErrorShownByCaller } from "@/composer/submit";
import {
  isActiveCreateFlowForDraft,
  useCreateFlowStore,
  type CreateFlowPresentation,
} from "@/stores/create-flow-store";
import { handoffCreatedAgentMessageSubmission } from "@/composer/submission/writer";
import { useSessionStore } from "@/stores/session-store";
import { createUserMessage } from "@/types/stream";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { encodeAttachmentsForSend } from "@/attachments/service";

interface CreateAttempt {
  clientMessageId: string;
  draftOccurrenceKey?: string;
  text: string;
  timestamp: Date;
  images?: AttachmentMetadata[];
  imageData?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  presentation?: CreateFlowPresentation;
}

type DraftAgentMachineState<TDraftAgent> =
  | { tag: "draft"; errorMessage: string }
  | { tag: "creating"; attempt: CreateAttempt; draftAgent: TDraftAgent };

type DraftAgentMachineEvent<TDraftAgent> =
  | { type: "DRAFT_SET_ERROR"; message: string }
  | { type: "DISMISS_ERROR" }
  | { type: "SUBMIT"; attempt: CreateAttempt; draftAgent: TDraftAgent }
  | { type: "CREATE_FAILED" };

function assertNever(value: never): never {
  throw new Error(`Unhandled state: ${JSON.stringify(value)}`);
}

function reducer<TDraftAgent>(
  state: DraftAgentMachineState<TDraftAgent>,
  event: DraftAgentMachineEvent<TDraftAgent>,
): DraftAgentMachineState<TDraftAgent> {
  switch (event.type) {
    case "DRAFT_SET_ERROR": {
      if (state.tag !== "draft") {
        return state;
      }
      return { ...state, errorMessage: event.message };
    }
    case "DISMISS_ERROR": {
      // A remounted view can still be "creating" here while it shows the shared failure.
      return { tag: "draft", errorMessage: "" };
    }
    case "SUBMIT": {
      return { tag: "creating", attempt: event.attempt, draftAgent: event.draftAgent };
    }
    case "CREATE_FAILED": {
      if (state.tag !== "creating") {
        return state;
      }
      // The shared attempt holds the request failure.
      return { tag: "draft", errorMessage: "" };
    }
    default:
      return assertNever(event);
  }
}

function prepareCreateAttempt<TDraftAgent>(
  attempt: CreateAttempt,
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent,
): DraftAgentMachineState<TDraftAgent> {
  try {
    return { tag: "creating", attempt, draftAgent: buildDraftAgent(attempt) };
  } catch (error) {
    return { tag: "draft", errorMessage: error instanceof Error ? error.message : String(error) };
  }
}

interface CreateRequestResult<TCreateResult> {
  agentId: string | null;
  result: TCreateResult;
}

interface SubmitContext {
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
  clientMessageId?: string;
  draftOccurrenceKey?: string;
  preparedPayload?: PreparedComposerSendPayload;
  presentation?: CreateFlowPresentation;
}

function throwCreateInputError(message: string, setFormError: (message: string) => void): never {
  setFormError(message);
  throw new SubmitErrorShownByCaller(message);
}

function draftOccurrenceFields(draftOccurrenceKey: string | undefined): {
  draftOccurrenceKey?: string;
} {
  return draftOccurrenceKey ? { draftOccurrenceKey } : {};
}

async function prepareDraftCreateAttempt(input: {
  submit: SubmitContext;
  draftId: string;
  allowEmptyText: boolean;
  getPendingServerId: () => string | null;
  validateBeforeSubmit: ((ctx: SubmitContext) => string | null) | undefined;
  setFormError: (message: string) => void;
  noHostSelectedMessage: string;
  initialPromptRequiredMessage: string;
}): Promise<{ attempt: CreateAttempt; pendingServerId: string }> {
  const {
    text,
    attachments,
    cwd,
    clientMessageId,
    draftOccurrenceKey,
    preparedPayload,
    presentation,
  } = input.submit;
  const trimmedPrompt = text.trim();
  const pendingServerId = input.getPendingServerId();
  if (!pendingServerId) {
    return throwCreateInputError(input.noHostSelectedMessage, input.setFormError);
  }
  const serverInfo = useSessionStore.getState().sessions[pendingServerId]?.serverInfo;
  const supportsForgeSearch = serverInfo?.features?.forgeSearch === true;
  const supportsUploadedImageAttachments = serverInfo?.features?.uploadedImageAttachments === true;
  const wirePayload =
    preparedPayload ??
    (await prepareComposerSendPayload({
      attachments,
      format: resolveComposerAttachmentSubmitFormat({
        supportsForgeAttachments: supportsForgeSearch,
      }),
      // Unknown feature means an older or not-yet-hydrated host: keep prepared
      // inline bytes. A capable host uploads the persisted images at create time.
      ...(supportsUploadedImageAttachments ? {} : { encodeImages: encodeAttachmentsForSend }),
    }));
  if (
    !trimmedPrompt &&
    wirePayload.images.length === 0 &&
    wirePayload.attachments.length === 0 &&
    !input.allowEmptyText
  ) {
    return throwCreateInputError(input.initialPromptRequiredMessage, input.setFormError);
  }
  const validationError = input.validateBeforeSubmit?.({ text: trimmedPrompt, attachments, cwd });
  if (validationError) return throwCreateInputError(validationError, input.setFormError);

  return {
    pendingServerId,
    attempt: {
      clientMessageId: clientMessageId ?? `${input.draftId}:initial-message`,
      ...draftOccurrenceFields(draftOccurrenceKey),
      text: trimmedPrompt,
      timestamp: new Date(),
      ...(wirePayload.images.length > 0 ? { images: wirePayload.images } : {}),
      ...(wirePayload.imageData.length > 0 ? { imageData: wirePayload.imageData } : {}),
      ...(wirePayload.attachments.length > 0 ? { attachments: wirePayload.attachments } : {}),
      ...(presentation ? { presentation } : {}),
    },
  };
}

interface CreateRequestContext {
  attempt: CreateAttempt;
  text: string;
  images?: AttachmentMetadata[];
  imageData?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  cwd: string;
}

interface UseDraftAgentCreateFlowOptions<TDraftAgent, TCreateResult> {
  draftId: string;
  getPendingServerId: () => string | null;
  initialAttempt?: CreateAttempt | null;
  allowEmptyText?: boolean;
  validateBeforeSubmit?: (ctx: SubmitContext) => string | null;
  onBeforeSubmit?: (ctx: CreateRequestContext) => Promise<void> | void;
  onCreateStart?: () => void;
  createRequest: (ctx: CreateRequestContext) => Promise<CreateRequestResult<TCreateResult>>;
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent;
  onCreateSuccess: (ctx: { result: TCreateResult; attempt: CreateAttempt }) => Promise<void> | void;
  onCreateError?: (error: Error) => void;
}

export function useDraftAgentCreateFlow<TDraftAgent, TCreateResult>({
  draftId,
  getPendingServerId,
  initialAttempt = null,
  allowEmptyText = false,
  validateBeforeSubmit,
  onBeforeSubmit,
  onCreateStart,
  createRequest,
  buildDraftAgent,
  onCreateSuccess,
  onCreateError,
}: UseDraftAgentCreateFlowOptions<TDraftAgent, TCreateResult>) {
  const { t } = useTranslation();
  const [localMachine, dispatch] = useReducer(
    reducer<TDraftAgent>,
    initialAttempt,
    (attempt): DraftAgentMachineState<TDraftAgent> =>
      attempt
        ? prepareCreateAttempt(attempt, buildDraftAgent)
        : {
            tag: "draft",
            errorMessage: "",
          },
  );

  const pending = useCreateFlowStore((state) => state.pendingByDraftId[draftId]);
  // Remounts can precede model hydration. Rebuild the preview when its inputs
  // arrive, and observe the original request's failure through shared state.
  const machine = useMemo<DraftAgentMachineState<TDraftAgent>>(() => {
    if (pending?.lifecycle === "abandoned") {
      // Request failures live on the attempt; input errors raised since then are local.
      const localError = localMachine.tag === "draft" ? localMachine.errorMessage : "";
      return { tag: "draft", errorMessage: pending.errorMessage ?? localError };
    }
    if (pending?.lifecycle === "active" && localMachine.tag === "draft" && initialAttempt) {
      return prepareCreateAttempt(initialAttempt, buildDraftAgent);
    }
    return localMachine;
  }, [pending, localMachine, initialAttempt, buildDraftAgent]);

  const setPendingCreateAttempt = useCreateFlowStore((state) => state.setPending);
  const beginPendingPresentation = useCreateFlowStore((state) => state.beginPresentation);
  const promotePendingPresentation = useCreateFlowStore((state) => state.promotePresentation);
  const abortPendingPresentation = useCreateFlowStore((state) => state.abortPresentation);
  const completePendingPresentation = useCreateFlowStore((state) => state.completePresentation);
  const markPendingCreateLifecycle = useCreateFlowStore((state) => state.markLifecycle);
  // State transitions are asynchronous to a same-tick caller. Reserve before
  // any payload preparation so direct consumers cannot start two creates while
  // pasted-text/image bytes are being prepared.
  const createInputReservationRef = useRef(false);
  const dismissPendingCreateError = useCreateFlowStore((state) => state.dismissError);
  const formErrorMessage = machine.tag === "draft" ? machine.errorMessage : "";
  const isSubmitting =
    machine.tag === "creating" ||
    (pending?.lifecycle === "active" && pending.presentation !== undefined);

  const draftAgent = machine.tag === "creating" ? machine.draftAgent : null;
  const rejectSubmission = useCallback((message: string): never => {
    dispatch({ type: "DRAFT_SET_ERROR", message });
    throw new SubmitErrorShownByCaller(message);
  }, []);
  const dismissFormError = useCallback(() => {
    dispatch({ type: "DISMISS_ERROR" });
    dismissPendingCreateError({ draftId });
  }, [dismissPendingCreateError, draftId]);
  const startCreateAttempt = useCallback(
    (attempt: CreateAttempt) => {
      const prepared = prepareCreateAttempt(attempt, buildDraftAgent);
      if (prepared.tag === "draft") {
        return rejectSubmission(prepared.errorMessage);
      }
      dispatch({ type: "SUBMIT", attempt, draftAgent: prepared.draftAgent });
    },
    [buildDraftAgent, rejectSubmission],
  );

  const runCreateAttempt = useCallback(
    async ({ attempt, cwd }: { attempt: CreateAttempt; cwd: string }) => {
      const pendingServerId = getPendingServerId();
      if (!pendingServerId) {
        return rejectSubmission(t("composer.errors.noHostSelected"));
      }

      let didCommitAttempt = false;
      const ownsPresentationAttempt = () => {
        if (!attempt.presentation) return true;
        const current = useCreateFlowStore.getState().pendingByDraftId[draftId];
        return (
          current?.lifecycle === "active" &&
          current.clientMessageId === attempt.clientMessageId &&
          current.presentation?.presentationToken === attempt.presentation.presentationToken &&
          current.presentation.ownerIdentity === attempt.presentation.ownerIdentity
        );
      };
      try {
        await onBeforeSubmit?.({
          attempt,
          text: attempt.text,
          images: attempt.images,
          ...(attempt.imageData ? { imageData: attempt.imageData } : {}),
          attachments: attempt.attachments,
          cwd,
        });
        const createResult = await createRequest({
          attempt,
          text: attempt.text,
          images: attempt.images,
          ...(attempt.imageData ? { imageData: attempt.imageData } : {}),
          attachments: attempt.attachments,
          cwd,
        });

        if (!createResult.agentId) {
          throw new Error("The agent creation request completed without an agent identity.");
        }
        const didComplete = attempt.presentation
          ? completePendingPresentation({
              draftId,
              clientMessageId: attempt.clientMessageId,
              ownerIdentity: attempt.presentation.ownerIdentity,
              presentationToken: attempt.presentation.presentationToken,
              agentId: createResult.agentId,
            })
          : true;
        if (!didComplete) {
          throw new Error("The draft creation attempt is no longer current.");
        }
        didCommitAttempt = true;
        handoffCreatedAgentMessageSubmission(
          pendingServerId,
          createResult.agentId,
          createUserMessage({
            clientMessageId: attempt.clientMessageId,
            text: attempt.text,
            timestamp: attempt.timestamp,
            images: attempt.images,
            attachments: attempt.attachments,
          }),
        );
        if (!attempt.presentation) {
          markPendingCreateLifecycle({ draftId, lifecycle: "sent" });
        }

        await onCreateSuccess({ result: createResult.result, attempt });
      } catch (error) {
        const resolved =
          error instanceof Error ? error : new Error(t("composer.errors.failedToCreateAgent"));
        // A completed request can return after a newer attempt took ownership
        // of this draft. Its durable checkpoint remains reviewable upstream,
        // but it must not replace the newer preview, surface its error, or
        // hand off a created agent into the newer attempt.
        const shouldPublishFailure = didCommitAttempt || ownsPresentationAttempt();
        if (shouldPublishFailure) {
          dispatch({ type: "CREATE_FAILED" });
        }
        if (!didCommitAttempt && shouldPublishFailure) {
          markPendingCreateLifecycle({
            draftId,
            lifecycle: "abandoned",
            errorMessage: resolved.message,
            ...(attempt.presentation
              ? { presentationToken: attempt.presentation.presentationToken }
              : {}),
          });
        }
        if (shouldPublishFailure) onCreateError?.(resolved);
        if (shouldPublishFailure) {
          throw new SubmitErrorShownByCaller(resolved.message, { cause: error });
        }
        throw error;
      }
    },
    [
      createRequest,
      draftId,
      getPendingServerId,
      markPendingCreateLifecycle,
      onBeforeSubmit,
      onCreateError,
      onCreateSuccess,
      rejectSubmission,
      t,
      completePendingPresentation,
    ],
  );

  const handleCreateFromInput = useCallback(
    async ({
      text,
      attachments,
      cwd,
      clientMessageId,
      draftOccurrenceKey,
      preparedPayload,
      presentation,
    }: SubmitContext) => {
      const existing = useCreateFlowStore.getState().pendingByDraftId[draftId];
      const ownsExistingPresentation =
        presentation !== undefined &&
        existing?.presentation?.presentationToken === presentation.presentationToken;
      if (
        createInputReservationRef.current ||
        (isSubmitting && !ownsExistingPresentation) ||
        (!ownsExistingPresentation &&
          isActiveCreateFlowForDraft({
            pending: existing,
            serverId: getPendingServerId(),
            draftId,
          }))
      ) {
        throw new Error(t("composer.errors.alreadyLoading"));
      }
      createInputReservationRef.current = true;

      try {
        dismissFormError();
        const { attempt, pendingServerId } = await prepareDraftCreateAttempt({
          submit: {
            text,
            attachments,
            cwd,
            clientMessageId,
            draftOccurrenceKey,
            preparedPayload,
            presentation,
          },
          draftId,
          allowEmptyText,
          getPendingServerId,
          validateBeforeSubmit,
          setFormError: (message) => dispatch({ type: "DRAFT_SET_ERROR", message }),
          noHostSelectedMessage: t("composer.errors.noHostSelected"),
          initialPromptRequiredMessage: t("composer.errors.initialPromptRequired"),
        });

        startCreateAttempt(attempt);
        if (attempt.presentation) {
          if (
            !promotePendingPresentation({
              draftId,
              presentationToken: attempt.presentation.presentationToken,
            })
          ) {
            throw new Error("The draft creation attempt is no longer current.");
          }
        } else {
          setPendingCreateAttempt({
            draftId,
            serverId: pendingServerId,
            agentId: null,
            clientMessageId: attempt.clientMessageId,
            ...(attempt.draftOccurrenceKey
              ? { draftOccurrenceKey: attempt.draftOccurrenceKey }
              : {}),
            text: attempt.text,
            timestamp: attempt.timestamp.getTime(),
            ...(attempt.images && attempt.images.length > 0 ? { images: attempt.images } : {}),
            ...(attempt.attachments && attempt.attachments.length > 0
              ? { attachments: attempt.attachments }
              : {}),
          });
        }

        onCreateStart?.();
        await runCreateAttempt({ attempt, cwd });
      } finally {
        createInputReservationRef.current = false;
      }
    },
    [
      allowEmptyText,
      dismissFormError,
      draftId,
      getPendingServerId,
      isSubmitting,
      onCreateStart,
      runCreateAttempt,
      setPendingCreateAttempt,
      promotePendingPresentation,
      startCreateAttempt,
      t,
      validateBeforeSubmit,
    ],
  );

  const continueCreateFromAttempt = useCallback(
    async ({ attempt, cwd }: { attempt: CreateAttempt; cwd: string }) => {
      if (!isSubmitting) {
        startCreateAttempt(attempt);
      }
      await runCreateAttempt({ attempt, cwd });
    },
    [isSubmitting, runCreateAttempt, startCreateAttempt],
  );

  const beginSubmissionPresentation = useCallback(
    (input: {
      clientMessageId: string;
      text: string;
      images?: AttachmentMetadata[];
      attachments?: AgentAttachment[];
      presentation: CreateFlowPresentation;
    }) => {
      const serverId = getPendingServerId();
      if (!serverId) return false;
      return beginPendingPresentation({
        draftId,
        serverId,
        agentId: null,
        clientMessageId: input.clientMessageId,
        text: input.text,
        timestamp: Date.now(),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        presentation: input.presentation,
      });
    },
    [beginPendingPresentation, draftId, getPendingServerId],
  );

  const abortSubmissionPresentation = useCallback(
    (input: { clientMessageId: string; presentationToken: string; errorMessage?: string }) => {
      const pendingPresentation = useCreateFlowStore.getState().pendingByDraftId[draftId];
      if (pendingPresentation?.clientMessageId !== input.clientMessageId) return false;
      return abortPendingPresentation({
        draftId,
        presentationToken: input.presentationToken,
        ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
      });
    },
    [abortPendingPresentation, draftId],
  );

  return {
    machine,
    formErrorMessage,
    dismissFormError,
    isSubmitting,
    draftAgent,
    handleCreateFromInput,
    continueCreateFromAttempt,
    beginSubmissionPresentation,
    abortSubmissionPresentation,
    promoteSubmissionPresentation: (input: {
      clientMessageId: string;
      presentationToken: string;
    }) => {
      const pendingPresentation = useCreateFlowStore.getState().pendingByDraftId[draftId];
      if (pendingPresentation?.clientMessageId !== input.clientMessageId) return false;
      return promotePendingPresentation({ draftId, presentationToken: input.presentationToken });
    },
  };
}

export type { CreateAttempt as DraftCreateAttempt };
