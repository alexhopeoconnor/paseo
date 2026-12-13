import { describe, expect, it } from "vitest";
import { buildAgentPrompt, renderPromptAttachmentAsText } from "./prompt-attachments.js";

const exactLargeText = "\uFEFF" + "😀界".repeat(64_000) + "\r\nTAIL-9f3a-\u{1F680}\r\n";

describe("large pasted-text prompt attachments", () => {
  it("keeps the exact UTF-8 text and unique tail at the provider-facing boundary", () => {
    const attachment = {
      type: "text" as const,
      mimeType: "text/plain" as const,
      title: "Pasted text",
      text: exactLargeText,
    };

    expect(renderPromptAttachmentAsText(attachment)).toBe(exactLargeText);

    const prompt = buildAgentPrompt("", undefined, [attachment]);
    expect(prompt).toEqual([attachment]);
    const textBlock = Array.isArray(prompt) ? prompt.find((block) => block.type === "text") : null;
    expect(textBlock).toMatchObject({ type: "text", text: exactLargeText });
    expect(
      new TextEncoder().encode(textBlock && "text" in textBlock ? textBlock.text : ""),
    ).toEqual(new TextEncoder().encode(exactLargeText));
    expect(textBlock && "text" in textBlock && textBlock.text.endsWith("TAIL-9f3a-🚀\r\n")).toBe(
      true,
    );
  });
});
