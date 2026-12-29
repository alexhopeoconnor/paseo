import { afterEach, expect, test } from "vitest";
import type {
  AgentPersistenceHandle,
  AgentSession,
  AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { FakeClaude } from "./test-utils/fake-claude.js";
import {
  createAbortedResult,
  createInitMessage,
  createSuccessResult,
} from "./test-utils/query-factory.js";

const sessions: AgentSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
});

async function open(handle?: AgentPersistenceHandle) {
  const peer = new FakeClaude();
  const launches: Array<string | undefined> = [];
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: (input) => {
      launches.push(input.options.resume);
      return peer.queryFactory(input);
    },
    resolveBinary: async () => "/synthetic/claude",
    resolveVersion: async () => "2.1.23",
  });
  const config = { provider: "claude", cwd: "/synthetic/identity-fixture" };
  const session = handle
    ? await client.resumeSession(handle, config)
    : await client.createSession(config);
  sessions.push(session);
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  return { peer, session, events, launches };
}

const initial: AgentPersistenceHandle = {
  provider: "claude",
  sessionId: "confirmed-A",
  nativeHandle: "confirmed-A",
  metadata: { cwd: "/synthetic/identity-fixture", model: "opus", modeId: "default" },
};

test("failed starts cannot replace a saved conversation with an uninitialized ID across repeated reopen", async () => {
  let saved = structuredClone(initial);
  for (const announced of ["missing-B", "missing-C"]) {
    const { peer, session, events, launches } = await open(saved);
    await session.startTurn("heartbeat");
    await peer.received("heartbeat");
    const confirmed = structuredClone(session.describePersistence());
    peer.emit(
      peer.lifecycle("heartbeat", "started"),
      { type: "assistant", session_id: announced, message: { content: "Loading settings" } },
      createAbortedResult({ session_id: announced, errors: ["Managed settings unavailable"] }),
      peer.lifecycle("heartbeat", "completed"),
    );
    await peer.drained();
    expect(launches).toEqual(["confirmed-A"]);
    expect(events.some((event) => event.type === "thread_started")).toBe(false);
    expect(session.describePersistence()).toEqual(confirmed);
    expect(session.describePersistence()?.sessionId).toBe("confirmed-A");
    saved = JSON.parse(JSON.stringify(session.describePersistence()));
    await session.close();
  }
});

test("a matching successful init confirms a genuine rotation and late non-init IDs cannot roll it back", async () => {
  const { peer, session, events } = await open(initial);
  await session.startTurn("rotate");
  await peer.received("rotate");
  peer.emit(peer.lifecycle("rotate", "started"), createInitMessage("confirmed-B"));
  await peer.drained();
  expect(session.describePersistence()?.sessionId).toBe("confirmed-B");
  expect(events.filter((event) => event.type === "thread_started")).toMatchObject([
    { sessionId: "confirmed-B" },
  ]);
  peer.emit(
    createAbortedResult({ session_id: "confirmed-A" }),
    peer.lifecycle("rotate", "completed"),
  );
  await peer.drained();
  expect(session.describePersistence()?.sessionId).toBe("confirmed-B");
});

test("a fresh conversation still acquires its initialized identity", async () => {
  const { peer, session, events } = await open();
  await session.startTurn("fresh");
  await peer.received("fresh");
  peer.emit(
    peer.lifecycle("fresh", "started"),
    createInitMessage("fresh-D"),
    createSuccessResult({ session_id: "fresh-D" }),
    peer.lifecycle("fresh", "completed"),
  );
  await peer.drained();
  expect(session.describePersistence()?.sessionId).toBe("fresh-D");
  expect(events.filter((event) => event.type === "thread_started")).toMatchObject([
    { sessionId: "fresh-D" },
  ]);
});
