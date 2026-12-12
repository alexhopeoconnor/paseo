import { describe, expect, it } from "vitest";

import {
  isCurrentPendingSubmissionToken,
  nextPendingSubmissionToken,
  workspaceSubmissionCoalescingKey,
  type PendingSubmissionTokenRef,
} from "./submission-identity";

describe("workspace submission identity", () => {
  it("coalesces duplicates inside one occurrence and separates a fresh occurrence", () => {
    const sameOccurrence = workspaceSubmissionCoalescingKey({
      serverId: "server-1",
      draftId: "draft-1",
      draftOccurrenceKey: "occurrence-1",
    });
    expect(
      workspaceSubmissionCoalescingKey({
        serverId: "server-1",
        draftId: "draft-1",
        draftOccurrenceKey: "occurrence-1",
      }),
    ).toBe(sameOccurrence);
    expect(
      workspaceSubmissionCoalescingKey({
        serverId: "server-1",
        draftId: "draft-1",
        draftOccurrenceKey: "occurrence-2",
      }),
    ).not.toBe(sameOccurrence);
    expect(
      workspaceSubmissionCoalescingKey({
        serverId: "server-1",
        draftId: "draft-1",
      }),
    ).not.toBe(sameOccurrence);
  });

  it("does not let an older settlement clear a newer pending submission", () => {
    const ref: PendingSubmissionTokenRef = { current: 0 };
    const older = nextPendingSubmissionToken(ref);
    const newer = nextPendingSubmissionToken(ref);

    expect(isCurrentPendingSubmissionToken(ref, older)).toBe(false);
    expect(isCurrentPendingSubmissionToken(ref, newer)).toBe(true);
  });
});
