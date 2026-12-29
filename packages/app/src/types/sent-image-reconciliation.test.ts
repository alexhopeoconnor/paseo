import { describe, expect, it } from "vitest";
import {
  applyStreamEvent,
  createUserMessage,
  handoffCreatedAgentUserMessageToStream,
  type UserMessageItem,
} from "./stream";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";

const local = createUserMessage({
  clientMessageId: "submitted-message",
  text: "exact submitted text",
  timestamp: new Date(1),
  images: [
    {
      id: "draft-image",
      storageType: "web-indexeddb",
      storageKey: "draft-image",
      mimeType: "image/png",
      createdAt: 1,
    },
  ],
  attachments: [{ type: "text", mimeType: "text/plain", text: "exact pasted text" }],
});
const uploaded = {
  id: "host-image",
  path: "/uploads/image.png",
  mimeType: "image/png",
  fileName: "image.png",
  size: 4,
};
const event = {
  type: "timeline",
  provider: "codex",
  turnId: "host-turn",
  item: {
    type: "user_message",
    messageId: "provider-message",
    clientMessageId: local.clientMessageId,
    text: "host text",
    images: [uploaded],
  },
} satisfies AgentStreamEventPayload;

describe("sent image reconciliation", () => {
  for (const source of ["live", "canonical"] as const) {
    for (const location of ["tail", "head"] as const) {
      it(`adopts durable images on ${source} acknowledgement of a ${location} row`, () => {
        const result = applyStreamEvent({
          tail: location === "tail" ? [local] : [],
          head: location === "head" ? [local] : [],
          event,
          source,
          timestamp: new Date(2),
        });
        const rows = [...result.tail, ...result.head];
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: local.id,
          text: local.text,
          timestamp: local.timestamp,
          attachments: local.attachments,
          images: [{ ...uploaded, storageType: "daemon-upload" }],
        });
      });
    }
  }

  it("preserves local images when an older host omits uploaded images", () => {
    const result = applyStreamEvent({
      tail: [local],
      head: [],
      event: { ...event, item: { ...event.item, images: undefined } },
      timestamp: new Date(2),
    });
    expect((result.tail[0] as UserMessageItem).images).toBe(local.images);
  });

  it("retains canonical author and submitted text attachments alongside the host image", () => {
    const author = { accountId: "account-1", label: "Alex" };
    const result = applyStreamEvent({
      tail: [local],
      head: [],
      event: { ...event, item: { ...event.item, author } },
      timestamp: new Date(2),
      source: "canonical",
    });
    expect(result.tail).toHaveLength(1);
    expect(result.tail[0]).toMatchObject({
      author,
      attachments: local.attachments,
      images: [{ ...uploaded, storageType: "daemon-upload" }],
    });
  });

  it("does not replace a host image with the local image during creation handoff", () => {
    const canonical = applyStreamEvent({ tail: [], head: [], event, timestamp: new Date(2) });
    const result = handoffCreatedAgentUserMessageToStream({
      tail: canonical.tail,
      head: [],
      message: local,
    });
    expect(result.tail).toHaveLength(1);
    expect(result.tail[0]).toMatchObject({
      text: local.text,
      attachments: local.attachments,
      images: [{ ...uploaded, storageType: "daemon-upload" }],
    });
  });

  it("does not graft another occurrence's image onto identical submitted text", () => {
    const result = applyStreamEvent({
      tail: [local],
      head: [],
      event: {
        ...event,
        item: { ...event.item, clientMessageId: "another-message", text: local.text },
      },
      timestamp: new Date(2),
    });
    expect(result.tail).toHaveLength(2);
    expect(result.tail[0]).toBe(local);
  });
});
