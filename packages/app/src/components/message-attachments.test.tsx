/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { AttachmentEntry } from "@/components/compact-attachments/types";
import { createStaticMeasuredWidthReader } from "@/hooks/use-measured-width";

const room = createStaticMeasuredWidthReader(240);

const fixture = vi.hoisted(() => ({ entries: [] as AttachmentEntry[] }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/attachments/use-daemon-uploaded-image", () => ({ useDaemonUploadedImages: () => [] }));
vi.mock("@/components/compact-attachments", () => ({
  CompactAttachments: ({ entries }: { entries: AttachmentEntry[] }) => {
    fixture.entries = entries;
    return (
      <div>
        {entries.map((entry) => (
          <button
            key={entry.key}
            type="button"
            aria-label={entry.openLabel}
            onClick={entry.open?.type === "call" ? entry.open.run : undefined}
          >
            {entry.title}
          </button>
        ))}
      </div>
    );
  },
}));
vi.mock("@/composer/pasted-text-sheet", () => ({
  PastedTextSheet: ({
    target,
    onClose,
  }: {
    target: { kind: string; title: string; text: string } | null;
    onClose: () => void;
  }) =>
    target ? (
      <div data-testid="inspector" data-kind={target.kind}>
        <h2>{target.title}</h2>
        <pre>{target.text}</pre>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    ) : null,
}));

import { CompactMessageAttachments } from "./message-attachments";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("compact sent text inspection", () => {
  it("opens the exact immutable text in a read-only inspector and keeps removal unavailable", async () => {
    const text = "\uFEFF  First line\n\nsecond 🧪 line\t  ";
    const attachment: AgentAttachment = {
      type: "text",
      mimeType: "text/plain",
      text,
      title: "Pasted text",
    };
    await act(async () =>
      root.render(<CompactMessageAttachments images={[]} attachments={[attachment]} room={room} />),
    );
    const entry = fixture.entries[0];
    expect(entry.onRemove).toBeNull();
    expect(entry.openLabel).toContain(`${Array.from(text).length} characters`);
    expect(entry.detail).toBe("First line");
    await act(async () => container.querySelector("button")!.click());
    expect(container.querySelector("[data-testid=inspector]")?.getAttribute("data-kind")).toBe(
      "read_only",
    );
    expect(container.querySelector("pre")?.textContent).toBe(text);
    const closeButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Close",
    );
    await act(async () => closeButton!.click());
    expect(container.querySelector("[data-testid=inspector]")).toBeNull();
  });

  it("does not use chat-history protocol markup as the collapsed snippet", async () => {
    const text = "<conversation_history>\nprivate fixture content\n</conversation_history>";
    const attachment: AgentAttachment = {
      type: "text",
      mimeType: "text/plain",
      text,
      title: "History",
      contextKind: "chat_history",
    };
    await act(async () =>
      root.render(<CompactMessageAttachments images={[]} attachments={[attachment]} room={room} />),
    );
    expect(fixture.entries[0].detail).not.toContain("<conversation_history>");
    expect(fixture.entries[0].onRemove).toBeNull();
    await act(async () => container.querySelector("button")!.click());
    expect(container.querySelector("pre")?.textContent).toBe(text);
  });
});
