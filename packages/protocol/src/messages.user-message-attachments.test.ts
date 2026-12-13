import { describe, expect, test } from "vitest";

import { AgentTimelineItemPayloadSchema, TimelineTextAttachmentSchema } from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

const PASTED_TEXT_ATTACHMENT = {
  type: "text",
  mimeType: "text/plain",
  title: "Pasted text",
  text: "const answer = 42;\n".repeat(8),
} as const;

function hubStreamEnvelope(item: unknown): unknown {
  return {
    type: "session",
    message: {
      type: "hub.execution.agent.stream",
      payload: {
        executionId: "exec-1",
        agentId: "agent-1",
        event: { type: "timeline", provider: "codex", item },
      },
    },
  };
}

describe("user_message timeline payload attachments", () => {
  test("parses a canonical row that carries pasted text attachments", () => {
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "user_message",
      text: "Please review the module",
      clientMessageId: "cm-1",
      attachments: [PASTED_TEXT_ATTACHMENT],
    });
    expect(parsed).toMatchObject({
      type: "user_message",
      text: "Please review the module",
      clientMessageId: "cm-1",
      attachments: [{ type: "text", title: "Pasted text", text: PASTED_TEXT_ATTACHMENT.text }],
    });
  });

  test("keeps the chat_history context kind on retained text attachments", () => {
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "user_message",
      text: "Continue",
      clientMessageId: "cm-2",
      attachments: [{ ...PASTED_TEXT_ATTACHMENT, contextKind: "chat_history" }],
    });
    expect(parsed.type === "user_message" && parsed.attachments?.[0]).toMatchObject({
      contextKind: "chat_history",
    });
  });

  test("preserves the display metadata on a text attachment from an external resource", () => {
    const externalResource = {
      provider: "example",
      providerLabel: "Example",
      resourceType: "issue",
      id: "issue-1",
      identifier: "EX-1",
      title: "Example issue",
      url: "https://example.org/issues/1",
    };
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "user_message",
      text: "",
      attachments: [{ ...PASTED_TEXT_ATTACHMENT, externalResource }],
    });
    expect(parsed).toMatchObject({ attachments: [{ externalResource }] });
  });

  test("omits the field for rows recorded before the field existed", () => {
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "user_message",
      text: "Older row",
      clientMessageId: "cm-3",
    });
    expect(parsed.type === "user_message" && parsed.attachments).toBeUndefined();
  });

  test("the wire member schema is pure and rejects foreign tags and incomplete known entries", () => {
    expect(
      TimelineTextAttachmentSchema.safeParse({ type: "timeline_text_v2", body: "future" }).success,
    ).toBe(false);
    expect(() =>
      TimelineTextAttachmentSchema.parse({ type: "text", mimeType: "text/plain" }),
    ).toThrow();
    expect(TimelineTextAttachmentSchema.safeParse(PASTED_TEXT_ATTACHMENT).success).toBe(true);
  });

  test("a fully valid envelope validates end to end with nothing skipped", () => {
    const envelope = hubStreamEnvelope({
      type: "user_message",
      text: "Please review the module",
      clientMessageId: "cm-1",
      attachments: [PASTED_TEXT_ATTACHMENT],
    });
    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
      skipped: [],
    });
  });

  test("the boundary rejects the message when an attachment entry is foreign to this reader", () => {
    expect(
      validateWSOutboundMessage(
        hubStreamEnvelope({
          type: "user_message",
          text: "Mixed row",
          clientMessageId: "cm-4",
          attachments: [{ type: "timeline_text_v2", body: "future" }, PASTED_TEXT_ATTACHMENT],
        }),
      ).success,
    ).toBe(false);
  });

  test("rejects incomplete known attachments at the full envelope boundary", () => {
    const result = validateWSOutboundMessage(
      hubStreamEnvelope({
        type: "user_message",
        text: "Broken row",
        attachments: [{ type: "text", mimeType: "text/plain" }],
      }),
    );
    expect(result.success).toBe(false);
  });
});
