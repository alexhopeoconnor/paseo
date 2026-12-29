import { describe, expect, it, vi } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { ComposerSubmissionBlockedError } from "./admission";
import { ComposerProviderSwitchOutcomeError } from "./provider-switch-outcome";
import {
  markComposerSubmissionNeedsReview,
  type PreparedComposerSubmissionRecovery,
} from "./recovery";

const store = vi.hoisted(() => ({
  markNeedsReview: vi.fn(async () => ({})),
  retainUnsent: vi.fn(async () => ({ status: "retained" })),
  retireBeforeWrite: vi.fn(async () => ({ status: "retired" })),
}));
vi.mock("@/stores/workspace-draft-submission-recovery", () => ({
  getSubmissionRecoveryStore: () => store,
}));
const recovery = {
  record: { id: "checkpoint", clientMessageId: "occurrence", revision: 1 },
  lease: { ownerId: "owner", fence: "fence", expiresAt: 100 },
} as unknown as PreparedComposerSubmissionRecovery;

describe("provider switch recovery classification", () => {
  it.each([
    new ComposerSubmissionBlockedError(),
    new DaemonConnectionError("disconnected", "DAEMON_CONNECTION_LOST", { outcome: "not-written" }),
  ])("keeps review-only after a switch even when its cause was pre-write: %s", async (cause) => {
    store.markNeedsReview.mockClear();
    store.retainUnsent.mockClear();
    store.retireBeforeWrite.mockClear();
    const error = new ComposerProviderSwitchOutcomeError("known-unsent", cause);
    expect(await markComposerSubmissionNeedsReview({ recovery, error })).toBe("needs-review");
    expect(store.markNeedsReview).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "checkpoint",
        errorMessage: error.message,
      }),
    );
    expect(store.retainUnsent).not.toHaveBeenCalled();
    expect(store.retireBeforeWrite).not.toHaveBeenCalled();
  });
});
