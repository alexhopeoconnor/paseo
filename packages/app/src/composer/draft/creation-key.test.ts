import { describe, expect, it } from "vitest";
import {
  creationAuthoredInputKey,
  creationOperationId,
  creationRequestFingerprint,
  draftCreationKey,
} from "./creation-key";

const request = {
  config: { provider: "codex", cwd: "/repo", model: "gpt-6" },
  workspaceId: "workspace-1",
  initialPrompt: "Start the original task.",
  clientMessageId: "draft-1:initial-message",
};

const workspaceRequest = {
  source: {
    kind: "worktree" as const,
    cwd: "/repo",
    projectId: "prj_1",
    worktreeSlug: "clever-fox",
  },
  firstAgentContext: { prompt: "Start the original task.", attachments: [] },
  agent: {
    config: { provider: "codex", cwd: "/repo", model: "gpt-6" },
    initialPrompt: "Start the original task.",
    clientMessageId: "draft-1:initial-message",
  },
};

describe("draftCreationKey", () => {
  it("keeps the key for a retry of the same request, whatever its key order", () => {
    const reordered = {
      clientMessageId: request.clientMessageId,
      initialPrompt: request.initialPrompt,
      workspaceId: request.workspaceId,
      config: { model: "gpt-6", cwd: "/repo", provider: "codex" },
    };
    expect(draftCreationKey("draft-1", reordered)).toBe(draftCreationKey("draft-1", request));
  });

  it.each([
    { name: "prompt", edited: { ...request, initialPrompt: "Start the edited task." } },
    { name: "model", edited: { ...request, config: { ...request.config, model: "gpt-6-mini" } } },
  ])("gives an edited $name a new key on the same draft", ({ edited }) => {
    const key = draftCreationKey("draft-1", edited);
    expect(key).not.toBe(draftCreationKey("draft-1", request));
    expect(key.startsWith("draft-1:")).toBe(true);
  });

  it.each([
    {
      name: "isolation",
      edited: {
        ...workspaceRequest,
        source: { kind: "directory" as const, path: "/repo", projectId: "prj_1" },
      },
    },
    {
      name: "project",
      edited: {
        ...workspaceRequest,
        source: { ...workspaceRequest.source, projectId: "prj_2", cwd: "/other" },
      },
    },
    {
      name: "prompt",
      edited: {
        ...workspaceRequest,
        firstAgentContext: { prompt: "hi", attachments: [] },
        agent: { ...workspaceRequest.agent, initialPrompt: "hi" },
      },
    },
  ])(
    "gives a New workspace request with edited $name a new key on the same draft",
    ({ edited }) => {
      const key = draftCreationKey("draft-1", edited);
      expect(key).not.toBe(draftCreationKey("draft-1", workspaceRequest));
      expect(key.startsWith("draft-1:")).toBe(true);
    },
  );

  it("gives a New workspace request with a changed launch target a new key even when the wire request matches", () => {
    const emptyRequest = {
      source: { kind: "directory" as const, path: "/repo", projectId: "prj_1" },
    };
    const chatKey = draftCreationKey("draft-1", {
      request: emptyRequest,
      launchTarget: { kind: "chat" },
    });
    const terminalKey = draftCreationKey("draft-1", {
      request: emptyRequest,
      launchTarget: { kind: "terminal", profileId: "shell" },
    });
    expect(terminalKey).not.toBe(chatKey);
    expect(terminalKey.startsWith("draft-1:")).toBe(true);
  });
});

describe("creationOperationId", () => {
  const attempt = {
    draftOccurrenceKey: "occurrence-1",
    kind: "chat",
    launchTargetKey: "chat",
    request: workspaceRequest,
  };

  it("stays the same across a reload that only regenerates the initial message id", () => {
    const retried = {
      ...attempt,
      request: {
        ...workspaceRequest,
        agent: { ...workspaceRequest.agent, clientMessageId: "draft-1:regenerated" },
      },
    };
    expect(creationOperationId("new-workspace", retried)).toBe(
      creationOperationId("new-workspace", attempt),
    );
    expect(creationRequestFingerprint(retried.request)).toBe(
      creationRequestFingerprint(attempt.request),
    );
  });

  it("changes when the authored draft occurrence changes", () => {
    expect(
      creationOperationId("new-workspace", {
        ...attempt,
        draftOccurrenceKey: "occurrence-2",
      }),
    ).not.toBe(creationOperationId("new-workspace", attempt));
  });
});

describe("creationAuthoredInputKey", () => {
  it("survives setup that can be reconstructed after a reload", () => {
    const base = {
      kind: "chat",
      prompt: "Start the original task.",
      attachments: [],
      launchTargetKey: "chat",
    };
    expect(
      creationAuthoredInputKey({
        ...base,
        attachments: [{ id: "a-1", mimeType: "text/plain" }],
      }),
    ).toBe(
      creationAuthoredInputKey({ ...base, attachments: [{ mimeType: "text/plain", id: "a-1" }] }),
    );
  });

  it("changes when the prompt or launch target changes", () => {
    const base = {
      kind: "chat",
      prompt: "Start the original task.",
      attachments: [],
      launchTargetKey: "chat",
    };
    expect(creationAuthoredInputKey({ ...base, prompt: "Start the edited task." })).not.toBe(
      creationAuthoredInputKey(base),
    );
    expect(creationAuthoredInputKey({ ...base, launchTargetKey: "terminal:blank" })).not.toBe(
      creationAuthoredInputKey(base),
    );
  });
});
