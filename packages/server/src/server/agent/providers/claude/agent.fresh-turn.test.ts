import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentPromptInput, AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";

test("fresh-turn classification recognizes root commands synchronously without launching Claude", async () => {
  const queryFactory = vi.fn<ClaudeQueryFactory>(() => {
    throw new Error("Classification must not launch Claude");
  });
  const resolveBinary = vi.fn(async () => "/test/fake-claude");
  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory,
    resolveBinary,
    resolveVersion: async () => "2.1.354",
    discoverModels: async () => [],
  }).createSession({ provider: "claude", cwd: process.cwd() });
  const events: AgentStreamEvent[] = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  try {
    const cases: Array<[AgentPromptInput, boolean]> = [
      ["/compact", true],
      ["  /compact keep the open task  ", true],
      ["/rewind submitted-message-id", true],
      ["/context", true],
      ["/clear", true],
      ["plain follow-up", false],
      ["explain /compact", false],
      ["/custom-skill", false],
      ["/", false],
      ["/tmp/file", false],
      [[{ type: "text", text: "/compact" }], false],
    ];
    for (const [prompt, expected] of cases) {
      expect(session.requiresFreshTurn?.(prompt)).toBe(expected);
      expect(session.requiresFreshTurn?.(prompt)).toBe(expected);
    }
    expect(queryFactory).not.toHaveBeenCalled();
    expect(resolveBinary).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  } finally {
    unsubscribe();
    await session.close();
  }
});
