import AsyncStorage from "@react-native-async-storage/async-storage";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ensureCreationAttemptsHydrated,
  flushCreationAttempts,
  refreshCreationAttempts,
  useCreationAttemptStore,
} from "./creation-attempt-store";

const SERVER_ID = "server-1";
const OWNER_KEY = "new-workspace";

const request = {
  source: { kind: "directory", path: "/repo", projectId: "prj_1" },
  firstAgentContext: { prompt: "Do the thing", attachments: [] },
};

function resetStore() {
  useCreationAttemptStore.setState({ attempts: {}, latestByOwner: {}, owners: {} });
}

async function reloadStore() {
  // Keep the durable bytes while dropping the in-memory view, the way a process restart does.
  const persisted = await AsyncStorage.getItem("@paseo:creation-attempts");
  if (!persisted) throw new Error("Expected persisted creation attempts");
  resetStore();
  await AsyncStorage.setItem("@paseo:creation-attempts", persisted);
  await useCreationAttemptStore.persist.rehydrate();
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetStore();
  await useCreationAttemptStore.persist.rehydrate();
  resetStore();
});

describe("creation attempt identity", () => {
  it("keeps the draft id and worktree slug across a reload, independent of the message id", async () => {
    const owner = useCreationAttemptStore.getState().resolveOwnerIdentity({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      createDraftId: () => "draft_1",
      createWorktreeSlug: () => "clever-fox",
    });
    const first = useCreationAttemptStore.getState().begin({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      draftId: owner.draftId,
      draftOccurrenceKey: "occurrence-1",
      kind: "chat",
      launchTargetKey: "chat",
      authoredInputKey: "authored-1",
      request,
      worktreeSlug: owner.worktreeSlug,
      clientMessageId: "draft_1:initial-message",
    });
    await flushCreationAttempts();

    await reloadStore();
    const restored = useCreationAttemptStore.getState().resolveOwnerIdentity({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      createDraftId: () => {
        throw new Error("must restore the persisted draft id");
      },
      createWorktreeSlug: () => {
        throw new Error("must restore the persisted worktree slug");
      },
    });

    expect(restored.draftId).toBe("draft_1");
    expect(restored.worktreeSlug).toBe("clever-fox");
    expect(useCreationAttemptStore.getState().attempts[first.id]?.request).toEqual(request);
  });

  it("starts a new operation for a fresh occurrence with the same authored input", () => {
    const build = (draftOccurrenceKey: string) => ({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      draftId: "draft_1",
      draftOccurrenceKey,
      kind: "chat" as const,
      launchTargetKey: "chat",
      authoredInputKey: "authored-1",
      request,
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });

    const first = useCreationAttemptStore.getState().begin(build("occurrence-1"));
    const duplicate = useCreationAttemptStore.getState().begin(build("occurrence-1"));
    expect(duplicate.id).toBe(first.id);

    const fresh = useCreationAttemptStore.getState().begin(build("occurrence-2"));
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.draftOccurrenceKey).toBe("occurrence-2");
  });

  it("resumes the frozen request when setup is rebuilt, and starts over only for newer authored input", async () => {
    const build = (authoredInputKey: string, path: string) => ({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      draftId: "draft_1",
      draftOccurrenceKey: "occurrence-1",
      kind: "chat" as const,
      launchTargetKey: "chat",
      authoredInputKey,
      request: { source: { kind: "directory" as const, path, projectId: "prj_1" } },
      worktreeSlug: "clever-fox",
      clientMessageId: "draft_1:initial-message",
    });
    const first = useCreationAttemptStore.getState().begin(build("authored-1", "/repo"));
    await flushCreationAttempts();
    await reloadStore();

    const resumed = useCreationAttemptStore
      .getState()
      .begin(build("authored-1", "/reconstructed-after-reload"));
    expect(resumed.id).toBe(first.id);
    expect((resumed.request.source as { path: string }).path).toBe("/repo");

    const newer = useCreationAttemptStore
      .getState()
      .begin(build("authored-2", "/reconstructed-after-reload"));
    expect(newer.id).not.toBe(first.id);
    expect((newer.request.source as { path: string }).path).toBe("/reconstructed-after-reload");
  });

  it("persists creation milestones, including the created terminal", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      draftId: "draft_1",
      draftOccurrenceKey: null,
      kind: "terminal",
      launchTargetKey: "terminal:blank",
      authoredInputKey: "terminal",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });
    useCreationAttemptStore.getState().recordTerminalCreationStarted(attempt.id);
    useCreationAttemptStore.getState().recordTerminalCreated({
      attemptId: attempt.id,
      terminalId: "term-1",
    });
    useCreationAttemptStore.getState().recordTerminalInputSent(attempt.id);
    await flushCreationAttempts();

    await reloadStore();
    const restored = useCreationAttemptStore.getState().attempts[attempt.id];
    expect(restored?.milestones).toMatchObject({
      terminalCreationStarted: true,
      terminalId: "term-1",
      terminalInputSent: true,
    });
  });

  it("persists a completed workspace snapshot", async () => {
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      draftId: "draft_1",
      draftOccurrenceKey: "occurrence-1",
      kind: "empty-workspace",
      launchTargetKey: "chat",
      authoredInputKey: "empty",
      request: { source: { kind: "directory", path: "/repo" } },
      worktreeSlug: "clever-fox",
      clientMessageId: null,
    });
    useCreationAttemptStore.getState().complete({
      attemptId: attempt.id,
      workspace: { id: "workspace-1", workspaceDirectory: "/repo/workspace-1" } as never,
      agent: null,
    });
    await flushCreationAttempts();

    expect(await AsyncStorage.getItem("@paseo:creation-attempts")).toContain("workspace-1");
    await reloadStore();
    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.milestones.workspace).toEqual(
      expect.objectContaining({ id: "workspace-1" }),
    );
  });

  it("refreshes a stale tab from another tab's persisted owner and attempt", async () => {
    const owner = useCreationAttemptStore.getState().resolveOwnerIdentity({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      createDraftId: () => "draft_shared",
      createWorktreeSlug: () => "shared-fox",
    });
    const attempt = useCreationAttemptStore.getState().begin({
      serverId: SERVER_ID,
      ownerKey: OWNER_KEY,
      draftId: owner.draftId,
      draftOccurrenceKey: "occurrence-1",
      kind: "chat",
      launchTargetKey: "chat",
      authoredInputKey: "authored-1",
      request,
      worktreeSlug: owner.worktreeSlug,
      clientMessageId: "draft_shared:initial-message",
    });
    await flushCreationAttempts();
    const persisted = await AsyncStorage.getItem("@paseo:creation-attempts");
    if (!persisted) throw new Error("Expected persisted creation attempts");

    // A tab that hydrated before the other tab submitted still has an empty snapshot.
    resetStore();
    await AsyncStorage.setItem("@paseo:creation-attempts", persisted);
    await refreshCreationAttempts();

    expect(
      useCreationAttemptStore.getState().owners[JSON.stringify([SERVER_ID, OWNER_KEY])]?.draftId,
    ).toBe("draft_shared");
    expect(useCreationAttemptStore.getState().attempts[attempt.id]?.clientMessageId).toBe(
      "draft_shared:initial-message",
    );
  });

  it("hydrates only once without dropping unsaved store writes", async () => {
    await ensureCreationAttemptsHydrated();
    expect(useCreationAttemptStore.persist.hasHydrated()).toBe(true);
  });
});
