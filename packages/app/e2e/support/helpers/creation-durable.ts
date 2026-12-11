import { expect, type Page } from "@playwright/test";
import type { WorkspaceCreateRequest } from "@getpaseo/protocol/messages";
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
  idempotencyKey: string | null;
  phase: string | null;
  workspaceId: string | null;
  agentId: string | null;
  outcomeUnknown: boolean;
}

interface HeldFrame {
  send: () => void;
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
  const observedKeys = new Set<string>();
  const held: HeldFrame[] = [];
  let holding = options.holdResponses === true;

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const message = frames.client(raw);
      if (message?.type === "workspace.create.request") {
        const request = message as WorkspaceCreateRequest & {
          requestId: string;
          idempotencyKey?: string;
        };
        const idempotencyKey = request.idempotencyKey ?? null;
        if (idempotencyKey) observedKeys.add(idempotencyKey);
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
        const creation =
          message.type === "workspace.create.response" ? message.payload.creation : message.payload;
        const key = creation?.idempotencyKey ?? null;
        if (key && observedKeys.has(key)) {
          responses.push({
            type: message.type,
            idempotencyKey: key,
            phase: creation?.phase ?? null,
            workspaceId: creation?.workspaceId ?? null,
            agentId: creation?.agentId ?? null,
            outcomeUnknown: creation?.outcomeUnknown === true,
          });
          if (holding) {
            held.push({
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
    async waitForRequests(count: number) {
      await expect.poll(() => requests.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(count);
    },
    async waitForResponses(count: number) {
      await expect.poll(() => responses.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(count);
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
  consumedAt: number | null;
  milestones: {
    phase: string | null;
    workspaceId: string | null;
    agentId: string | null;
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
