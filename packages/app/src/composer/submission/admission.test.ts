import { describe, expect, it } from "vitest";
import {
  assertComposerSubmissionAdmission,
  captureComposerSubmissionAdmission,
  ComposerSubmissionBlockedError,
  createComposerSubmissionAdmissionKey,
  registerComposerSubmissionAdmission,
} from "./admission";

describe("target-bound composer admission", () => {
  it("retains an attempt's last observed origin block after leaving until that origin explicitly unblocks", () => {
    const owner = {};
    const first = registerComposerSubmissionAdmission("held-origin", owner, false);
    const attempt = captureComposerSubmissionAdmission("held-origin");
    const blocked = registerComposerSubmissionAdmission("held-origin", owner, true);
    first();
    blocked();
    const elsewhere = registerComposerSubmissionAdmission("elsewhere", {}, false);
    try {
      expect(attempt.assert).toThrow(ComposerSubmissionBlockedError);
      const clear = registerComposerSubmissionAdmission("held-origin", {}, false);
      try {
        expect(attempt.assert).not.toThrow();
      } finally {
        clear();
      }
    } finally {
      elsewhere();
      blocked();
      first();
      attempt.release();
      attempt.release();
    }
    expect(() => assertComposerSubmissionAdmission("held-origin")).not.toThrow();
  });

  it("retains the block for another captured attempt until its own release", () => {
    const leave = registerComposerSubmissionAdmission("shared-held", {}, true);
    const first = captureComposerSubmissionAdmission("shared-held");
    const second = captureComposerSubmissionAdmission("shared-held");
    leave();
    first.release();
    try {
      expect(second.assert).toThrow(ComposerSubmissionBlockedError);
    } finally {
      second.release();
    }
    expect(() => assertComposerSubmissionAdmission("shared-held")).not.toThrow();
  });

  it("blocks the same host/agent despite workspace and cwd presentation changes, with independent other targets", () => {
    const original = createComposerSubmissionAdmissionKey({
      serverId: "host-a",
      agentId: "agent-a",
      composerOwnerIdentity: "workspace-a:/old/cwd",
      parentManaged: false,
    });
    const alias = createComposerSubmissionAdmissionKey({
      serverId: "host-a",
      agentId: "agent-a",
      composerOwnerIdentity: "workspace-alias:/new/cwd",
      parentManaged: false,
    });
    const otherHost = createComposerSubmissionAdmissionKey({
      serverId: "host-b",
      agentId: "agent-a",
      composerOwnerIdentity: "workspace-a:/old/cwd",
      parentManaged: false,
    });
    const otherAgent = createComposerSubmissionAdmissionKey({
      serverId: "host-a",
      agentId: "agent-b",
      composerOwnerIdentity: "workspace-a:/old/cwd",
      parentManaged: false,
    });
    const leave = registerComposerSubmissionAdmission(alias, {}, true);
    try {
      expect(alias).toBe(original);
      expect(() => assertComposerSubmissionAdmission(original)).toThrow(
        ComposerSubmissionBlockedError,
      );
      expect(() => assertComposerSubmissionAdmission(otherHost)).not.toThrow();
      expect(() => assertComposerSubmissionAdmission(otherAgent)).not.toThrow();
    } finally {
      leave();
    }
  });

  it("keeps parent-managed custom/creation admissions scoped to their composer owner", () => {
    const first = createComposerSubmissionAdmissionKey({
      serverId: "host",
      agentId: "new",
      composerOwnerIdentity: "draft-one",
      parentManaged: true,
    });
    const second = createComposerSubmissionAdmissionKey({
      serverId: "host",
      agentId: "new",
      composerOwnerIdentity: "draft-two",
      parentManaged: true,
    });
    expect(first).not.toBe(second);
  });

  it("reads a fresh mounted owner's block after the original owner unmounts", () => {
    const leave = registerComposerSubmissionAdmission("origin", {}, false);
    leave();
    const leaveFresh = registerComposerSubmissionAdmission("origin", {}, true);
    try {
      expect(() => assertComposerSubmissionAdmission("origin")).toThrow(
        ComposerSubmissionBlockedError,
      );
    } finally {
      leaveFresh();
    }
    expect(() => assertComposerSubmissionAdmission("origin")).not.toThrow();
  });

  it("does not apply another target's block to a frozen navigated request", () => {
    const leave = registerComposerSubmissionAdmission("elsewhere", {}, true);
    try {
      expect(() => assertComposerSubmissionAdmission("origin")).not.toThrow();
    } finally {
      leave();
    }
  });

  it("keeps a newer registration when an older effect cleans up, and honors any active origin block", () => {
    const owner = {};
    const old = registerComposerSubmissionAdmission("origin", owner, true);
    const current = registerComposerSubmissionAdmission("origin", owner, false);
    const other = registerComposerSubmissionAdmission("origin", {}, true);
    try {
      old();
      expect(() => assertComposerSubmissionAdmission("origin")).toThrow(
        ComposerSubmissionBlockedError,
      );
      other();
      expect(() => assertComposerSubmissionAdmission("origin")).not.toThrow();
    } finally {
      old();
      current();
      other();
    }
  });
});
