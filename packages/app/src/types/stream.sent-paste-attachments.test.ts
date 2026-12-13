import { describe, expect, test } from "vitest";

import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  applyStreamEvent,
  createUserMessage,
  hydrateStreamState,
  upsertUserMessageAcrossStream,
} from "./stream.js";

const PASTED_TEXT: AgentAttachment = {
  type: "text",
  mimeType: "text/plain",
  title: "Pasted text",
  text: "const answer = 42;\n".repeat(8),
};

const NOTE = "Please review the module";

type UserMessageTimelineItem = Extract<AgentTimelineItem, { type: "user_message" }>;

function canonicalEvent(overrides: Partial<UserMessageTimelineItem> = {}): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "codex",
    turnId: "turn-1",
    item: {
      type: "user_message",
      text: NOTE,
      clientMessageId: "cm-1",
      ...overrides,
    },
  };
}

function optimisticTail(): ReturnType<typeof upsertUserMessageAcrossStream>["tail"] {
  return upsertUserMessageAcrossStream({
    tail: [],
    head: [],
    message: createUserMessage({
      clientMessageId: "cm-1",
      text: NOTE,
      timestamp: new Date(0),
      attachments: [PASTED_TEXT],
    }),
    insert: "tail",
    presentation: "existing",
  }).tail;
}

describe("sent pasted-text attachments in the stream", () => {
  test("a canonical row that carries the paste keeps it on the row", () => {
    const rows = hydrateStreamState([
      { event: canonicalEvent({ attachments: [PASTED_TEXT] }), timestamp: new Date(0) },
    ]);
    const row = rows.at(-1);
    expect(row?.kind).toBe("user_message");
    expect(row?.kind === "user_message" && row.text).toBe(NOTE);
    expect(row?.kind === "user_message" && row.attachments).toEqual([PASTED_TEXT]);
  });

  test("an old-daemon canonical row without the field still produces the row", () => {
    const rows = hydrateStreamState([{ event: canonicalEvent(), timestamp: new Date(0) }]);
    const row = rows.at(-1);
    expect(row?.kind).toBe("user_message");
    expect(row?.kind === "user_message" && row.attachments).toBeUndefined();
  });

  test("canonical replacement falls back to the submitted text attachments", () => {
    const replaced = upsertUserMessageAcrossStream({
      tail: optimisticTail(),
      head: [],
      message: createUserMessage({
        clientMessageId: "cm-1",
        text: NOTE,
        timestamp: new Date(1),
      }),
      insert: "tail",
      presentation: "incoming",
    });
    const row = replaced.tail.at(-1);
    expect(row?.kind).toBe("user_message");
    expect(row?.kind === "user_message" && row.text).toBe(NOTE);
    expect(row?.kind === "user_message" && row.attachments).toEqual([PASTED_TEXT]);
  });

  test("legacy or provider-backed attachment data is normalized before the row is built", () => {
    const rows = hydrateStreamState([
      {
        event: canonicalEvent({
          attachments: [
            PASTED_TEXT,
            // Simulates data from a source that bypassed wire validation.
            { type: "text", mimeType: "text/plain" },
          ] as never,
        }),
        timestamp: new Date(0),
      },
    ]);
    const row = rows.at(-1);
    expect(row?.kind).toBe("user_message");
    expect(row?.kind === "user_message" && row.attachments).toEqual([PASTED_TEXT]);
  });

  test("a canonical event matched to the optimistic row preserves the submitted paste", () => {
    const applied = applyStreamEvent({
      tail: optimisticTail(),
      head: [],
      event: canonicalEvent({ text: NOTE }),
      timestamp: new Date(1),
      source: "canonical",
    });
    const row = applied.tail.at(-1);
    expect(row?.kind).toBe("user_message");
    expect(row?.kind === "user_message" && row.attachments).toEqual([PASTED_TEXT]);
  });
});
