import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AttachmentStore } from "@/attachments/types";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { classifyClipboardPaste, PASTED_TEXT_CODE_POINT_THRESHOLD } from "./clipboard-classifier";
import { persistPastedTextAttachment, readPastedTextAttachment } from "./pasted-text-attachment";
import { prepareComposerSendPayload } from "./attachments/submit";
import {
  dispatchComposerAgentMessage,
  enqueueComposerAgentMessage,
  type ComposerSendClient,
  type MessageSubmissionWriter,
} from "./actions";

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function createStore(): AttachmentStore {
  const values = new Map<string, Uint8Array>();
  let sequence = 0;
  return {
    storageType: "web-indexeddb",
    async save(input) {
      if (input.source.kind !== "bytes") throw new Error("Expected bytes");
      sequence += 1;
      const id = input.id ?? `text-${sequence}`;
      values.set(id, input.source.bytes);
      return {
        id,
        mimeType: input.mimeType ?? "text/plain",
        storageType: "web-indexeddb",
        storageKey: id,
        fileName: input.fileName ?? null,
        byteSize: input.source.bytes.byteLength,
        createdAt: 1,
      };
    },
    async encodeBase64({ attachment }) {
      const bytes = values.get(attachment.storageKey);
      if (!bytes) throw new Error("Missing bytes");
      return encodeBase64(bytes);
    },
    async readBytes({ attachment }) {
      const bytes = values.get(attachment.storageKey);
      if (!bytes) throw new Error("Missing bytes");
      return bytes;
    },
    async resolvePreviewUrl() {
      throw new Error("not used");
    },
    async delete() {},
    async garbageCollect() {},
  };
}

const noopSubmission: MessageSubmissionWriter = {
  begin: () => undefined,
  accept: () => undefined,
  reject: () => "accepted",
};

function createClient(overrides: { rejection?: Error } = {}) {
  const calls: Array<{
    text: string;
    options: Parameters<ComposerSendClient["sendAgentMessage"]>[2];
  }> = [];
  const client: ComposerSendClient = {
    isRelayed: false,
    getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
    async listAgentQueue() {
      return { items: [] };
    },
    async switchAgentProvider() {
      throw new Error("Unexpected provider switch");
    },
    async switchAgentProviderAndSendLegacy() {
      throw new Error("Unexpected provider switch");
    },
    async sendAgentMessage(_agentId, text, options) {
      calls.push({ text, options });
      if (overrides.rejection) throw overrides.rejection;
    },
    async uploadFile() {
      return { requestId: "upload", file: null, error: "not used" };
    },
  };
  return { ...client, calls };
}

beforeEach(() => {
  __setAttachmentStoreForTests(createStore());
});

afterEach(() => {
  __setAttachmentStoreForTests(null);
});

describe("large pasted text submission", () => {
  const exactLargeText =
    "\uFEFF" + "😀界".repeat(PASTED_TEXT_CODE_POINT_THRESHOLD * 8) + "\r\nTAIL-9f3a-\u{1F680}\r\n";

  async function createLargePaste() {
    const attachment = await persistPastedTextAttachment({
      text: exactLargeText,
      codePointCount: Array.from(exactLargeText).length,
      logicalLineCount: exactLargeText.split(/\r\n|[\r\n]/u).length,
    });
    return attachment;
  }

  it("keeps the exact UTF-8 bytes and unique tail through persistence and the wire payload", async () => {
    const attachment = await createLargePaste();

    await expect(readPastedTextAttachment(attachment)).resolves.toBe(exactLargeText);

    const payload = await prepareComposerSendPayload({
      attachments: [attachment],
      encodeImages: async () => [],
    });
    expect(payload.attachments).toHaveLength(1);
    const wire = payload.attachments[0] as { type: string; text?: string };
    expect(wire.type).toBe("text");
    const wireText = wire.text;
    if (typeof wireText !== "string") throw new Error("Expected a text attachment payload");
    expect(wireText).toBe(exactLargeText);
    expect(wireText.endsWith("TAIL-9f3a-🚀\r\n")).toBe(true);
    expect(new TextEncoder().encode(wireText)).toEqual(new TextEncoder().encode(exactLargeText));
  });

  it("sends the same exact attachment on immediate and active-turn queued paths", async () => {
    const attachment = await createLargePaste();

    const immediateClient = createClient();
    await dispatchComposerAgentMessage({
      client: immediateClient,
      agentId: "agent",
      text: "",
      attachments: [attachment],
      uploadImages: async () => [],
      submission: noopSubmission,
    });
    expect(immediateClient.calls).toHaveLength(1);
    expect(immediateClient.calls[0]?.text).toBe("");
    expect(immediateClient.calls[0]?.options.activeTurnBehavior).toBeUndefined();
    expect(immediateClient.calls[0]?.options.attachments).toEqual([
      expect.objectContaining({ type: "text", text: exactLargeText }),
    ]);

    const queuedClient = createClient();
    await enqueueComposerAgentMessage({
      client: queuedClient,
      agentId: "agent",
      text: "",
      attachments: [attachment],
      uploadImages: async () => [],
    });
    expect(queuedClient.calls).toHaveLength(1);
    expect(queuedClient.calls[0]?.options.activeTurnBehavior).toBe("queue");
    expect(queuedClient.calls[0]?.options.attachments).toEqual([
      expect.objectContaining({ type: "text", text: exactLargeText }),
    ]);
  });

  it("does not replay the attachment when the transport rejects the attempt", async () => {
    const attachment = await createLargePaste();
    const rejection = new Error("Host rejected prompt");
    const client = createClient({ rejection });

    await expect(
      dispatchComposerAgentMessage({
        client,
        agentId: "agent",
        text: "",
        attachments: [attachment],
        uploadImages: async () => [],
        submission: noopSubmission,
      }),
    ).rejects.toBe(rejection);

    expect(client.calls).toHaveLength(1);
    await expect(readPastedTextAttachment(attachment)).resolves.toBe(exactLargeText);
  });

  it("keeps two 31,401-character plans distinct when only the final 36 characters differ", async () => {
    const prefix = "x".repeat(31_365);
    const firstText = `${prefix}${"A".repeat(36)}`;
    const secondText = `${prefix}${"B".repeat(36)}`;
    expect(firstText).toHaveLength(31_401);
    expect(secondText).toHaveLength(31_401);
    expect(firstText.slice(-36)).not.toBe(secondText.slice(-36));

    const first = await persistPastedTextAttachment({
      text: firstText,
      codePointCount: firstText.length,
      logicalLineCount: 1,
    });
    const second = await persistPastedTextAttachment({
      text: secondText,
      codePointCount: secondText.length,
      logicalLineCount: 1,
    });
    expect(first.metadata.id).not.toBe(second.metadata.id);
    await expect(readPastedTextAttachment(first)).resolves.toBe(firstText);
    await expect(readPastedTextAttachment(second)).resolves.toBe(secondText);

    const payload = await prepareComposerSendPayload({
      attachments: [first, second],
      encodeImages: async () => [],
    });
    expect(payload.attachments).toHaveLength(2);
    const [firstWire, secondWire] = payload.attachments;
    if (firstWire?.type !== "text" || secondWire?.type !== "text") {
      throw new Error("Expected two text attachment payloads");
    }
    expect(firstWire.text).toBe(firstText);
    expect(secondWire.text).toBe(secondText);
    expect(firstWire.text.slice(-36)).not.toBe(secondWire.text.slice(-36));
  });

  it("distinguishes short inline text from the durable attachment conversion", () => {
    const short = classifyClipboardPaste({ getData: () => "short inline text" });
    expect(short.shouldCreatePastedTextAttachment).toBe(false);

    const long = classifyClipboardPaste({
      getData: () => "x".repeat(PASTED_TEXT_CODE_POINT_THRESHOLD) + "TAIL-9f3a",
    });
    expect(long.shouldCreatePastedTextAttachment).toBe(true);
    expect(long.text.endsWith("TAIL-9f3a")).toBe(true);
  });
});
