import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastApi, ToastShowOptions } from "@/components/toast-host";
import { clearWorkspaceArchivePending } from "@/contexts/session-workspace-upserts";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import {
  archiveWorkspaceWithUndo,
  archiveWorkspacesWithUndo,
  undoLatestWorkspaceArchive,
  type UndoableWorkspaceArchiveClient,
} from "@/workspace/archive-undo";
import {
  getWorkspaceArchiveRecoverySnapshot,
  isWorkspaceArchiveTabRetained,
  retryWorkspaceArchiveRecovery,
  subscribeWorkspaceArchiveRetention,
  type WorkspaceArchiveRecoveryEntry,
} from "./undo-window";
import { WorkspaceArchiveBlockedError } from "@/workspace/workspace-archive";

const SERVER_ID = "workspace-archive-undo-window";
const SECOND_SERVER_ID = "workspace-archive-undo-window-2";
const ARCHIVE_IN_PROGRESS = "Workspace archive is already in progress";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function workspace(id: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId: "project",
    projectDisplayName: "Project",
    projectRootPath: "/repo/project",
    workspaceDirectory: `/repo/project/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    status: "done",
    archivingAt: null,
    statusEnteredAt: null,
    diffStat: null,
    scripts: [],
  };
}

/** A toast host with one slot, like the app's: a new toast replaces the shown one. */
const settleFixtureClients: Array<() => void> = [];
const dismissFixtureToasts: Array<() => void> = [];

function createToastHost() {
  let shown: { content: ReactNode; options?: ToastShowOptions; dismiss: () => void } | null = null;
  const idleCallbacks: Array<() => void> = [];
  const errors: string[] = [];
  const flushIdle = () => {
    if (shown !== null || idleCallbacks.length === 0) return;
    for (const callback of idleCallbacks.splice(0)) {
      callback();
    }
  };
  const api: ToastApi = {
    show: (content, options) => {
      const previous = shown;
      const entry = {
        content,
        options,
        dismiss: () => {
          if (shown !== entry) return;
          shown = null;
          options?.onDismiss?.("dismissed");
          flushIdle();
        },
      };
      shown = entry;
      previous?.options?.onDismiss?.("replaced");
      return entry.dismiss;
    },
    copied: () => {},
    error: (message) => {
      errors.push(message);
      api.show(message, { variant: "error" });
    },
    whenIdle: (callback) => {
      if (shown === null) {
        callback();
        return;
      }
      idleCallbacks.push(callback);
    },
  };
  dismissFixtureToasts.push(() => shown?.dismiss());
  return {
    api,
    errors,
    get shownTestID() {
      return shown?.options?.testID ?? null;
    },
    get shownVariant() {
      return shown?.options?.variant ?? null;
    },
    get shownDurationMs() {
      return shown?.options?.durationMs ?? null;
    },
    /** The text on the shown toast: a plain message, or the message the archived toast renders. */
    get shownMessage() {
      const content = shown?.content;
      if (typeof content === "string") return content;
      return isValidElement<{ message?: string }>(content) ? (content.props.message ?? null) : null;
    },
    timeOut: () => shown?.dismiss(),
  };
}

type ArchivePayload = Awaited<ReturnType<UndoableWorkspaceArchiveClient["archiveWorkspace"]>>;

function createClient() {
  const archives = new Map<string, Deferred<ArchivePayload>[]>();
  const undos = new Map<string, Deferred<void>>();
  const archiveRequests: string[] = [];
  const undoRequests: string[] = [];
  const client: UndoableWorkspaceArchiveClient = {
    archiveWorkspace: (workspaceId) => {
      archiveRequests.push(workspaceId);
      const response = deferred<ArchivePayload>();
      const queue = archives.get(workspaceId) ?? [];
      queue.push(response);
      archives.set(workspaceId, queue);
      return response.promise;
    },
    undoWorkspaceArchive: (workspaceId) => {
      undoRequests.push(workspaceId);
      const response = deferred<void>();
      undos.set(workspaceId, response);
      return response.promise;
    },
  };
  settleFixtureClients.push(() => {
    for (const queue of archives.values()) {
      for (const response of queue.splice(0)) response.resolve({ error: null, canceled: true });
    }
    for (const response of undos.values()) response.resolve();
  });
  return {
    client,
    archiveRequests,
    undoRequests,
    finishArchive: (workspaceId: string, payload: Partial<ArchivePayload> = {}) =>
      archives
        .get(workspaceId)
        ?.shift()
        ?.resolve({ error: null, ...payload }),
    undoRequested: (workspaceId: string) => undos.has(workspaceId),
    finishUndo: (workspaceId: string) => undos.get(workspaceId)?.resolve(),
    failUndo: (workspaceId: string, error: Error) => undos.get(workspaceId)?.reject(error),
  };
}

function storedWorkspace(serverId: string, id: string): WorkspaceDescriptor | undefined {
  return useSessionStore.getState().sessions[serverId]?.workspaces.get(id);
}

function retained(serverId: string, workspaceId: string): boolean {
  return isWorkspaceArchiveTabRetained({ serverId, workspaceId });
}

function recoveryEntries(): readonly WorkspaceArchiveRecoveryEntry[] {
  return getWorkspaceArchiveRecoverySnapshot();
}

const workspaceIds = new Set<string>();

function seedWorkspace(serverId: string, id: string): void {
  workspaceIds.add(id);
  getHostRuntimeStore().acceptWorkspaceSnapshots(serverId, [workspace(id)]);
}

function startArchive(input: {
  serverId?: string;
  host: ReturnType<typeof createClient>;
  toast: ReturnType<typeof createToastHost>;
  workspaceId: string;
  committed: string[];
  onArchiveCommitted?: () => void;
}) {
  const serverId = input.serverId ?? SERVER_ID;
  return archiveWorkspaceWithUndo({
    client: input.host.client,
    workspace: { serverId, workspaceId: input.workspaceId },
    toast: input.toast.api,
    onArchiveCommitted: input.onArchiveCommitted ?? (() => input.committed.push(input.workspaceId)),
  });
}

beforeEach(() => {
  workspaceIds.clear();
  workspaceIds.add("a");
  workspaceIds.add("b");
  workspaceIds.add("c");
  seedSessionHosts([SERVER_ID, SECOND_SERVER_ID]);
  for (const serverId of [SERVER_ID, SECOND_SERVER_ID]) {
    useSessionStore.getState().initializeSession(serverId, {} as DaemonClient);
    getHostRuntimeStore().acceptWorkspaceSnapshots(serverId, [
      workspace("a"),
      workspace("b"),
      workspace("c"),
    ]);
  }
});

afterEach(async () => {
  vi.useRealTimers();
  for (const dismiss of dismissFixtureToasts) dismiss();
  // Every fake host must settle its outstanding operations before the next test.
  // Exercise the real release/retry paths rather than resetting production ownership.
  for (let pass = 0; pass < 20; pass++) {
    for (const settle of settleFixtureClients) settle();
    await Promise.resolve();
    undoLatestWorkspaceArchive();
  }
  settleFixtureClients.length = 0;
  dismissFixtureToasts.length = 0;
  expect(recoveryEntries()).toEqual([]);
  for (const serverId of [SERVER_ID, SECOND_SERVER_ID]) {
    for (const workspaceId of workspaceIds) {
      clearWorkspaceArchivePending({ serverId, workspaceId });
    }
  }
  workspaceIds.clear();
  seedSessionHosts([]);
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
});

describe("archiveWorkspaceWithUndo", () => {
  it("commits the archive only once its toast is gone", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    expect(toast.shownTestID).toBe("workspace-archived-toast");
    expect(retained(SERVER_ID, "a")).toBe(true);
    host.finishArchive("a");
    await archive;
    expect(committed).toEqual([]);
    expect(retained(SERVER_ID, "a")).toBe(true);

    toast.timeOut();
    expect({
      committed,
      undone: undoLatestWorkspaceArchive(),
      retained: retained(SERVER_ID, "a"),
    }).toEqual({
      committed: ["a"],
      undone: false,
      retained: false,
    });
  });

  it("releases retention after an external restore and permits a later archive", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "external");

    const archive = startArchive({ host, toast, workspaceId: "external", committed });
    host.finishArchive("external");
    await archive;
    clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: "external" });
    getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [workspace("external")]);
    toast.timeOut();

    expect({
      committed,
      retained: retained(SERVER_ID, "external"),
      row: storedWorkspace(SERVER_ID, "external"),
    }).toEqual({ committed: [], retained: false, row: workspace("external") });

    const successor = startArchive({ host, toast, workspaceId: "external", committed });
    host.finishArchive("external");
    await successor;
    toast.timeOut();

    expect({ committed, retained: retained(SERVER_ID, "external") }).toEqual({
      committed: ["external"],
      retained: false,
    });
  });

  it("commits when the archive finishes after its toast already timed out", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    toast.timeOut();
    expect({ committed, retained: retained(SERVER_ID, "a") }).toEqual({
      committed: [],
      retained: true,
    });
    host.finishArchive("a");
    await archive;

    expect({ committed, retained: retained(SERVER_ID, "a") }).toEqual({
      committed: ["a"],
      retained: false,
    });
  });

  it("undo during a running archive brings the row back and never commits", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    expect(storedWorkspace(SERVER_ID, "a")).toBeUndefined();

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({
      row: storedWorkspace(SERVER_ID, "a"),
      undoRequested: host.undoRequested("a"),
      toast: toast.shownTestID,
    }).toEqual({ row: workspace("a"), undoRequested: true, toast: null });

    host.finishArchive("a", { canceled: true, error: "Workspace archive was undone" });
    await archive;
    host.finishUndo("a");
    await expect.poll(() => retained(SERVER_ID, "a")).toBe(false);
    toast.timeOut();

    expect({
      committed,
      errors: toast.errors,
      retained: retained(SERVER_ID, "a"),
      row: storedWorkspace(SERVER_ID, "a"),
    }).toEqual({
      committed: [],
      errors: [],
      retained: false,
      row: workspace("a"),
    });
  });

  it("does not claim Cmd+Z when no archive can be undone", async () => {
    const host = createClient();
    const toast = createToastHost();

    expect(undoLatestWorkspaceArchive()).toBe(false);

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a");
    await archive;
    toast.timeOut();

    expect(undoLatestWorkspaceArchive()).toBe(false);
    expect(host.undoRequested("a")).toBe(false);
  });

  it("a newer archive takes over undo and commits the older one", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const first = startArchive({ host, toast, workspaceId: "a", committed });
    host.finishArchive("a");
    await first;
    const second = startArchive({ host, toast, workspaceId: "b", committed });
    expect(committed).toEqual(["a"]);
    expect({ retainedA: retained(SERVER_ID, "a"), retainedB: retained(SERVER_ID, "b") }).toEqual({
      retainedA: false,
      retainedB: true,
    });

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({ undoA: host.undoRequested("a"), undoB: host.undoRequested("b") }).toEqual({
      undoA: false,
      undoB: true,
    });
    host.finishArchive("b", { canceled: true });
    await second;
    host.finishUndo("b");
    await expect.poll(() => retained(SERVER_ID, "b")).toBe(false);
  });

  it("reports a failed undo and hides the row again", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    host.finishArchive("a");
    await archive;
    undoLatestWorkspaceArchive();
    host.failUndo("a", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);

    expect({
      committed,
      retained: retained(SERVER_ID, "a"),
      row: storedWorkspace(SERVER_ID, "a"),
    }).toEqual({
      committed: ["a"],
      retained: false,
      row: undefined,
    });
  });

  it("stays quiet about an archive that failed after the user undid it", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "quiet");

    const archive = startArchive({ host, toast, workspaceId: "quiet", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("quiet", { error: "registry unavailable" });

    await expect(archive).resolves.toBe("canceled");
    expect(toast.errors).toEqual([]);
    host.finishUndo("quiet");
    await expect
      .poll(() => ({ committed, retained: retained(SERVER_ID, "quiet") }))
      .toEqual({ committed: [], retained: false });
  });

  it("releases retention after a failed archive restores the row", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "failed");

    const archive = startArchive({ host, toast, workspaceId: "failed", committed });
    host.finishArchive("failed", { error: "registry unavailable" });

    await expect(archive).rejects.toThrow("registry unavailable");
    expect({
      toast: toast.shownTestID,
      undone: undoLatestWorkspaceArchive(),
      committed,
      retained: retained(SERVER_ID, "failed"),
      row: storedWorkspace(SERVER_ID, "failed"),
    }).toEqual({
      toast: null,
      undone: false,
      committed: [],
      retained: false,
      row: workspace("failed"),
    });

    const successor = startArchive({ host, toast, workspaceId: "failed", committed });
    host.finishArchive("failed");
    await successor;
    toast.timeOut();

    expect({ committed, retained: retained(SERVER_ID, "failed") }).toEqual({
      committed: ["failed"],
      retained: false,
    });
  });

  it("releases retention between settled failed or canceled archive attempts", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "partial");
    const states: boolean[] = [];
    const unsubscribe = subscribeWorkspaceArchiveRetention(() => {
      states.push(retained(SERVER_ID, "partial"));
    });

    const first = startArchive({ host, toast, workspaceId: "partial", committed });
    host.finishArchive("partial", { error: "partial teardown" });
    await expect(first).rejects.toThrow("partial teardown");
    expect(retained(SERVER_ID, "partial")).toBe(false);

    const second = startArchive({ host, toast, workspaceId: "partial", committed });
    expect(retained(SERVER_ID, "partial")).toBe(true);
    host.finishArchive("partial", { canceled: true });
    await second;
    expect(retained(SERVER_ID, "partial")).toBe(false);

    const third = startArchive({ host, toast, workspaceId: "partial", committed });
    host.finishArchive("partial");
    await third;
    expect(retained(SERVER_ID, "partial")).toBe(true);
    toast.timeOut();
    unsubscribe();

    expect(states[states.length - 1]).toBe(false);
    expect({ committed, retained: retained(SERVER_ID, "partial") }).toEqual({
      committed: ["partial"],
      retained: false,
    });
  });

  it("retains after a canceled archive and a failed undo", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "cancel-fail");

    const archive = startArchive({ host, toast, workspaceId: "cancel-fail", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("cancel-fail", { canceled: true });
    await archive;
    host.failUndo("cancel-fail", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);

    expect({ committed, retained: retained(SERVER_ID, "cancel-fail") }).toEqual({
      committed: [],
      retained: true,
    });

    const successor = startArchive({ host, toast, workspaceId: "cancel-fail", committed });
    host.finishArchive("cancel-fail");
    await successor;
    toast.timeOut();

    expect({ committed, retained: retained(SERVER_ID, "cancel-fail") }).toEqual({
      committed: ["cancel-fail"],
      retained: false,
    });
  });

  it("rejects a re-entrant same-workspace archive during successor begin", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "reentrant");

    const first = startArchive({ host, toast, workspaceId: "reentrant", committed });
    host.finishArchive("reentrant", { error: "partial" });
    await expect(first).rejects.toThrow("partial");
    expect(retained(SERVER_ID, "reentrant")).toBe(false);

    let reentrantError: unknown = null;
    const captureReentrantError = (error: unknown): void => {
      reentrantError = error;
    };
    let reentered = false;
    const unsubscribe = useSessionStore.subscribe(() => {
      if (reentered) return;
      reentered = true;
      const reentrant = archiveWorkspaceWithUndo({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId: "reentrant" },
        toast: toast.api,
        onArchiveCommitted: () => committed.push("reentrant"),
      });
      void reentrant.catch(captureReentrantError);
    });

    const successor = startArchive({ host, toast, workspaceId: "reentrant", committed });
    expect(reentered).toBe(true);
    await expect.poll(() => reentrantError).toBeInstanceOf(Error);
    expect(String(reentrantError)).toContain(ARCHIVE_IN_PROGRESS);
    expect(host.archiveRequests.filter((id) => id === "reentrant")).toHaveLength(2);

    host.finishArchive("reentrant");
    await successor;
    toast.timeOut();
    unsubscribe();

    expect({ committed, retained: retained(SERVER_ID, "reentrant") }).toEqual({
      committed: ["reentrant"],
      retained: false,
    });
  });

  it("rejects a concurrent same-workspace archive before a request", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "concurrent");

    const first = startArchive({ host, toast, workspaceId: "concurrent", committed });
    const requests = host.archiveRequests.length;

    await expect(
      archiveWorkspaceWithUndo({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId: "concurrent" },
        toast: toast.api,
        onArchiveCommitted: () => committed.push("concurrent"),
      }),
    ).rejects.toThrow(ARCHIVE_IN_PROGRESS);
    expect(host.archiveRequests).toHaveLength(requests);

    host.finishArchive("concurrent");
    await first;
    toast.timeOut();

    expect({ committed, retained: retained(SERVER_ID, "concurrent") }).toEqual({
      committed: ["concurrent"],
      retained: false,
    });
  });

  it.each(["canceled", "error", "archived"] as const)(
    "keeps the successor undo available when an older %s archive and undo settle late",
    async (oldArchiveOutcome) => {
      const host = createClient();
      const toast = createToastHost();
      const committed: string[] = [];
      seedWorkspace(SERVER_ID, "successor");
      const first = startArchive({ host, toast, workspaceId: "successor", committed });
      expect(undoLatestWorkspaceArchive()).toBe(true);
      const second = startArchive({ host, toast, workspaceId: "successor", committed });
      expect(host.archiveRequests).toEqual(["successor", "successor"]);
      expect(storedWorkspace(SERVER_ID, "successor")).toBeUndefined();

      const oldPayload: Partial<ArchivePayload> = {};
      if (oldArchiveOutcome === "canceled") oldPayload.canceled = true;
      if (oldArchiveOutcome === "error") oldPayload.error = "late archive failure";
      host.finishArchive("successor", oldPayload);
      await expect(first).resolves.toBe("canceled");
      host.failUndo("successor", new Error("late undo failure"));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect({
        toast: toast.shownTestID,
        errors: toast.errors,
        retained: retained(SERVER_ID, "successor"),
        recovery: recoveryEntries().filter((entry) => entry.workspaceId === "successor"),
        committed,
      }).toEqual({
        toast: "workspace-archived-toast",
        errors: [],
        retained: true,
        recovery: [],
        committed: [],
      });
      expect(undoLatestWorkspaceArchive()).toBe(true);
      host.finishArchive("successor", { canceled: true });
      await expect(second).resolves.toBe("canceled");
      host.finishUndo("successor");
      await expect.poll(() => retained(SERVER_ID, "successor")).toBe(false);
      expect(committed).toEqual([]);
    },
  );

  it("keeps the successor owner when the earlier undo succeeds late", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "successor-success");
    const first = startArchive({ host, toast, workspaceId: "successor-success", committed });
    expect(undoLatestWorkspaceArchive()).toBe(true);
    const second = startArchive({ host, toast, workspaceId: "successor-success", committed });
    host.finishArchive("successor-success", { canceled: true });
    await first;
    host.finishUndo("successor-success");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toast.shownTestID).toBe("workspace-archived-toast");
    expect(retained(SERVER_ID, "successor-success")).toBe(true);
    host.finishArchive("successor-success");
    await second;
    toast.timeOut();
    expect(committed).toEqual(["successor-success"]);
  });

  it("allows a successor while undoing an archive that already finished", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "successor-finished");
    const first = startArchive({ host, toast, workspaceId: "successor-finished", committed });
    host.finishArchive("successor-finished");
    await expect(first).resolves.toBe("archived");
    expect(undoLatestWorkspaceArchive()).toBe(true);
    const second = startArchive({ host, toast, workspaceId: "successor-finished", committed });
    expect(host.archiveRequests).toEqual(["successor-finished", "successor-finished"]);
    host.finishUndo("successor-finished");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(retained(SERVER_ID, "successor-finished")).toBe(true);
    host.finishArchive("successor-finished");
    await second;
    toast.timeOut();
    expect(committed).toEqual(["successor-finished"]);
  });

  it("preserves the older purge when a later archive is canceled", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "purge");

    const first = startArchive({ host, toast, workspaceId: "purge", committed });
    host.finishArchive("purge");
    await first;
    const requests = host.archiveRequests.length;
    await expect(
      archiveWorkspaceWithUndo({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId: "purge" },
        toast: toast.api,
        onArchiveCommitted: () => committed.push("purge"),
      }),
    ).rejects.toThrow(ARCHIVE_IN_PROGRESS);
    expect(host.archiveRequests).toHaveLength(requests);
    toast.timeOut();
    expect({ committed, retained: retained(SERVER_ID, "purge") }).toEqual({
      committed: ["purge"],
      retained: false,
    });

    const second = startArchive({ host, toast, workspaceId: "purge", committed });
    host.finishArchive("purge", { canceled: true });
    await second;
    expect({ committed, retained: retained(SERVER_ID, "purge") }).toEqual({
      committed: ["purge"],
      retained: false,
    });

    const third = startArchive({ host, toast, workspaceId: "purge", committed });
    host.finishArchive("purge");
    await third;
    toast.timeOut();

    expect({ committed, retained: retained(SERVER_ID, "purge") }).toEqual({
      committed: ["purge", "purge"],
      retained: false,
    });
  });

  it("keeps retention when the commit callback throws", async () => {
    const host = createClient();
    const toast = createToastHost();
    seedWorkspace(SERVER_ID, "throw");
    let attempts = 0;

    const archive = archiveWorkspaceWithUndo({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId: "throw" },
      toast: toast.api,
      onArchiveCommitted: () => {
        attempts += 1;
        throw new Error("purge failed");
      },
    });
    host.finishArchive("throw");
    await archive;

    expect(() => toast.timeOut()).toThrow("purge failed");
    expect({ attempts, retained: retained(SERVER_ID, "throw") }).toEqual({
      attempts: 1,
      retained: true,
    });

    await expect(
      archiveWorkspaceWithUndo({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId: "throw" },
        toast: toast.api,
        onArchiveCommitted: () => {},
      }),
    ).rejects.toThrow(ARCHIVE_IN_PROGRESS);
    expect(host.archiveRequests).toHaveLength(1);
  });

  it("isolates the same workspaceId across servers", async () => {
    const firstHost = createClient();
    const secondHost = createClient();
    const firstToast = createToastHost();
    const secondToast = createToastHost();
    const firstCommitted: string[] = [];
    const secondCommitted: string[] = [];
    seedWorkspace(SERVER_ID, "shared");
    seedWorkspace(SECOND_SERVER_ID, "shared");

    const first = startArchive({
      serverId: SERVER_ID,
      host: firstHost,
      toast: firstToast,
      workspaceId: "shared",
      committed: firstCommitted,
    });
    const second = startArchive({
      serverId: SECOND_SERVER_ID,
      host: secondHost,
      toast: secondToast,
      workspaceId: "shared",
      committed: secondCommitted,
    });

    expect({
      first: retained(SERVER_ID, "shared"),
      second: retained(SECOND_SERVER_ID, "shared"),
    }).toEqual({ first: true, second: true });

    await expect(
      archiveWorkspaceWithUndo({
        client: firstHost.client,
        workspace: { serverId: SERVER_ID, workspaceId: "shared" },
        toast: firstToast.api,
        onArchiveCommitted: () => firstCommitted.push("shared"),
      }),
    ).rejects.toThrow(ARCHIVE_IN_PROGRESS);

    firstHost.finishArchive("shared");
    await first;
    firstToast.timeOut();
    expect({
      firstCommitted,
      firstRetained: retained(SERVER_ID, "shared"),
      secondRetained: retained(SECOND_SERVER_ID, "shared"),
    }).toEqual({ firstCommitted: ["shared"], firstRetained: false, secondRetained: true });

    secondHost.finishArchive("shared");
    await second;
    secondToast.timeOut();
    expect({
      secondCommitted,
      secondRetained: retained(SECOND_SERVER_ID, "shared"),
    }).toEqual({ secondCommitted: ["shared"], secondRetained: false });
  });

  it("registers a failed Undo and retries the exact owner", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "retry");
    const target = { serverId: SERVER_ID, workspaceId: "retry" };

    const archive = startArchive({ host, toast, workspaceId: "retry", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("retry", { canceled: true });
    await archive;
    host.failUndo("retry", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);
    expect(recoveryEntries()).toHaveLength(1);

    const [entry] = recoveryEntries();
    expect(entry).toMatchObject({
      key: `${SERVER_ID}:retry`,
      workspaceId: "retry",
      retryable: true,
      retrying: false,
    });
    expect(retained(SERVER_ID, "retry")).toBe(true);
    expect(storedWorkspace(SERVER_ID, "retry")).toBeUndefined();
    expect(host.undoRequests.filter((id) => id === "retry")).toHaveLength(1);

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "retry")).toHaveLength(2);
    expect(recoveryEntries()[0]).toMatchObject({ retrying: true, retryable: false });
    expect(retryWorkspaceArchiveRecovery({ ...target, token: entry.token })).toBe(false);
    expect(undoLatestWorkspaceArchive()).toBe(false);
    expect(host.undoRequests.filter((id) => id === "retry")).toHaveLength(2);

    host.finishUndo("retry");
    await expect.poll(() => recoveryEntries()).toHaveLength(0);
    expect({
      committed,
      retained: retained(SERVER_ID, "retry"),
      row: storedWorkspace(SERVER_ID, "retry"),
    }).toEqual({ committed: [], retained: false, row: workspace("retry") });
  });

  it("keeps a failed Undo retryable when its archived row arrives late and listed", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "late-listed");
    const target = { serverId: SERVER_ID, workspaceId: "late-listed" };

    const archive = startArchive({ host, toast, workspaceId: "late-listed", committed });
    expect(storedWorkspace(SERVER_ID, "late-listed")).toBeUndefined();

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequested("late-listed")).toBe(true);
    expect(storedWorkspace(SERVER_ID, "late-listed")).toEqual(workspace("late-listed"));

    host.failUndo("late-listed", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);
    expect(recoveryEntries()).toHaveLength(1);
    expect(recoveryEntries()[0]).toMatchObject({ retryable: false, retrying: false });

    // The failed undo's intent has settled, so a late active upsert is accepted.
    getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [workspace("late-listed")]);
    expect(storedWorkspace(SERVER_ID, "late-listed")).toEqual(workspace("late-listed"));

    host.finishArchive("late-listed");
    await archive;

    const [entry] = recoveryEntries();
    expect(entry).toMatchObject({
      key: `${SERVER_ID}:late-listed`,
      workspaceId: "late-listed",
      retryable: true,
      retrying: false,
    });
    expect({
      committed,
      retained: retained(SERVER_ID, "late-listed"),
      row: storedWorkspace(SERVER_ID, "late-listed"),
      undoRequests: host.undoRequests.filter((id) => id === "late-listed"),
    }).toEqual({
      committed: [],
      retained: true,
      row: workspace("late-listed"),
      undoRequests: ["late-listed"],
    });

    expect(retryWorkspaceArchiveRecovery({ ...target, token: entry.token })).toBe(true);
    expect(host.undoRequests.filter((id) => id === "late-listed")).toHaveLength(2);
    expect(recoveryEntries()[0]).toMatchObject({
      key: entry.key,
      token: entry.token,
      retryable: false,
      retrying: true,
    });

    host.failUndo("late-listed", new Error("Branch is still gone"));
    await expect.poll(() => recoveryEntries()[0]?.retryable).toBe(true);
    expect(recoveryEntries()).toHaveLength(1);
    expect(recoveryEntries()[0]).toMatchObject({
      key: entry.key,
      token: entry.token,
      retryable: true,
      retrying: false,
    });
    expect(retained(SERVER_ID, "late-listed")).toBe(true);

    expect(retryWorkspaceArchiveRecovery({ ...target, token: entry.token })).toBe(true);
    expect(host.undoRequests.filter((id) => id === "late-listed")).toHaveLength(3);
    host.finishUndo("late-listed");
    await expect.poll(() => recoveryEntries()).toHaveLength(0);
    await expect.poll(() => retained(SERVER_ID, "late-listed")).toBe(false);

    expect({
      committed,
      retained: retained(SERVER_ID, "late-listed"),
      row: storedWorkspace(SERVER_ID, "late-listed"),
    }).toEqual({ committed: [], retained: false, row: workspace("late-listed") });
  });

  it("keeps archive B's shortcut priority until terminal release", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "priority-a");
    seedWorkspace(SERVER_ID, "priority-b");

    const a = startArchive({ host, toast, workspaceId: "priority-a", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("priority-a", { canceled: true });
    await a;
    host.failUndo("priority-a", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);
    expect(recoveryEntries()).toHaveLength(1);
    expect(host.undoRequests.filter((id) => id === "priority-a")).toHaveLength(1);

    const b = startArchive({ host, toast, workspaceId: "priority-b", committed });
    host.finishArchive("priority-b");
    await b;
    expect(retained(SERVER_ID, "priority-b")).toBe(true);

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "priority-b")).toHaveLength(1);
    expect(host.undoRequests.filter((id) => id === "priority-a")).toHaveLength(1);

    host.finishUndo("priority-b");
    await expect.poll(() => retained(SERVER_ID, "priority-b")).toBe(false);
    expect(recoveryEntries().map((entry) => entry.workspaceId)).toEqual(["priority-a"]);

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "priority-a")).toHaveLength(2);
    host.finishUndo("priority-a");
    await expect.poll(() => recoveryEntries()).toHaveLength(0);
    expect(committed).toEqual([]);
  });

  it("keeps B priority across toast timeout until its commit releases", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "timeout-a");
    seedWorkspace(SERVER_ID, "timeout-b");

    const a = startArchive({ host, toast, workspaceId: "timeout-a", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("timeout-a", { canceled: true });
    await a;
    host.failUndo("timeout-a", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);

    const b = startArchive({ host, toast, workspaceId: "timeout-b", committed });
    host.finishArchive("timeout-b");
    await b;
    toast.timeOut();
    expect(committed).toEqual(["timeout-b"]);
    expect(recoveryEntries().map((entry) => entry.workspaceId)).toEqual(["timeout-a"]);

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "timeout-a")).toHaveLength(2);
    host.finishUndo("timeout-a");
    await expect.poll(() => recoveryEntries()).toHaveLength(0);
  });

  it("keeps B priority after toast timeout while its archive is pending", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "pending-a");
    seedWorkspace(SERVER_ID, "pending-b");

    const a = startArchive({ host, toast, workspaceId: "pending-a", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("pending-a", { canceled: true });
    await a;
    host.failUndo("pending-a", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);

    const b = startArchive({ host, toast, workspaceId: "pending-b", committed });
    toast.timeOut();
    expect(undoLatestWorkspaceArchive()).toBe(false);
    expect(host.undoRequests.filter((id) => id === "pending-a")).toHaveLength(1);

    host.finishArchive("pending-b");
    await b;
    expect(committed).toEqual(["pending-b"]);
    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "pending-a")).toHaveLength(2);
    host.finishUndo("pending-a");
    await expect.poll(() => recoveryEntries()).toHaveLength(0);
  });

  it("retries the oldest of multiple independent recovery owners without retry-all", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "multi-a");
    seedWorkspace(SERVER_ID, "multi-b");

    const a = startArchive({ host, toast, workspaceId: "multi-a", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("multi-a", { canceled: true });
    await a;
    host.failUndo("multi-a", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);

    const b = startArchive({ host, toast, workspaceId: "multi-b", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("multi-b", { canceled: true });
    await b;
    host.failUndo("multi-b", new Error("Branch is gone"));
    await expect.poll(() => recoveryEntries()).toHaveLength(2);

    expect(recoveryEntries().map((entry) => entry.workspaceId)).toEqual(["multi-a", "multi-b"]);
    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "multi-a")).toHaveLength(2);
    expect(host.undoRequests.filter((id) => id === "multi-b")).toHaveLength(1);
    host.finishUndo("multi-a");
    await expect.poll(() => recoveryEntries()).toHaveLength(1);

    expect(recoveryEntries()[0]?.workspaceId).toBe("multi-b");
    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "multi-b")).toHaveLength(2);
    host.finishUndo("multi-b");
    await expect.poll(() => recoveryEntries()).toHaveLength(0);
    expect(committed).toEqual([]);
  });

  it("ignores a stale recovery token after same-workspace supersede", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    seedWorkspace(SERVER_ID, "stale");
    const target = { serverId: SERVER_ID, workspaceId: "stale" };

    const first = startArchive({ host, toast, workspaceId: "stale", committed });
    undoLatestWorkspaceArchive();
    host.finishArchive("stale", { canceled: true });
    await first;
    host.failUndo("stale", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);
    expect(recoveryEntries()).toHaveLength(1);
    const [entry] = recoveryEntries();
    expect(host.undoRequests.filter((id) => id === "stale")).toHaveLength(1);

    const successor = startArchive({ host, toast, workspaceId: "stale", committed });
    expect(recoveryEntries()).toHaveLength(0);
    expect(retryWorkspaceArchiveRecovery({ ...target, token: entry.token })).toBe(false);
    expect(host.undoRequests.filter((id) => id === "stale")).toHaveLength(1);

    host.finishArchive("stale");
    await successor;
    toast.timeOut();
    expect({ committed, retained: retained(SERVER_ID, "stale") }).toEqual({
      committed: ["stale"],
      retained: false,
    });
  });
});

describe("archiveWorkspacesWithUndo", () => {
  it("hides every workspace in the batch and undoes all of them together", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    expect(storedWorkspace(SERVER_ID, "a")).toBeUndefined();
    expect(storedWorkspace(SERVER_ID, "b")).toBeUndefined();
    expect(toast.shownTestID).toBe("workspace-archived-toast");

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({
      a: storedWorkspace(SERVER_ID, "a"),
      b: storedWorkspace(SERVER_ID, "b"),
      undoA: host.undoRequested("a"),
      undoB: host.undoRequested("b"),
      toast: toast.shownTestID,
    }).toEqual({
      a: workspace("a"),
      b: workspace("b"),
      undoA: true,
      undoB: true,
      toast: null,
    });

    host.finishArchive("a", { canceled: true });
    host.finishArchive("b", { canceled: true });
    await expect(batch.then((result) => result.failures)).resolves.toEqual([]);
    host.finishUndo("a");
    host.finishUndo("b");
    expect(committed).toEqual([]);
  });

  it("commits every workspace in the batch when the toast times out", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    host.finishArchive("a");
    host.finishArchive("b");
    await expect(batch.then((result) => result.failures)).resolves.toEqual([]);
    expect(committed).toEqual([]);

    toast.timeOut();
    expect(committed).toEqual(["a", "b"]);
  });

  it("notes on the Undo toast a directory the host archived but could not remove", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a", {
      directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY: resource busy" },
    });
    await archive;

    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
      undone: undoLatestWorkspaceArchive(),
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      undone: true,
    });
  });

  it("shows the directory left behind on its own toast once Undo has closed", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    toast.timeOut();
    host.finishArchive("a", {
      directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" },
    });
    await archive;

    expect({ variant: toast.shownVariant, message: toast.shownMessage }).toEqual({
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
    });
  });

  it("holds a folder left behind by an older archive until a newer archive's Undo is gone", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const first = startArchive({ host, toast, workspaceId: "a", committed });
    const second = startArchive({ host, toast, workspaceId: "b", committed });
    host.finishArchive("a", {
      directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" },
    });
    await first;
    const whileUndoIsUp = {
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    };
    toast.timeOut();

    expect({
      whileUndoIsUp,
      afterUndoIsGone: { variant: toast.shownVariant, message: toast.shownMessage },
      committed,
    }).toEqual({
      whileUndoIsUp: { toast: "workspace-archived-toast", variant: "default", message: null },
      afterUndoIsGone: {
        variant: "warning",
        message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      },
      committed: ["a"],
    });
    host.finishArchive("b");
    await second;
  });

  it("lists every folder one batch leaves behind on its Undo toast", async () => {
    const host = createClient();
    const toast = createToastHost();
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => {},
    });

    const batch = archiveWorkspacesWithUndo({
      entries: [entry("a"), entry("b")],
      toast: toast.api,
    });
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    host.finishArchive("b", { directoryLeftBehind: { path: "/repo/project/b", reason: "EBUSY" } });
    await batch;

    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
      undone: undoLatestWorkspaceArchive(),
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "warning",
      message: [
        "Workspace archived. Its folder is still on disk: /repo/project/a",
        "Workspace archived. Its folder is still on disk: /repo/project/b",
      ].join("\n"),
      undone: true,
    });
  });

  it("lists every folder left behind while a newer archive's Undo was up on one toast", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const first = startArchive({ host, toast, workspaceId: "a", committed });
    const second = startArchive({ host, toast, workspaceId: "b", committed });
    const third = startArchive({ host, toast, workspaceId: "c", committed });
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    host.finishArchive("b", { directoryLeftBehind: { path: "/repo/project/b", reason: "EBUSY" } });
    await Promise.all([first, second]);
    toast.timeOut();

    expect({ variant: toast.shownVariant, message: toast.shownMessage }).toEqual({
      variant: "warning",
      message: [
        "Workspace archived. Its folder is still on disk: /repo/project/a",
        "Workspace archived. Its folder is still on disk: /repo/project/b",
      ].join("\n"),
    });
    host.finishArchive("c");
    await third;
  });

  it("adds more workspaces to a batch whose Undo is up, and one Undo restores all of them", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => committed.push(workspaceId),
    });

    const batch = archiveWorkspacesWithUndo({ entries: [entry("a")], toast: toast.api });
    host.finishArchive("a");
    const first = await batch;
    const more = first.archiveMore([entry("b")]);
    host.finishArchive("b");
    await more;

    expect({
      rows: [storedWorkspace(SERVER_ID, "a"), storedWorkspace(SERVER_ID, "b")],
      undone: undoLatestWorkspaceArchive(),
      undoA: host.undoRequested("a"),
      undoB: host.undoRequested("b"),
      committed,
    }).toEqual({
      rows: [undefined, undefined],
      undone: true,
      undoA: true,
      undoB: true,
      committed: [],
    });
  });

  it("gives more workspaces their own Undo once the batch's Undo is gone", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => committed.push(workspaceId),
    });

    const batch = archiveWorkspacesWithUndo({ entries: [entry("a")], toast: toast.api });
    host.finishArchive("a");
    const first = await batch;
    toast.timeOut();
    const more = first.archiveMore([entry("b")]);
    host.finishArchive("b");
    await more;

    expect({
      toast: toast.shownTestID,
      undone: undoLatestWorkspaceArchive(),
      undoA: host.undoRequested("a"),
      undoB: host.undoRequested("b"),
      committed,
    }).toEqual({
      toast: "workspace-archived-toast",
      undone: true,
      undoA: false,
      undoB: true,
      committed: ["a"],
    });
  });

  it("hands a blocked archive back with the host's warnings and closes its toast", async () => {
    const host = createClient();
    const toast = createToastHost();
    const warnings = [{ code: "agents.running", params: { count: 1 }, message: "1 agent." }];

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a", { error: "1 agent.", warnings });

    await expect(archive).rejects.toBeInstanceOf(WorkspaceArchiveBlockedError);
    expect({ toast: toast.shownTestID, row: storedWorkspace(SERVER_ID, "a") }).toEqual({
      toast: null,
      row: workspace("a"),
    });
  });

  it("restores only the failed workspace on partial failure and keeps undo open when surfacing the error", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    host.finishArchive("a");
    host.finishArchive("b", { error: "busy" });
    const { failures, showPartialFailure } = await batch;

    expect(failures).toHaveLength(1);
    expect(failures[0]?.workspace.workspaceId).toBe("b");
    expect(storedWorkspace(SERVER_ID, "a")).toBeUndefined();
    expect(storedWorkspace(SERVER_ID, "b")).toEqual(workspace("b"));

    // Updating the toast with the partial-failure error must not dismiss Undo or commit "a".
    expect(showPartialFailure("busy")).toBe(true);
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      committed,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "error",
      committed: [],
    });

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({ undoA: host.undoRequested("a"), undoB: host.undoRequested("b") }).toEqual({
      undoA: true,
      undoB: false,
    });
    expect(committed).toEqual([]);
  });

  it("commits surviving workspaces once a partial-failure undo toast times out", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    host.finishArchive("a");
    host.finishArchive("b", { error: "busy" });
    const { showPartialFailure } = await batch;

    expect(showPartialFailure("busy")).toBe(true);
    expect(committed).toEqual([]);

    toast.timeOut();
    expect(committed).toEqual(["a"]);
    expect(undoLatestWorkspaceArchive()).toBe(false);
  });
  it("retains only a failed batch Undo owner and retries that exact workspace", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    const batch = archiveWorkspacesWithUndo({
      entries: ["a", "b"].map((workspaceId) => ({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId },
        onArchiveCommitted: () => committed.push(workspaceId),
      })),
      toast: toast.api,
    });

    expect(undoLatestWorkspaceArchive()).toBe(true);
    host.finishArchive("a", { canceled: true });
    host.finishArchive("b", { canceled: true });
    await expect(batch.then((result) => result.failures)).resolves.toEqual([]);
    host.failUndo("a", new Error("Branch is gone"));
    host.finishUndo("b");
    await expect.poll(() => recoveryEntries()).toMatchObject([{ workspaceId: "a" }]);
    await expect.poll(() => retained(SERVER_ID, "b")).toBe(false);
    expect(retained(SERVER_ID, "a")).toBe(true);
    const entry = recoveryEntries()[0]!;
    const target = { serverId: SERVER_ID, workspaceId: "a" };
    expect(retryWorkspaceArchiveRecovery({ ...target, token: entry.token + 1 })).toBe(false);
    expect(retryWorkspaceArchiveRecovery({ ...target, token: entry.token })).toBe(true);
    expect(host.undoRequests).toEqual(["a", "b", "a"]);
    host.finishUndo("a");
    await expect.poll(() => retained(SERVER_ID, "a")).toBe(false);
    expect(recoveryEntries()).toEqual([]);
    expect(committed).toEqual([]);
  });
  it("keeps a restoring batch ahead of older recovery until every member settles", async () => {
    const host = createClient();
    const toast = createToastHost();
    seedWorkspace(SERVER_ID, "older-recovery");
    const older = startArchive({ host, toast, workspaceId: "older-recovery", committed: [] });
    expect(undoLatestWorkspaceArchive()).toBe(true);
    host.finishArchive("older-recovery", { canceled: true });
    await older;
    host.failUndo("older-recovery", new Error("Branch is gone"));
    await expect.poll(() => recoveryEntries()[0]?.retryable).toBe(true);
    const batch = archiveWorkspacesWithUndo({
      entries: ["a", "b"].map((workspaceId) => ({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId },
        onArchiveCommitted: () => {},
      })),
      toast: toast.api,
    });
    host.finishArchive("a");
    host.finishArchive("b");
    await batch;
    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(undoLatestWorkspaceArchive()).toBe(false);
    host.finishUndo("a");
    await expect.poll(() => retained(SERVER_ID, "a")).toBe(false);
    expect(undoLatestWorkspaceArchive()).toBe(false);
    expect(host.undoRequests.filter((id) => id === "older-recovery")).toHaveLength(1);
    host.finishUndo("b");
    await expect.poll(() => retained(SERVER_ID, "b")).toBe(false);
    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests.filter((id) => id === "older-recovery")).toHaveLength(2);
    host.finishUndo("older-recovery");
    await expect.poll(() => recoveryEntries()).toEqual([]);
  });

  it("excludes a canceled batch archive from the remaining Undo", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    const batch = archiveWorkspacesWithUndo({
      entries: ["a", "b"].map((workspaceId) => ({
        client: host.client,
        workspace: { serverId: SERVER_ID, workspaceId },
        onArchiveCommitted: () => committed.push(workspaceId),
      })),
      toast: toast.api,
    });
    host.finishArchive("a", { canceled: true });
    host.finishArchive("b");
    await expect(batch.then((result) => result.failures)).resolves.toEqual([]);
    expect(retained(SERVER_ID, "a")).toBe(false);
    expect(retained(SERVER_ID, "b")).toBe(true);
    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect(host.undoRequests).toEqual(["b"]);
    host.finishUndo("b");
    await expect.poll(() => retained(SERVER_ID, "b")).toBe(false);
    expect(committed).toEqual([]);
  });

  it("combines partialFailure and directoryLeftBehind in one batch without overwriting or downgrading error", async () => {
    const host = createClient();
    const toast = createToastHost();
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => {},
    });

    // Order 1: directoryLeftBehind arrives first, then showPartialFailure is called.
    const firstBatch = archiveWorkspacesWithUndo({
      entries: [entry("a"), entry("b")],
      toast: toast.api,
    });
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    host.finishArchive("b", { error: "busy" });
    const firstResult = await firstBatch;
    expect(firstResult.showPartialFailure("busy")).toBe(true);
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "error",
      message: "busy\nWorkspace archived. Its folder is still on disk: /repo/project/a",
    });
    toast.timeOut();

    // Order 2: showPartialFailure is set first, then another entry finishes with directoryLeftBehind.
    getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [
      workspace("a"),
      workspace("b"),
      workspace("c"),
    ]);
    const secondBatch = archiveWorkspacesWithUndo({
      entries: [entry("a"), entry("b")],
      toast: toast.api,
    });
    host.finishArchive("a");
    host.finishArchive("b", { error: "disk full" });
    const secondResult = await secondBatch;
    expect(secondResult.showPartialFailure("disk full")).toBe(true);
    const joined = secondResult.archiveMore([entry("c")]);
    host.finishArchive("c", { directoryLeftBehind: { path: "/repo/project/c", reason: "EBUSY" } });
    await joined;
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "error",
      message: "disk full\nWorkspace archived. Its folder is still on disk: /repo/project/c",
    });
  });

  it("isolates undo toasts and deferred folder notices across separate toast hosts", async () => {
    const host = createClient();
    const sidebarToast = createToastHost();
    const appShellToast = createToastHost();

    // Sidebar opens archive "a", then supersedes it with "b" so "a" is closed while "b" owns sidebarToast.
    const sidebarFirst = startArchive({
      host,
      toast: sidebarToast,
      workspaceId: "a",
      committed: [],
    });
    const sidebarSecond = startArchive({
      host,
      toast: sidebarToast,
      workspaceId: "b",
      committed: [],
    });
    // App shell opens its own archive "c" on appShellToast.
    const appShellArchive = startArchive({
      host,
      toast: appShellToast,
      workspaceId: "c",
      committed: [],
    });

    // "a" finishes late with a folder left behind -> held on sidebarToast (not shown yet).
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await sidebarFirst;

    // "b" finishes with a folder left behind -> still owns sidebarToast even though appShellToast opened later!
    host.finishArchive("b", { directoryLeftBehind: { path: "/repo/project/b", reason: "EBUSY" } });
    await sidebarSecond;

    expect({
      sidebar: {
        toast: sidebarToast.shownTestID,
        variant: sidebarToast.shownVariant,
        message: sidebarToast.shownMessage,
      },
      appShell: {
        toast: appShellToast.shownTestID,
        variant: appShellToast.shownVariant,
        message: appShellToast.shownMessage,
      },
    }).toEqual({
      sidebar: {
        toast: "workspace-archived-toast",
        variant: "warning",
        message: "Workspace archived. Its folder is still on disk: /repo/project/b",
      },
      appShell: {
        toast: "workspace-archived-toast",
        variant: "default",
        message: null,
      },
    });

    // Closing appShellToast's Undo must NOT flush sidebarToast's held note or clobber sidebarToast.
    host.finishArchive("c");
    await appShellArchive;
    appShellToast.timeOut();
    expect(appShellToast.shownMessage).toBeNull();
    expect(sidebarToast.shownTestID).toBe("workspace-archived-toast");

    // Closing sidebarToast's Undo flushes sidebarToast's held note on sidebarToast with readable duration.
    sidebarToast.timeOut();
    expect({
      variant: sidebarToast.shownVariant,
      message: sidebarToast.shownMessage,
      durationMs: sidebarToast.shownDurationMs,
    }).toEqual({
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      durationMs: 5000,
    });
  });

  it("gives standalone and held directoryLeftBehind notices an explicit readable duration (>= 5000ms)", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    toast.timeOut();
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await archive;

    expect(toast.shownDurationMs).toBeGreaterThanOrEqual(5000);
  });

  it("re-surfaces a directoryLeftBehind arriving near the end of the Undo window once Undo closes", async () => {
    vi.useFakeTimers();
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    vi.advanceTimersByTime(5900);
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await archive;

    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
    });

    // When the Undo window expires 100ms later, the late notice gets its own readable 5s toast.
    toast.timeOut();
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
      durationMs: toast.shownDurationMs,
    }).toEqual({
      toast: null,
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      durationMs: 5000,
    });
  });

  it("does not overwrite a replacing error toast with a late folder warning, and shows the warning after the error dismisses", async () => {
    vi.useFakeTimers();
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    vi.advanceTimersByTime(5900);
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await archive;

    // Another action reports an error on the same toast host, replacing the Undo toast.
    toast.api.error("Host disconnected");
    expect({
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      variant: "error",
      message: "Host disconnected",
    });

    // Once the error toast dismisses, the queued folder warning appears for a full 5s.
    toast.timeOut();
    expect({
      variant: toast.shownVariant,
      message: toast.shownMessage,
      durationMs: toast.shownDurationMs,
    }).toEqual({
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      durationMs: 5000,
    });
  });
});
