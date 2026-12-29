import { describe, expect, it, vi } from "vitest";
import { handlePromptClipboardPaste, type WebClipboardPasteEvent } from "./input";

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: vi.fn(), copied: vi.fn(), error: vi.fn() }),
}));

describe("MessageInput web clipboard surface", () => {
  it("delivers an offline long-text paste and the editor snapshot to the local persistence owner", () => {
    const received: WebClipboardPasteEvent[] = [];
    const pastedText = "😀".repeat(8_000);
    const result = handlePromptClipboardPaste({
      paste: {
        text: pastedText,
        html: '<a href="https://example.com/ignored">ignored</a>',
        files: [],
      },
      inputSnapshot: { text: "before ", selection: { start: 7, end: 7 } },
      isConnected: false,
      onWebPaste: (paste) => received.push(paste),
    });
    expect(result).toBeNull();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      isConnected: false,
      paste: { text: pastedText, codePointCount: 8_000, shouldCreatePastedTextAttachment: true },
      inputSnapshot: { text: "before ", selection: { start: 7, end: 7 } },
    });
  });

  it("keeps short linked HTML on the rich-text editor's undoable paste path", () => {
    const received: WebClipboardPasteEvent[] = [];
    const result = handlePromptClipboardPaste({
      paste: {
        text: "external ticket",
        html: '<a href="https://example.com/ticket">external ticket</a>',
        files: [],
      },
      inputSnapshot: { text: "", selection: { start: 0, end: 0 } },
      isConnected: true,
      onWebPaste: (paste) => received.push(paste),
    });
    expect(received).toEqual([]);
    expect(result).toBe("[external ticket](https://example.com/ticket)");
  });

  it("retains an item MIME hint and short text without duplicating the file", () => {
    const file = new File(["image"], "unnamed", { type: "" });
    const received: WebClipboardPasteEvent[] = [];
    const result = handlePromptClipboardPaste({
      paste: {
        text: "caption",
        html: null,
        files: [
          { kind: "blob", file, mimeType: "image/png" },
          { kind: "blob", file, mimeType: "image/png" },
        ],
      },
      inputSnapshot: { text: "", selection: { start: 0, end: 0 } },
      isConnected: false,
      onWebPaste: (paste) => received.push(paste),
    });
    expect(result).toBe("caption");
    expect(received[0]?.paste.imageFiles).toEqual([{ file, mimeType: "image/png" }]);
  });
});
