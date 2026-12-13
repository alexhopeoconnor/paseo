/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/rewind", () => ({
  isRewindableMessage: () => false,
  RewindMenu: () => null,
  useRewindAgentMutation: () => ({ rewindAgent: vi.fn(), isPending: false }),
}));
vi.mock("@/agent-stream/disclosure", () => ({
  useDisclosureHold: () => (toggle: () => void) => toggle(),
}));
vi.mock("@/components/user-message/expansion-context", () => ({
  useUserMessageExpanded: () => ({ expanded: true, toggle: vi.fn() }),
}));

import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { UserMessage } from "./message";

const PASTED_TEXT = ["alpha line stays visible in the collapsed pill", "x".repeat(500)].join("\n");

const PASTE_ATTACHMENT: AgentAttachment = {
  type: "text",
  mimeType: "text/plain",
  title: "Pasted text",
  text: PASTED_TEXT,
};

function renderSentRow() {
  return render(
    <CoreRegistriesProvider>
      <UserMessage
        itemId="row-1"
        messageId="msg-1"
        message="Please review the module"
        attachments={[PASTE_ATTACHMENT]}
        timestamp={Date.parse("2026-12-13T00:00:00Z")}
      />
    </CoreRegistriesProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("sent pasted-text pill", () => {
  it("renders a collapsed preview line on the pill without inventing delivery language", () => {
    renderSentRow();
    const pill = screen.getByTestId("user-message-text-attachment");
    expect(pill.getAttribute("aria-label")).toMatch(/Pasted text/);
    expect(pill.getAttribute("aria-label")).toMatch(/characters/);
    expect(pill.getAttribute("aria-label")).toMatch(/read-only preview/i);
    expect(screen.getByText(/alpha line stays visible/)).toBeTruthy();
    expect(screen.queryByText(/resend/i)).toBeNull();
    expect(screen.queryByText(/delivered/i)).toBeNull();
  });

  it("opens the read-only pasted-text sheet with the full content", () => {
    renderSentRow();
    fireEvent.click(screen.getByTestId("user-message-text-attachment"));
    expect(screen.getByTestId("sent-message-pasted-text-sheet")).toBeTruthy();
    expect(screen.getByTestId("sent-message-pasted-text-preview").textContent).toContain(
      "alpha line stays visible in the collapsed pill",
    );
    expect(screen.getByTestId("sent-message-pasted-text-preview").textContent).toContain(
      "x".repeat(100),
    );
  });
});
