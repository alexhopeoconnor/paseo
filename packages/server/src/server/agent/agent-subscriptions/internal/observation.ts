import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import type { Logger } from "pino";
import type { AgentManager } from "../../agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "../../agent-storage.js";
import { buildStoredAgentPayload, resolveAgentTitle } from "../../agent-projections.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { serializeSnapshotWithMetadata } from "../../mcp-shared.js";
import { createHostObservationResolver, type ToolHosts } from "../../host-operations/index.js";
import type { SubscriptionMessages, SubscriptionObservation } from "../index.js";
import type { SubscriptionObservationEvent } from "./observation-buffer.js";
import { openSubscriptionObservation } from "./observation-stream.js";

function resolveLiveWaitStatus(live: {
  pendingPermissions: { size: number };
  lifecycle: string;
}): "permission" | "error" | "idle" {
  if (live.pendingPermissions.size > 0) return "permission";
  if (live.lifecycle === "error") return "error";
  return "idle";
}

function isTerminalTurnStreamEvent(
  event: AgentStreamEvent,
): event is Extract<
  AgentStreamEvent,
  { type: "turn_completed" | "turn_canceled" | "turn_failed" }
> {
  return (
    event.type === "turn_completed" ||
    event.type === "turn_canceled" ||
    event.type === "turn_failed"
  );
}

export function createSubscriptionObservation(input: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** A target chosen for restart recovery reports its state only after its resume was sent. */
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
  messages(): SubscriptionMessages;
  hosts(): ToolHosts;
  serverId: string;
  logger: Logger;
  /** Whether a plugin may answer permissions, so subscribers are told only after a grace period. */
  holdPermissionNotices?: () => boolean;
}): SubscriptionObservation {
  const { agentManager, agentStorage } = input;
  async function storedSnapshot(
    record: StoredAgentRecord | null,
  ): Promise<AgentSnapshotPayload | null> {
    if (!record) return null;
    return buildStoredAgentPayload(
      record,
      [record.provider],
      (provider, own) => agentManager.effectiveOptionsFor(provider, own),
      {
        backgroundWork: agentManager.getAgentBackgroundWorkSummary(record.id),
        waitingOn: agentManager.getAgentWaitingOn(record.id),
        localWaitingOn: agentManager.getAgentLocalWaitingOn(record.id),
        archiveOperation: await agentManager.getArchiveOperation(record.id),
      },
    );
  }
  async function currentSnapshot(agentId: string): Promise<AgentSnapshotPayload | null> {
    const archiveOperation = await agentManager.getArchiveOperation(agentId);
    const current = agentManager.getAgent(agentId);
    if (!current) return storedSnapshot(await agentStorage.get(agentId));
    const snapshot = await serializeSnapshotWithMetadata(agentStorage, current, input.logger, {
      archiveOperation,
    });
    return {
      ...snapshot,
      waitingOn: agentManager.getAgentWaitingOn(agentId),
      localWaitingOn: agentManager.getAgentLocalWaitingOn(agentId),
    };
  }
  const resolver = createHostObservationResolver({
    serverId: input.serverId,
    hosts: input.hosts,
    local: {
      async wait(agentId, signal) {
        await input.waitForResume(agentId, signal);
        signal.throwIfAborted();
        const live = agentManager.getAgent(agentId);
        if (!live) {
          const stored = await agentStorage.get(agentId);
          return {
            status: stored?.lastStatus === "error" ? "error" : "idle",
            final: await storedSnapshot(stored),
            lastMessage: await agentManager.getLastAssistantMessage(agentId),
            error: stored?.lastError ?? null,
          };
        }
        return {
          status: resolveLiveWaitStatus(live),
          final: await currentSnapshot(agentId),
          lastMessage: await agentManager.getLastAssistantMessage(agentId),
          error: live.lastError ?? null,
        };
      },
      async observe(agentId, handler, signal, onError) {
        await input.waitForResume(agentId, signal);
        const stored = await agentStorage.get(agentId);
        let updates = Promise.resolve();
        const publish = (event?: AgentStreamEvent) => {
          updates = updates
            .then(async () => {
              if (signal.aborted) return undefined;
              const snapshot = await currentSnapshot(agentId);
              const message = await agentManager.getLastAssistantMessage(agentId);
              if (!signal.aborted) handler(snapshot, event, message);
              return undefined;
            })
            .catch(onError);
        };
        const handleStreamEvent = (streamEvent: AgentStreamEvent) => {
          if (
            streamEvent.type === "timeline" &&
            streamEvent.item.type === "tool_call" &&
            !streamEvent.item.agentMessage
          ) {
            // Forward tool calls synchronously so they cannot reorder behind async message reads.
            handler(null, streamEvent);
            return;
          }
          if (streamEvent.type === "turn_started") {
            updates = updates.then(() => handler(null, streamEvent)).catch(onError);
            return;
          }
          if (
            streamEvent.type !== "permission_requested" &&
            streamEvent.type !== "permission_resolved" &&
            !isTerminalTurnStreamEvent(streamEvent)
          ) {
            return;
          }
          const current = agentManager.getAgent(agentId);
          if (!current) return;
          const enrichedEvent =
            isTerminalTurnStreamEvent(streamEvent) &&
            !streamEvent.turnId &&
            current.lastSettledTurnId
              ? { ...streamEvent, turnId: current.lastSettledTurnId }
              : streamEvent;
          publish(enrichedEvent);
        };
        signal.throwIfAborted();
        const unsubscribe = agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") {
              if (event.agent.lifecycle === "running" || event.agent.lifecycle === "initializing") {
                publish();
              } else if (event.agent.lifecycle === "error") {
                publish({
                  type: "turn_failed",
                  provider: event.agent.provider,
                  error: event.agent.lastError ?? "",
                  ...(event.agent.lastSettledTurnId
                    ? { turnId: event.agent.lastSettledTurnId }
                    : {}),
                });
              } else if (agentManager.mayHaveArchiveOperation(agentId, stored ?? null)) {
                // Retained archive recovery can change while an idle parent stays resident.
                publish();
              }
              return;
            }
            if (event.type === "background_work" || event.type === "waiting_on") {
              const current = agentManager.getAgent(agentId);
              if (!current) return;
              publish({
                type: "background_work",
                provider: current.provider,
                items:
                  event.type === "background_work"
                    ? event.items
                    : agentManager.listAgentBackgroundWork(agentId),
              });
              return;
            }
            if (event.type === "agent_stream") {
              handleStreamEvent(event.event);
            }
          },
          { agentId, replayState: false },
        );
        const stop = () => unsubscribe();
        signal.addEventListener("abort", stop, { once: true });
        return async () => {
          signal.removeEventListener("abort", stop);
          unsubscribe();
        };
      },
    },
  });

  async function readInitialLocal(
    agentId: string,
    signal: AbortSignal,
  ): Promise<SubscriptionObservationEvent | null> {
    await input.waitForResume(agentId, signal);
    signal.throwIfAborted();
    const live = agentManager.getAgent(agentId);
    const stored = await agentStorage.get(agentId);
    if (!live && !stored) {
      return {
        kind: "outcome",
        status: "idle",
        final: null,
        lastMessage: null,
        error: null,
        fromInitial: true,
      };
    }
    const snapshot = await currentSnapshot(agentId);
    if (!snapshot) {
      return {
        kind: "outcome",
        status: "idle",
        final: null,
        lastMessage: null,
        error: null,
        fromInitial: true,
      };
    }
    const waitingOn = snapshot.waitingOn ?? 0;
    const lastMessage = await agentManager.getLastAssistantMessage(agentId);
    if (live && live.pendingPermissions.size > 0) {
      return { kind: "permission", snapshot, lastMessage };
    }
    if (
      (live && (live.lifecycle === "running" || live.lifecycle === "initializing")) ||
      agentManager.hasInFlightRun(agentId) ||
      waitingOn > 0 ||
      agentManager.hasPendingWakeup(agentId) ||
      input.messages().hasPending(agentId)
    ) {
      return { kind: "activity", snapshot };
    }
    const turnId = live?.lastSettledTurnId ?? stored?.lastSettledTurnId ?? undefined;
    return {
      kind: "outcome",
      status: snapshot.status === "error" ? "error" : "idle",
      final: snapshot,
      lastMessage,
      error: snapshot.lastError ?? null,
      turnId,
      fromInitial: true,
    };
  }

  return {
    open: (record, signal, reportTracker) =>
      openSubscriptionObservation({
        resolver,
        record,
        signal,
        reportTracker,
        holdPermissionNotices: input.holdPermissionNotices,
        readInitial:
          record.targetServerId === null
            ? (lifetime) => readInitialLocal(record.targetAgentId, lifetime)
            : undefined,
      }),

    hasLocalRootWork(agentId, excludedNotificationFrom) {
      if (agentManager.hasInFlightRun(agentId)) {
        if (
          !excludedNotificationFrom ||
          !agentManager.isRunTriggeredOnlyByNotificationFrom(agentId, excludedNotificationFrom)
        ) {
          return true;
        }
      }
      if (countedBackgroundWork(agentManager.getAgentBackgroundWorkSummary(agentId)) > 0) {
        return true;
      }
      if (agentManager.hasPendingWakeup(agentId)) {
        return true;
      }
      if (agentManager.hasPendingPermissions(agentId)) {
        return true;
      }
      if (
        input.messages().hasPending(agentId, {
          excludeNotificationFrom: excludedNotificationFrom,
        })
      ) {
        return true;
      }
      return false;
    },

    wasTurnTriggeredOnlyByNotificationFrom(targetAgentId, turnId, subscriberAgentId) {
      if (!turnId) return false;
      return agentManager.wasTurnTriggeredOnlyByNotificationFrom(
        targetAgentId,
        turnId,
        subscriberAgentId,
      );
    },

    async getLocalTargetInfo(agentId) {
      const live = agentManager.getAgent(agentId);
      const stored = await agentStorage.get(agentId);
      if (!live && !stored) return null;
      const status = live ? live.lifecycle : (stored!.lastStatus ?? "closed");
      return {
        title: resolveAgentTitle(stored, live),
        status,
        waitingOn: agentManager.getAgentWaitingOn(agentId),
        archived: Boolean(stored?.archivedAt),
        lastSettledTurnId: live?.lastSettledTurnId ?? stored?.lastSettledTurnId ?? null,
      };
    },

    subscribeLocalActivity(listener) {
      const unsubManager = agentManager.subscribe(
        (event) => {
          if (event.type === "agent_state") {
            listener(event.agent.id);
          } else if (event.type === "background_work" || event.type === "waiting_on") {
            listener(event.agentId, "settled");
          } else if (
            event.type === "agent_stream" &&
            (event.event.type === "turn_completed" ||
              event.event.type === "turn_failed" ||
              event.event.type === "turn_canceled")
          ) {
            listener(event.agentId, "settled");
          } else if (
            event.type === "agent_stream" &&
            (event.event.type === "turn_started" ||
              event.event.type === "permission_requested" ||
              event.event.type === "permission_resolved")
          ) {
            listener(event.agentId);
          }
        },
        { replayState: false, includeInternal: true },
      );
      return unsubManager;
    },
  };
}
