import { describe, expect, it } from "vitest";

import {
  isCurrentPendingSubmissionToken,
  nextPendingSubmissionToken,
  resolveSubmissionFailure,
  workspaceSubmissionCoalescingKey,
  type PendingSubmissionTokenRef,
} from "./submission-identity";

describe("workspace submission identity", () => {
  it("coalesces duplicates inside one occurrence and separates a fresh occurrence", () => {
    const sameOccurrence = workspaceSubmissionCoalescingKey({
      serverId: "server-1",
      draftKey: "new-workspace",
      draftOccurrenceKey: "occurrence-1",
    });
    expect(
      workspaceSubmissionCoalescingKey({
        serverId: "server-1",
        draftKey: "new-workspace",
        draftOccurrenceKey: "occurrence-1",
      }),
    ).toBe(sameOccurrence);
    expect(
      workspaceSubmissionCoalescingKey({
        serverId: "server-1",
        draftKey: "new-workspace",
        draftOccurrenceKey: "occurrence-2",
      }),
    ).not.toBe(sameOccurrence);
    expect(
      workspaceSubmissionCoalescingKey({
        serverId: "server-1",
        draftKey: "new-workspace",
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

  it("clears only the exact pending token and keeps an owning failure visible", () => {
    const ref: PendingSubmissionTokenRef = { current: 3 };
    const cleared: number[] = [];

    expect(
      resolveSubmissionFailure({
        pendingToken: 3,
        capturedToken: 1,
        pendingTokenRef: ref,
        publishWithoutToken: true,
        ownsCurrentDraft: true,
        clearPendingAction: (token) => {
          cleared.push(token);
          return true;
        },
      }),
    ).toEqual({ visible: true, clearedPending: true });
    expect(cleared).toEqual([3]);
  });

  it("suppresses an obsolete failure without clearing a newer pending token", () => {
    const ref: PendingSubmissionTokenRef = { current: 4 };
    const attempted: number[] = [];

    expect(
      resolveSubmissionFailure({
        pendingToken: 3,
        capturedToken: 1,
        pendingTokenRef: ref,
        publishWithoutToken: true,
        ownsCurrentDraft: true,
        clearPendingAction: (token) => {
          attempted.push(token);
          return false;
        },
      }),
    ).toEqual({ visible: false, clearedPending: false });
    expect(attempted).toEqual([3]);
  });

  it("clears its stale pending token but hides its failure when ownership is gone", () => {
    const ref: PendingSubmissionTokenRef = { current: 3 };

    expect(
      resolveSubmissionFailure({
        pendingToken: 3,
        capturedToken: 1,
        pendingTokenRef: ref,
        publishWithoutToken: true,
        ownsCurrentDraft: false,
        clearPendingAction: () => true,
      }),
    ).toEqual({ visible: false, clearedPending: true });
  });

  it("publishes a pre-token owning failure only while its action is current", () => {
    const ref: PendingSubmissionTokenRef = { current: 7 };
    const input = {
      pendingToken: null,
      capturedToken: 7,
      pendingTokenRef: ref,
      publishWithoutToken: true,
      ownsCurrentDraft: true,
      clearPendingAction: () => true,
    };

    expect(resolveSubmissionFailure(input)).toEqual({
      visible: true,
      clearedPending: false,
    });

    ref.current = 8;
    expect(resolveSubmissionFailure(input)).toEqual({
      visible: false,
      clearedPending: false,
    });
  });

  it("keeps a non-owning resume failure in the background", () => {
    const ref: PendingSubmissionTokenRef = { current: 5 };

    expect(
      resolveSubmissionFailure({
        pendingToken: null,
        capturedToken: 5,
        pendingTokenRef: ref,
        publishWithoutToken: false,
        ownsCurrentDraft: true,
        clearPendingAction: () => true,
      }),
    ).toEqual({ visible: false, clearedPending: false });
  });

  it("preserves a pre-token resume failure when the resume started owning", () => {
    const ref: PendingSubmissionTokenRef = { current: 5 };
    const input = {
      pendingToken: null,
      capturedToken: 5,
      pendingTokenRef: ref,
      ownsCurrentDraft: true,
      clearPendingAction: () => true,
    };

    expect(resolveSubmissionFailure({ ...input, publishWithoutToken: true })).toEqual({
      visible: true,
      clearedPending: false,
    });
    expect(resolveSubmissionFailure({ ...input, publishWithoutToken: false })).toEqual({
      visible: false,
      clearedPending: false,
    });
  });
});
