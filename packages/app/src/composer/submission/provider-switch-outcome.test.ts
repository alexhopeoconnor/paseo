import { describe, expect, it, vi } from "vitest";
import {
  AgentProviderSwitchError,
  DaemonConnectionError,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  dispatchComposerAgentMessage,
  type ComposerSendClient,
  type MessageSubmissionWriter,
} from "@/composer/actions";
import { ComposerSubmissionBlockedError } from "./admission";
import { ComposerProviderSwitchOutcomeError } from "./provider-switch-outcome";

const staged = {
  provider: "claude" as const,
  model: null,
  modeId: null,
  thinkingOptionId: null,
  providerOptions: {},
};
const snapshot = { id: "agent", provider: "claude" } as unknown as AgentSnapshotPayload;

function fixture() {
  const client = {
    getLastServerInfoMessage: vi.fn(() => ({ features: { imperativeProviderSwitch: true } })),
    listAgentQueue: vi.fn(async () => ({ items: [] as unknown[] })),
    switchAgentProvider: vi.fn(async () => ({ agent: snapshot })),
    sendAgentMessage: vi.fn(async () => ({})),
    switchAgentProviderAndSendLegacy: vi.fn(async () => ({})),
  };
  const submission = { begin: vi.fn(), accept: vi.fn(), reject: vi.fn() };
  const committed = vi.fn(async (_agent: AgentSnapshotPayload | undefined) => {});
  let blocked = false;
  const input = {
    client: client as unknown as ComposerSendClient,
    agentId: "agent",
    text: "frozen prompt",
    attachments: [],
    preparedPayload: { images: [], imageData: [], attachments: [] },
    uploadImages: async () => [],
    submission: submission as unknown as MessageSubmissionWriter,
    clientMessageId: "occurrence-1",
    stagedProviderSwitch: staged,
    onProviderSwitchCommitted: committed,
    assertAdmission: () => {
      if (blocked) throw new ComposerSubmissionBlockedError();
    },
  };
  return {
    client,
    submission,
    committed,
    input,
    block: () => {
      blocked = true;
    },
  };
}

function disconnected(outcome: "unknown" | "not-written") {
  return new DaemonConnectionError("disconnected", "DAEMON_CONNECTION_LOST", { outcome });
}

describe("provider switch submission outcome", () => {
  it("rechecks after queue read and performs no write if blocked", async () => {
    const f = fixture();
    const gate = Promise.withResolvers<{ items: unknown[] }>();
    f.client.listAgentQueue.mockImplementationOnce(() => gate.promise);
    const pending = dispatchComposerAgentMessage(f.input).catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.client.listAgentQueue).toHaveBeenCalled());
    f.block();
    gate.resolve({ items: [] });
    expect(await pending).toBeInstanceOf(ComposerSubmissionBlockedError);
    expect(f.client.switchAgentProvider).not.toHaveBeenCalled();
    expect(f.client.sendAgentMessage).not.toHaveBeenCalled();
  });

  it.each(["blocked", "callback", "disconnected"] as const)(
    "retains the observed switch when %s prevents the prompt",
    async (failure) => {
      const f = fixture();
      if (failure === "blocked") f.committed.mockImplementationOnce(async () => f.block());
      if (failure === "callback") f.committed.mockRejectedValueOnce(new Error("settlement failed"));
      if (failure === "disconnected")
        f.client.sendAgentMessage.mockRejectedValueOnce(disconnected("not-written"));
      const result = await dispatchComposerAgentMessage(f.input).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(ComposerProviderSwitchOutcomeError);
      expect(result).toMatchObject({ promptOutcome: "known-unsent" });
      expect(f.committed).toHaveBeenCalledWith(snapshot);
      expect(f.submission.accept).not.toHaveBeenCalled();
      expect(f.client.sendAgentMessage).toHaveBeenCalledTimes(failure === "disconnected" ? 1 : 0);
    },
  );

  it("retains an uncertain switch without sending or retrying", async () => {
    const f = fixture();
    const cause = disconnected("unknown");
    f.client.switchAgentProvider.mockRejectedValueOnce(cause);
    const result = await dispatchComposerAgentMessage(f.input).catch((error: unknown) => error);
    expect(result).toMatchObject({ promptOutcome: "known-unsent", cause });
    expect(f.client.switchAgentProvider).toHaveBeenCalledTimes(1);
    expect(f.client.sendAgentMessage).not.toHaveBeenCalled();
  });

  it("keeps the ordinary pre-write error when the switch was not written", async () => {
    const f = fixture();
    const cause = disconnected("not-written");
    f.client.switchAgentProvider.mockRejectedValueOnce(cause);
    expect(await dispatchComposerAgentMessage(f.input).catch((error: unknown) => error)).toBe(
      cause,
    );
    expect(f.client.sendAgentMessage).not.toHaveBeenCalled();
  });

  it("queues the switch with the same message identity when other messages are waiting", async () => {
    const f = fixture();
    f.client.listAgentQueue.mockResolvedValueOnce({ items: [{}] });
    await dispatchComposerAgentMessage(f.input);
    expect(f.client.switchAgentProvider).not.toHaveBeenCalled();
    expect(f.client.sendAgentMessage).toHaveBeenCalledWith(
      "agent",
      "frozen prompt",
      expect.objectContaining({
        messageId: "occurrence-1",
        activeTurnBehavior: "queue",
        providerSwitch: staged,
      }),
    );
  });

  it("publishes an observed snapshot carried by a switch error", async () => {
    const f = fixture();
    const cause = new AgentProviderSwitchError("switch failed", snapshot);
    f.client.switchAgentProvider.mockRejectedValueOnce(cause);
    const result = await dispatchComposerAgentMessage(f.input).catch((error: unknown) => error);
    expect(result).toMatchObject({ promptOutcome: "known-unsent", cause });
    expect(f.committed).toHaveBeenCalledWith(snapshot);
    expect(f.client.sendAgentMessage).not.toHaveBeenCalled();
  });

  it("retains the same occurrence when the send outcome is unknown", async () => {
    const f = fixture();
    const cause = disconnected("unknown");
    f.client.sendAgentMessage.mockRejectedValueOnce(cause);
    const result = await dispatchComposerAgentMessage(f.input).catch((error: unknown) => error);
    expect(result).toMatchObject({ promptOutcome: "unknown", cause });
    expect(f.client.sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(f.client.sendAgentMessage).toHaveBeenCalledWith(
      "agent",
      "frozen prompt",
      expect.objectContaining({ messageId: "occurrence-1" }),
    );
  });
});
