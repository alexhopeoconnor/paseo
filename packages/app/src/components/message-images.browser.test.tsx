import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SafeAreaProvider } from "react-native-safe-area-context";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { WindowLayoutProvider } from "@/window-layout";
import { persistAttachmentFromBlob } from "@/attachments/service";
import { getAttachmentStore } from "@/attachments/store";
import { applyStreamEvent, createUserMessage, type UserMessageItem } from "@/types/stream";
import { i18n } from "@/i18n/i18next";
import { createStaticMeasuredWidthReader } from "@/hooks/use-measured-width";
import { CompactMessageAttachments } from "./message-attachments";

const ROOM = createStaticMeasuredWidthReader(600);
let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function fixture() {
  const canvas = new OffscreenCanvas(80, 60);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.fillStyle = "#3a7";
  context.fillRect(0, 0, 80, 60);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const metadata = await persistAttachmentFromBlob({ blob, fileName: "image.png" });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const id = crypto.randomUUID();
  const local = createUserMessage({
    clientMessageId: id,
    text: "image",
    images: [metadata],
    timestamp: new Date(1),
  });
  const event = {
    type: "timeline",
    provider: "codex",
    turnId: `turn-${id}`,
    item: {
      type: "user_message",
      text: "image",
      clientMessageId: id,
      messageId: `provider-${id}`,
      images: [
        {
          id: `uploaded-${id}`,
          path: `/uploads/${id}.png`,
          fileName: "image.png",
          mimeType: "image/png",
          size: bytes.length,
        },
      ],
    },
  } satisfies AgentStreamEventPayload;
  const readFile = vi.fn(async () => ({ bytes, mime: "image/png" }));
  return { metadata, local, event, readFile, client: { readFile } as unknown as DaemonClient };
}

async function render(message: UserMessageItem, client: DaemonClient) {
  await act(async () =>
    root.render(
      <CoreRegistriesProvider>
        <SafeAreaProvider>
          <WindowLayoutProvider>
            <CompactMessageAttachments
              images={message.images ?? []}
              attachments={message.attachments ?? []}
              client={client}
              serverId="preview-test-host"
              room={ROOM}
            />
          </WindowLayoutProvider>
        </SafeAreaProvider>
      </CoreRegistriesProvider>,
    ),
  );
}

async function openImage() {
  const selector = `[aria-label="${i18n.t("composer.attachments.openImage")}"]`;
  await vi.waitFor(() =>
    expect(container.querySelector(selector)?.getAttribute("aria-disabled")).not.toBe("true"),
  );
  const chip = container.querySelector<HTMLElement>(selector);
  expect(chip).not.toBeNull();
  await act(async () => chip!.click());
  await expect
    .poll(() => {
      if (document.body.textContent?.includes("Couldn't load image")) return "failed";
      const rect = document
        .querySelector('[data-testid="attachment-lightbox-image"]')
        ?.getBoundingClientRect();
      return rect && rect.width > 0 && rect.height > 0 ? "ready" : "loading";
    })
    .toBe("ready");
}

for (const source of ["live", "canonical"] as const) {
  it(`opens a ${source} acknowledged image after its draft blob is gone without refreshing`, async () => {
    const input = await fixture();
    await render(input.local, input.client);
    // Another tab's attachment cleanup cannot see this tab's in-memory timeline.
    // Remove only this fixture's draft bytes; the acknowledged host copy still exists.
    await (await getAttachmentStore()).delete({ attachment: input.metadata });
    const result = applyStreamEvent({
      tail: [input.local],
      head: [],
      event: input.event,
      timestamp: new Date(2),
      source,
    });
    await render(result.tail[0] as UserMessageItem, input.client);
    await openImage();
    expect(input.readFile).toHaveBeenCalledTimes(1);
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="attachment-lightbox-backdrop"]')!.click(),
    );
    await openImage();
    expect(input.readFile).toHaveBeenCalledTimes(1);
  });
}

it("opens the same host image from freshly loaded history", async () => {
  const input = await fixture();
  await (await getAttachmentStore()).delete({ attachment: input.metadata });
  const result = applyStreamEvent({
    tail: [],
    head: [],
    event: input.event,
    timestamp: new Date(2),
    source: "canonical",
  });
  await render(result.tail[0] as UserMessageItem, input.client);
  await openImage();
  expect(input.readFile).toHaveBeenCalledTimes(1);
});
