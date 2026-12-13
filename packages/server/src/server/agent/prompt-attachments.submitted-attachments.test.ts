import { describe, expect, test } from "vitest";

import type { AgentAttachment, AgentPromptContentBlock } from "./agent-sdk-types.js";
import { promptTextAttachments, resolveRowAttachments } from "./prompt-attachments.js";

const PASTED_TEXT_ATTACHMENT = {
  type: "text",
  mimeType: "text/plain",
  title: "Pasted text",
  text: "note body\n".repeat(4),
} as const;

const CHAT_HISTORY_ATTACHMENT = {
  type: "text",
  mimeType: "text/plain",
  contextKind: "chat_history",
  text: "earlier conversation",
} as const;

describe("promptTextAttachments", () => {
  test("a plain string prompt carries no display attachments", () => {
    expect(promptTextAttachments("Just the typed note")).toEqual([]);
  });

  test("keeps structured text attachments in prompt order and skips other blocks", () => {
    const prompt: AgentPromptContentBlock[] = [
      { type: "text", text: "Please review the module" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
      PASTED_TEXT_ATTACHMENT,
      CHAT_HISTORY_ATTACHMENT,
      {
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge: "github",
        number: 7,
        title: "Change request",
        url: "https://example.test/pr/7",
      },
    ];
    expect(promptTextAttachments(prompt)).toEqual([
      PASTED_TEXT_ATTACHMENT,
      CHAT_HISTORY_ATTACHMENT,
    ]);
  });

  test("an empty prompt block list carries no display attachments", () => {
    expect(promptTextAttachments([])).toEqual([]);
  });

  test("a flattened marked batch prompt carries no structured attachments", () => {
    // envelopeMessage renders textual attachments into the marked provider text and keeps
    // only image blocks, so a queued batch prompt no longer holds structured text.
    const flattened: AgentPromptContentBlock[] = [
      {
        type: "text",
        text: '<paseo-agent-message id="m1">note\nPasted text attachment:</paseo-agent-message>',
      },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ];
    expect(promptTextAttachments(flattened)).toEqual([]);
  });
});

describe("resolveRowAttachments", () => {
  const PASTE: AgentAttachment = {
    type: "text",
    mimeType: "text/plain",
    title: "Pasted text",
    text: "paste body",
  };
  const OTHER_PASTE: AgentAttachment = {
    type: "text",
    mimeType: "text/plain",
    title: "Pasted text",
    text: "other body",
  };

  test("without a map, a single projected row keeps the structured seed", () => {
    expect(
      resolveRowAttachments({
        rowClientMessageId: "cm-1",
        promptAttachments: [PASTE],
        perMessageAttachments: undefined,
        projectedRowCount: 1,
      }),
    ).toEqual([PASTE]);
  });

  test("without a map, a multi-row projection never copies the seed across rows", () => {
    for (const rowClientMessageId of ["cm-1", "cm-2", undefined]) {
      expect(
        resolveRowAttachments({
          rowClientMessageId,
          promptAttachments: [PASTE],
          perMessageAttachments: undefined,
          projectedRowCount: 2,
        }),
      ).toBeUndefined();
    }
  });

  test("with a map, each row gets only its own message's paste", () => {
    const perMessageAttachments = new Map([
      ["cm-1", [PASTE] as const],
      ["cm-2", [OTHER_PASTE] as const],
    ]);
    expect(
      resolveRowAttachments({
        rowClientMessageId: "cm-2",
        promptAttachments: [PASTE, OTHER_PASTE],
        perMessageAttachments,
        projectedRowCount: 2,
      }),
    ).toEqual([OTHER_PASTE]);
    expect(
      resolveRowAttachments({
        rowClientMessageId: "cm-3",
        promptAttachments: [PASTE],
        perMessageAttachments,
        projectedRowCount: 2,
      }),
    ).toBeUndefined();
    expect(
      resolveRowAttachments({
        rowClientMessageId: undefined,
        promptAttachments: [PASTE],
        perMessageAttachments,
        projectedRowCount: 1,
      }),
    ).toBeUndefined();
  });

  test("a per-message map wins over the flattened prompt seed", () => {
    expect(
      resolveRowAttachments({
        rowClientMessageId: "cm-1",
        promptAttachments: [],
        perMessageAttachments: new Map([["cm-1", [PASTE] as const]]),
        projectedRowCount: 1,
      }),
    ).toEqual([PASTE]);
  });
});
