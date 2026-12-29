import type { QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import { assertPromptIsValid } from "./agent-run-state.js";
import { AgentAlreadyOnProviderError, type AgentManager } from "./agent-manager.js";
import {
  AgentTurnBusyError,
  AgentTurnStartRejectedError,
  sendPreparedPromptToAgent,
  type PromptDispatchResult,
  type SendPromptToAgentParams,
} from "./agent-prompt.js";

type ProviderSwitchPrompt = Omit<
  SendPromptToAgentParams,
  "source" | "messageId" | "sessionMode" | "runOptions" | "replaceRunning"
> & {
  providerSwitch: QueuedProviderSwitch;
  messageId: string;
  /** Leave a running turn alone and fail. Otherwise the switch replaces it. */
  idleOnly: boolean;
};

/**
 * Move a chat to another provider, then send it a prompt. A chat that is already on the target
 * takes the chosen settings and the prompt.
 */
export async function switchProviderAndSend(
  input: ProviderSwitchPrompt,
): Promise<PromptDispatchResult> {
  const { providerSwitch, messageId, beforeDispatch, ...send } = input;
  const { agentManager, agentId, idleOnly } = input;
  assertPromptIsValid(input.isValid);
  let alreadyOnTarget = false;
  try {
    await agentManager.switchAgentProvider(agentId, {
      toProvider: providerSwitch.provider,
      isValid: input.isValid,
      model: providerSwitch.model,
      modeId: providerSwitch.modeId,
      thinkingOptionId: providerSwitch.thinkingOptionId,
      providerOptions: providerSwitch.providerOptions,
      caller: input.caller,
      interruptRunning: !idleOnly,
      clearPendingPermissions: !idleOnly,
    });
  } catch (error) {
    if (!(error instanceof AgentAlreadyOnProviderError)) throw error;
    alreadyOnTarget = true;
  }
  assertPromptIsValid(input.isValid);
  return sendPreparedPromptToAgent({
    ...send,
    runOptions: { clientMessageId: messageId },
    beforeDispatch: async () => {
      if (alreadyOnTarget) await applySettings(agentManager, agentId, providerSwitch);
      assertPromptIsValid(input.isValid);
      await beforeDispatch?.();
    },
  });
}

/**
 * Run a provider switch that waited in the message queue. A switch that fails is a rejected turn
 * start, so the queue keeps the message and holds.
 */
export async function runQueuedProviderSwitch(
  queued: ProviderSwitchPrompt,
): Promise<PromptDispatchResult> {
  let claimed = false;
  try {
    return await switchProviderAndSend({
      ...queued,
      admit: () => {
        if (queued.admit?.() === false) return false;
        claimed = true;
        return true;
      },
    });
  } catch (error) {
    if (claimed || (error instanceof AgentTurnBusyError && queued.idleOnly)) throw error;
    throw new AgentTurnStartRejectedError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

async function applySettings(
  agentManager: AgentManager,
  agentId: string,
  { model, modeId, thinkingOptionId, providerOptions }: QueuedProviderSwitch,
): Promise<void> {
  const patch = {
    ...(model ? { modelId: model } : {}),
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(providerOptions && Object.keys(providerOptions).length > 0
      ? { options: providerOptions }
      : {}),
  };
  if (Object.keys(patch).length === 0) return;
  await agentManager.applyAgentConfig(agentId, patch);
}
