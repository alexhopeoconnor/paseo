import { expect, type Page } from "@playwright/test";
import type { CreationSnapshot, WorkspaceCreateRequest } from "@getpaseo/protocol/messages";
import { daemonWsRoutePattern } from "./daemon-port";
import { loadSessionMessageReaders } from "./new-workspace";

export interface DurableCreationRequest {
  type: "workspace.create.request";
  requestId: string;
  idempotencyKey: string | null;
  clientMessageId: string | null;
  prompt: string | null;
  source: WorkspaceCreateRequest["source"] | null;
  hasAgent: boolean;
}

export interface DurableCreationResponse {
  type: "workspace.create.response" | "workspace.create.update";
  requestId: string | null;
  idempotencyKey: string | null;
  phase: string | null;
  workspaceId: string | null;
  agentId: string | null;
  outcomeUnknown: boolean;
  error: string | null;
}

export interface DurableCreationCancellation {
  type: "cancel_agent_request";
  requestId: string | null;
  agentId: string;
}

interface HeldFrame {
  response: DurableCreationResponse;
  send: () => void;
}

function readCreationResponseFields(message: {
  type: "workspace.create.response" | "workspace.create.update";
  payload: unknown;
}): { creation: CreationSnapshot | null; requestId: string | null; error: string | null } {
  if (message.type === "workspace.create.response") {
    const payload = message.payload as {
      creation?: CreationSnapshot;
      requestId?: string;
      error?: string | null;
    };
    return {
      creation: payload.creation ?? null,
      requestId: payload.requestId ?? null,
      error: payload.error ?? null,
    };
  }
  return {
    creation: message.payload as CreationSnapshot,
    requestId: null,
    error: null,
  };
}

function responseMatchesObserved(input: {
  key: string | null;
  requestId: string | null;
  observedKeys: ReadonlySet<string>;
  observedRequestIds: ReadonlySet<string>;
}): boolean {
  if (input.key !== null && input.observedKeys.has(input.key)) return true;
  return input.requestId !== null && input.observedRequestIds.has(input.requestId);
}

/**
 * Records every workspace creation frame for one tab and can withhold the daemon's acknowledgement
 * so a test can reload while the app has not observed the result.
 */
export async function installDurableCreationProbe(
  page: Page,
  options: { holdResponses?: boolean } = {},
) {
  const frames = await loadSessionMessageReaders();
  const requests: DurableCreationRequest[] = [];
  const responses: DurableCreationResponse[] = [];
  const cancellations: DurableCreationCancellation[] = [];
  const observedKeys = new Set<string>();
  const observedRequestIds = new Set<string>();
  const held: HeldFrame[] = [];
  let holding = options.holdResponses === true;

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const message = frames.client(raw);
      if (message?.type === "cancel_agent_request") {
        cancellations.push({
          type: message.type,
          requestId: message.requestId ?? null,
          agentId: message.agentId,
        });
      }
      if (message?.type === "workspace.create.request") {
        const request = message as WorkspaceCreateRequest & {
          requestId: string;
          idempotencyKey?: string;
        };
        const idempotencyKey = request.idempotencyKey ?? null;
        if (idempotencyKey) observedKeys.add(idempotencyKey);
        observedRequestIds.add(request.requestId);
        requests.push({
          type: "workspace.create.request",
          requestId: request.requestId,
          idempotencyKey,
          clientMessageId: request.agent?.clientMessageId ?? null,
          prompt: request.firstAgentContext?.prompt ?? request.agent?.initialPrompt ?? null,
          source: request.source ?? null,
          hasAgent: request.agent !== undefined,
        });
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const message = frames.server(raw);
      if (
        message?.type === "workspace.create.response" ||
        message?.type === "workspace.create.update"
      ) {
        const fields = readCreationResponseFields(message);
        const key = fields.creation?.idempotencyKey ?? null;
        if (
          responseMatchesObserved({
            key,
            requestId: fields.requestId,
            observedKeys,
            observedRequestIds,
          })
        ) {
          const response: DurableCreationResponse = {
            type: message.type,
            requestId: fields.requestId,
            idempotencyKey: key,
            phase: fields.creation?.phase ?? null,
            workspaceId: fields.creation?.workspaceId ?? null,
            agentId: fields.creation?.agentId ?? null,
            outcomeUnknown: fields.creation?.outcomeUnknown === true,
            error: fields.error,
          };
          responses.push(response);
          if (holding) {
            held.push({
              response,
              send: () => {
                try {
                  ws.send(raw);
                } catch {
                  // The page that owned this socket may have reloaded.
                }
              },
            });
            return;
          }
        }
      }
      ws.send(raw);
    });
  });

  return {
    requests,
    responses,
    cancellations,
    async waitForRequests(count: number) {
      await expect.poll(() => requests.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(count);
    },
    async waitForResponse(predicate: (response: DurableCreationResponse) => boolean) {
      await expect.poll(() => responses.some(predicate), { timeout: 30_000 }).toBe(true);
      const response = responses.find(predicate);
      if (!response) throw new Error("Expected a matching workspace creation response");
      return response;
    },
    releaseResponses(predicate: (response: DurableCreationResponse) => boolean) {
      const matching: HeldFrame[] = [];
      for (let index = held.length - 1; index >= 0; index -= 1) {
        const frame = held[index];
        if (frame && predicate(frame.response)) {
          held.splice(index, 1);
          matching.unshift(frame);
        }
      }
      for (const frame of matching) frame.send();
    },
    release() {
      holding = false;
      for (const frame of held.splice(0)) frame.send();
    },
    heldCount() {
      return held.length;
    },
  };
}

export const CREATION_ATTEMPTS_STORAGE_KEY = "@paseo:creation-attempts";
export const DRAFT_STORAGE_KEY = "paseo-drafts-owned";

export interface PersistedCreationAttempt {
  id: string;
  serverId: string;
  ownerKey: string;
  draftId: string | null;
  draftOccurrenceKey: string | null;
  kind: string;
  authoredInputKey: string | null;
  requestFingerprint: string;
  request: Record<string, unknown>;
  worktreeSlug: string | null;
  clientMessageId: string | null;
  terminalPrompt: string | null;
  state: string;
  error: string | null;
  consumedAt: number | null;
  milestones: {
    phase: string | null;
    workspaceId: string | null;
    agentId: string | null;
    workspace: Record<string, unknown> | null;
    agent: Record<string, unknown> | null;
    terminalCreationStarted: boolean;
    terminalId: string | null;
    terminalInputSent: boolean;
  };
}

export async function readPersistedCreationAttempts(page: Page): Promise<{
  attempts: Record<string, PersistedCreationAttempt>;
  owners: Record<string, { draftId: string; worktreeSlug: string }>;
}> {
  const persisted = await page.evaluate((storageKey) => {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return { attempts: {}, owners: {} };
    const envelope = JSON.parse(raw) as {
      state?: { attempts?: Record<string, unknown>; owners?: Record<string, unknown> };
    };
    return {
      attempts: envelope.state?.attempts ?? {},
      owners: envelope.state?.owners ?? {},
    };
  }, CREATION_ATTEMPTS_STORAGE_KEY);
  return persisted as {
    attempts: Record<string, PersistedCreationAttempt>;
    owners: Record<string, { draftId: string; worktreeSlug: string }>;
  };
}

export interface PersistedDraftRecord {
  lifecycle: string;
  version: number;
  draftOccurrenceKey?: string;
  submissionCheckpointId?: string;
  input: { text: string };
}

export async function readPersistedDraft(
  page: Page,
  draftKey = "new-workspace",
): Promise<PersistedDraftRecord | null> {
  return await page.evaluate(
    ({ storageKey, key }) => {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return null;
      const envelope = JSON.parse(raw) as {
        state?: { drafts?: Record<string, PersistedDraftRecord> };
      };
      return envelope.state?.drafts?.[key] ?? null;
    },
    { storageKey: DRAFT_STORAGE_KEY, key: draftKey },
  );
}
