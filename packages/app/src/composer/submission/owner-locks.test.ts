import { describe, expect, it } from "vitest";
import {
  releaseComposerSubmissionOwnerLock,
  releaseSupersededComposerSubmissionLocks,
  type ComposerSubmissionOwnerLocks,
} from "./owner-locks";

const OWNER = ["server", "draft-key", "", "/repo"].join("\u0000");

function createLocks(): ComposerSubmissionOwnerLocks {
  return new Map();
}

describe("composer submission owner locks", () => {
  it("lets a fresh workspace occurrence proceed without an old completion clearing its locks", () => {
    const inFlight = createLocks();
    const preparing = createLocks();
    const oldLock = {
      draftOccurrenceKey: "occurrence-old",
    };
    inFlight.set(OWNER, oldLock);
    preparing.set(OWNER, oldLock);

    // Start a fresh draft supersedes the old occurrence while its create RPC is
    // still pending. Releasing its admission lock is what lets the new
    // occurrence submit instead of being silently rejected as a duplicate.
    expect(
      releaseSupersededComposerSubmissionLocks({
        inFlight,
        preparing,
        ownerIdentity: OWNER,
        supersededOccurrenceKey: "occurrence-old",
        releaseInFlight: true,
      }),
    ).toEqual({ releasedInFlight: true, releasedPreparing: true });
    expect(inFlight.has(OWNER)).toBe(false);
    expect(preparing.has(OWNER)).toBe(false);

    const newLock = {
      draftOccurrenceKey: "occurrence-new",
    };
    inFlight.set(OWNER, newLock);
    preparing.set(OWNER, newLock);

    // The old lifecycle finally runs during the new pending creation. Its
    // token no longer owns either lock, so the new attempt keeps its guards.
    expect(releaseComposerSubmissionOwnerLock(inFlight, OWNER, oldLock)).toBe(false);
    expect(releaseComposerSubmissionOwnerLock(preparing, OWNER, oldLock)).toBe(false);
    expect(inFlight.get(OWNER)).toBe(newLock);
    expect(preparing.get(OWNER)).toBe(newLock);

    expect(releaseComposerSubmissionOwnerLock(inFlight, OWNER, newLock)).toBe(true);
    expect(releaseComposerSubmissionOwnerLock(preparing, OWNER, newLock)).toBe(true);
    expect(inFlight.size).toBe(0);
    expect(preparing.size).toBe(0);
  });

  it("keeps the active-chat in-flight duplicate and Stop guard", () => {
    const inFlight = createLocks();
    const preparing = createLocks();
    const lock = {
      draftOccurrenceKey: "occurrence-chat",
    };
    inFlight.set(OWNER, lock);
    preparing.set(OWNER, lock);

    expect(
      releaseSupersededComposerSubmissionLocks({
        inFlight,
        preparing,
        ownerIdentity: OWNER,
        supersededOccurrenceKey: "occurrence-chat",
        releaseInFlight: false,
      }),
    ).toEqual({ releasedInFlight: false, releasedPreparing: true });
    expect(inFlight.get(OWNER)).toBe(lock);
    expect(preparing.has(OWNER)).toBe(false);
  });

  it("does not release a different occurrence's pending workspace creation", () => {
    const inFlight = createLocks();
    const preparing = createLocks();
    const lock = {
      draftOccurrenceKey: "occurrence-current",
    };
    inFlight.set(OWNER, lock);
    preparing.set(OWNER, lock);

    expect(
      releaseSupersededComposerSubmissionLocks({
        inFlight,
        preparing,
        ownerIdentity: OWNER,
        supersededOccurrenceKey: "occurrence-old",
        releaseInFlight: true,
      }),
    ).toEqual({ releasedInFlight: false, releasedPreparing: false });
    expect(inFlight.get(OWNER)).toBe(lock);
    expect(preparing.get(OWNER)).toBe(lock);
  });
});
