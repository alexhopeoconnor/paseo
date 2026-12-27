import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test, vi } from "vitest";

import { ClaudeMainSessionRuns } from "./main-session-runs.js";

const init = { type: "system", subtype: "init" };
const idle = { type: "system", subtype: "session_state_changed", state: "idle" };
const success = { type: "result", subtype: "success" };
const says = (text: string) => ({ type: "assistant", message: { content: text } });
const lifecycle = (id: string, state: string) => ({
  type: "command_lifecycle",
  command_uuid: id,
  state,
});

function observe(runs: ClaudeMainSessionRuns, frame: unknown) {
  return runs.observe(frame as SDKMessage);
}

function send(runs: ClaudeMainSessionRuns, id: string) {
  runs.holdPrompt(id);
  runs.markSent(id);
}

describe("Claude main-session ownership", () => {
  test("preserves a held prompt across process reset while retiring sent work", () => {
    const runs = new ClaudeMainSessionRuns();
    send(runs, "sent");
    runs.holdPrompt("held");
    runs.addSteer("steer", { supersedesPermissions: true });
    runs.stop();
    expect(runs.hasStoppedWork).toBe(true);
    runs.reset();
    expect(runs.isHeldBack("held")).toBe(true);
    expect(runs.isHeldBack("sent")).toBe(false);
    expect(runs.hasStoppedWork).toBe(false);
    expect(runs.hasWaitingSteer).toBe(false);
    expect(runs.supersedesPermissions).toBe(false);
    runs.discardIfHeldBack("held");
    expect(runs.isIdle).toBe(true);
  });

  test("a stopped held start needs no SDK withdrawal or settlement", async () => {
    const runs = new ClaudeMainSessionRuns();
    runs.holdPrompt("held");
    expect(runs.stop()).toEqual([]);
    expect(runs.hasStoppedWork).toBe(false);
    await runs.stoppedWorkSettled();
    runs.discardIfHeldBack("held");
    expect(runs.isIdle).toBe(true);
  });

  test("keeps stopped ownership until its result and then gives the next prompt its output", async () => {
    const runs = new ClaudeMainSessionRuns();
    send(runs, "alpha");
    observe(runs, lifecycle("alpha", "started"));
    runs.stop();
    const settled = vi.fn();
    const settling = runs.stoppedWorkSettled().then(settled);
    send(runs, "beta");
    observe(runs, lifecycle("beta", "queued"));
    expect(observe(runs, says("late")).owner).toEqual({ kind: "stopped" });
    expect(settled).not.toHaveBeenCalled();
    expect(observe(runs, success).owner).toEqual({ kind: "stopped" });
    await settling;
    observe(runs, lifecycle("beta", "started"));
    expect(observe(runs, says("answer")).owner).toEqual({ kind: "prompt", promptId: "beta" });
  });

  test("a trailing idle cannot retire a newer prompt's live run", () => {
    const runs = new ClaudeMainSessionRuns();
    send(runs, "alpha");
    observe(runs, init);
    observe(runs, success);
    send(runs, "beta");
    observe(runs, init);
    observe(runs, idle);
    expect(observe(runs, success).owner).toEqual({ kind: "prompt", promptId: "beta" });
    expect(runs.isIdle).toBe(true);
  });

  test("a canceled queued prompt is dropped once without borrowing a wake-up's result", () => {
    const runs = new ClaudeMainSessionRuns();
    send(runs, "alpha");
    observe(runs, lifecycle("alpha", "queued"));
    observe(runs, init);
    expect(observe(runs, lifecycle("alpha", "cancelled")).owner).toEqual({
      kind: "dropped",
      promptId: "alpha",
    });
    expect(observe(runs, success).owner).toEqual({ kind: "autonomous" });
    expect(observe(runs, lifecycle("alpha", "cancelled")).owner).toEqual({ kind: "none" });
  });

  test.each(["unknown", "", "STARTED"])(
    "ignores invalid lifecycle state %j and keeps the older-CLI fallback",
    (state) => {
      const runs = new ClaudeMainSessionRuns();
      send(runs, "alpha");
      observe(runs, lifecycle("alpha", state));
      expect(observe(runs, init).owner).toEqual({ kind: "prompt", promptId: "alpha" });
    },
  );

  test("subagent output cannot claim a queued main prompt or open an autonomous turn", () => {
    const runs = new ClaudeMainSessionRuns();
    send(runs, "alpha");
    const step = observe(runs, { ...says("helper"), parent_tool_use_id: "toolu_helper" });
    expect(step.owner).toEqual({ kind: "none" });
    expect(step.autonomousTurn).toBe("unchanged");
    expect(runs.isIdle).toBe(false);
    expect(observe(runs, init).owner).toEqual({ kind: "prompt", promptId: "alpha" });
  });
});
