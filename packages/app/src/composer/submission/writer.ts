import type { MessageSubmissionBeginOptions, MessageSubmissionWriter } from "@/composer/actions";
import type { MessageSubmissionPresentation } from "@/composer/submission/model";
import { useSessionStore } from "@/stores/session-store";
import type { UserMessageItem, ProviderSwitchItem } from "@/types/stream";

function createPresentationToken(): string {
  return globalThis.crypto?.randomUUID?.() ?? `submission:${Date.now()}:${Math.random()}`;
}

function withCompatibility(
  presentation: MessageSubmissionPresentation,
  compatibility: MessageSubmissionPresentation["compatibility"],
): MessageSubmissionPresentation {
  return presentation.compatibility === compatibility
    ? presentation
    : { ...presentation, compatibility };
}

function normalizeBeginOptions(options: MessageSubmissionBeginOptions | undefined): {
  presentation?: MessageSubmissionPresentation;
  providerSwitch?: ProviderSwitchItem;
} {
  if (!options) return {};
  if ("presentationToken" in options) return { presentation: options };
  return options;
}

function beginOptions(
  options: MessageSubmissionBeginOptions | undefined,
  presentation: MessageSubmissionPresentation | undefined,
): MessageSubmissionBeginOptions {
  const normalized = normalizeBeginOptions(options);
  return {
    ...(presentation ? { presentation } : {}),
    ...(normalized.providerSwitch ? { providerSwitch: normalized.providerSwitch } : {}),
  };
}

function createCompatibilityMessageSubmissionWriter(serverId: string): MessageSubmissionWriter {
  // The map only supplies a token for ordinary old call sites that still begin
  // immediately before transport. Explicit early presentations carry their
  // own token and survive remount in SessionState instead.
  const implicitTokens = new Map<string, string>();
  return {
    begin: (agentId, message, options) => {
      const normalized = normalizeBeginOptions(options);
      const presentation = normalized.presentation
        ? withCompatibility(normalized.presentation, "legacy")
        : {
            presentationToken: createPresentationToken(),
            ownerIdentity: `legacy:${agentId}`,
            phase: "dispatching" as const,
            compatibility: "legacy" as const,
          };
      implicitTokens.set(message.clientMessageId!, presentation.presentationToken);
      useSessionStore
        .getState()
        .beginAgentMessageSubmission(
          serverId,
          agentId,
          message,
          beginOptions(options, presentation),
        );
    },
    promote: (agentId, clientMessageId, presentationToken) =>
      useSessionStore
        .getState()
        .promoteAgentMessageSubmission(serverId, agentId, clientMessageId, presentationToken),
    abort: (agentId, clientMessageId, presentationToken) =>
      useSessionStore
        .getState()
        .abortAgentMessageSubmission(serverId, agentId, clientMessageId, presentationToken),
    accept: (agentId, clientMessageId, presentationToken) => {
      const token = presentationToken ?? implicitTokens.get(clientMessageId);
      useSessionStore
        .getState()
        .acceptAgentMessageSubmission(serverId, agentId, clientMessageId, token);
      if (token === implicitTokens.get(clientMessageId)) implicitTokens.delete(clientMessageId);
    },
    reject: (agentId, clientMessageId, presentationToken) => {
      const token = presentationToken ?? implicitTokens.get(clientMessageId);
      const outcome = useSessionStore
        .getState()
        .rejectAgentMessageSubmission(serverId, agentId, clientMessageId, token);
      if (token === implicitTokens.get(clientMessageId) && outcome !== "stale") {
        implicitTokens.delete(clientMessageId);
      }
      return outcome;
    },
  };
}

function createTrackedMessageSubmissionWriter(serverId: string): MessageSubmissionWriter {
  return {
    begin: (agentId, message, options) => {
      const normalized = normalizeBeginOptions(options);
      useSessionStore
        .getState()
        .beginAgentMessageSubmission(
          serverId,
          agentId,
          message,
          beginOptions(
            options,
            normalized.presentation
              ? withCompatibility(normalized.presentation, "canonical")
              : undefined,
          ),
        );
    },
    promote: (agentId, clientMessageId, presentationToken) =>
      useSessionStore
        .getState()
        .promoteAgentMessageSubmission(serverId, agentId, clientMessageId, presentationToken),
    abort: (agentId, clientMessageId, presentationToken) =>
      useSessionStore
        .getState()
        .abortAgentMessageSubmission(serverId, agentId, clientMessageId, presentationToken),
    accept: (agentId, clientMessageId, presentationToken) =>
      useSessionStore
        .getState()
        .acceptAgentMessageSubmission(serverId, agentId, clientMessageId, presentationToken),
    reject: (agentId, clientMessageId, presentationToken) =>
      useSessionStore
        .getState()
        .rejectAgentMessageSubmission(serverId, agentId, clientMessageId, presentationToken),
  };
}

export function createMessageSubmissionWriter(serverId: string): MessageSubmissionWriter {
  const supportsTrackedMessageSubmissions =
    useSessionStore.getState().sessions[serverId]?.serverInfo?.features
      ?.canonicalSubmittedPrompts === true;
  if (!supportsTrackedMessageSubmissions) {
    // COMPAT(canonicalSubmittedPrompts): added in v0.2.6; remove the gate after 2027-01-31 once daemon floor >= v0.2.6.
    return createCompatibilityMessageSubmissionWriter(serverId);
  }
  return createTrackedMessageSubmissionWriter(serverId);
}

export function handoffCreatedAgentMessageSubmission(
  serverId: string,
  agentId: string,
  message: UserMessageItem,
): boolean {
  return useSessionStore.getState().handoffCreatedAgentUserMessage(serverId, agentId, message);
}
