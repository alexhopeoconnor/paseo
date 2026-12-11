import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CANDIDATE_KEY = "paseo-drafts-owned";
const LEGACY_KEY = "paseo-drafts";

const storageState = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    legacyReadCount: 0,
    legacyReadFailures: 0,
    legacyReadGate: null as null | {
      started: () => void;
      wait: Promise<void>;
      release: () => void;
    },
    activeReadRelease: null as null | (() => void),
    onLegacyRead: null as null | ((readIndex: number) => void),
    failCandidateWrites: 0,
    rawStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === CANDIDATE_KEY && storageState.failCandidateWrites > 0) {
          storageState.failCandidateWrites -= 1;
          throw new Error("candidate storage unavailable");
        }
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
      clear: () => {
        values.clear();
      },
    },
  };
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => {
      if (key !== LEGACY_KEY) return storageState.values.get(key) ?? null;
      storageState.legacyReadCount += 1;
      const readIndex = storageState.legacyReadCount;
      const gate = storageState.legacyReadGate;
      if (gate) {
        storageState.legacyReadGate = null;
        storageState.activeReadRelease = gate.release;
        gate.started();
        await gate.wait;
        storageState.activeReadRelease = null;
      }
      storageState.onLegacyRead?.(readIndex);
      if (storageState.legacyReadFailures > 0) {
        storageState.legacyReadFailures -= 1;
        throw new Error("transient legacy read failure");
      }
      return storageState.values.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      if (key === CANDIDATE_KEY && storageState.failCandidateWrites > 0) {
        storageState.failCandidateWrites -= 1;
        throw new Error("candidate storage unavailable");
      }
      storageState.values.set(key, value);
    },
    removeItem: async (key: string) => {
      storageState.values.delete(key);
    },
  },
}));

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function installWebStorage(): void {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: globalThis,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storageState.rawStorage,
  });
}

function uninstallWebStorage(): void {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, "window", originalWindowDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
  if (originalLocalStorageDescriptor) {
    Object.defineProperty(globalThis, "localStorage", originalLocalStorageDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
}

function envelope(state: unknown, version: number): string {
  return JSON.stringify({ state, version });
}

function draftRecord(text: string) {
  return {
    input: { text, attachments: [] },
    lifecycle: "active" as const,
    updatedAt: 1,
    version: 1,
  };
}

function legacyEnvelope(text: string, version = 9): string {
  return envelope(
    {
      drafts: { "agent:legacy": draftRecord(text) },
      createModalDraft: null,
    },
    version,
  );
}

function candidateText(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = JSON.parse(raw) as {
    state?: { drafts?: Record<string, { input?: { text?: string } }> };
  };
  return parsed.state?.drafts?.["agent:legacy"]?.input?.text ?? null;
}

let loadedFlushes: Array<() => Promise<void>> = [];
let drainingFlushes: Array<() => Promise<void>> = [];

async function loadStore(options: { web: boolean }) {
  if (options.web) installWebStorage();
  else uninstallWebStorage();
  vi.resetModules();
  const module = await import("./index");
  loadedFlushes.push(module.flushDraftPersistStorage);
  return {
    ...module,
    store: module.useDraftStore,
    version: (await import("./state")).DRAFT_STORE_VERSION,
  };
}

async function waitForHydration(store: { persist: { hasHydrated: () => boolean } }): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!store.persist.hasHydrated()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for draft hydration");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  storageState.activeReadRelease?.();
  storageState.activeReadRelease = null;
  storageState.legacyReadGate = null;
  // Let every previously imported module finish its hydration finalizer and cancel its
  // persistence timer before the shared backing map is reused.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const before = JSON.stringify([...storageState.values.entries()]);
    await Promise.all(
      drainingFlushes.map(async (flush) => {
        try {
          await flush();
        } catch {}
      }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (before === JSON.stringify([...storageState.values.entries()])) break;
  }
  drainingFlushes = loadedFlushes.slice();
  loadedFlushes = [];
  storageState.values.clear();
  storageState.legacyReadCount = 0;
  storageState.legacyReadFailures = 0;
  storageState.legacyReadGate = null;
  storageState.onLegacyRead = null;
  storageState.failCandidateWrites = 0;
});

afterEach(() => {
  storageState.activeReadRelease?.();
  storageState.legacyReadGate = null;
  drainingFlushes = loadedFlushes.slice();
  uninstallWebStorage();
});

describe.each([
  { label: "web synchronous initialize", web: true },
  { label: "serialized native initialize", web: false },
])("candidate draft bootstrap: $label", ({ web }) => {
  it("keeps a fresh peer occurrence saved while the initial legacy read is pending", async () => {
    storageState.values.set(LEGACY_KEY, legacyEnvelope("legacy draft"));
    const legacyStarted = deferred();
    const releaseLegacyRead = deferred();
    storageState.legacyReadGate = {
      started: legacyStarted.resolve,
      wait: releaseLegacyRead.promise,
      release: releaseLegacyRead.resolve,
    };

    const { store } = await loadStore({ web });
    await legacyStarted.promise;

    // Another candidate window completes bootstrap and saves a newer occurrence while this
    // window is still awaiting the legacy bytes.
    const peerFresh = envelope(
      {
        drafts: {
          "agent:legacy": {
            ...draftRecord("fresh peer draft"),
            updatedAt: 2,
            draftOccurrenceKey: "occurrence-peer",
          },
        },
        createModalDraft: null,
      },
      9,
    );
    storageState.values.set(CANDIDATE_KEY, peerFresh);
    releaseLegacyRead.resolve();

    await waitForHydration(store);

    expect(store.getState().getDraftInput("agent:legacy")?.text).toBe("fresh peer draft");
    expect(candidateText(storageState.values.get(CANDIDATE_KEY) ?? null)).toBe("fresh peer draft");
    const legacyRaw = storageState.values.get(LEGACY_KEY);
    expect(legacyRaw).toBe(legacyEnvelope("legacy draft"));
    expect(JSON.parse(legacyRaw ?? "{}").state.drafts["agent:legacy"].input.text).toBe(
      "legacy draft",
    );
  }, 20_000);

  it.each([6, 7, 8, 9])(
    "bootstraps a v%s legacy envelope once and ignores later stale legacy writes",
    async (version) => {
      const legacyRaw = legacyEnvelope(`v${version} legacy draft`, version);
      storageState.values.set(LEGACY_KEY, legacyRaw);
      const first = await loadStore({ web });
      await waitForHydration(first.store);

      expect(first.store.getState().getDraftInput("agent:legacy")?.text).toBe(
        `v${version} legacy draft`,
      );
      const bootstrappedRaw = storageState.values.get(CANDIDATE_KEY);
      expect(JSON.parse(bootstrappedRaw ?? "{}").version).toBe(first.version);
      expect(storageState.values.get(LEGACY_KEY)).toBe(legacyRaw);

      const record = first.store.getState().drafts["agent:legacy"];
      first.store.getState().saveDraftInput({
        draftKey: "agent:legacy",
        draft: { text: `candidate after v${version} bootstrap`, attachments: [] },
      });
      await first.flushDraftPersistStorageOrThrow();
      expect(first.store.getState().drafts["agent:legacy"]?.draftOccurrenceKey).not.toBe(
        record?.draftOccurrenceKey,
      );

      // A stale 0.19 window writes the legacy key after every candidate window has closed.
      const staleLegacy = legacyEnvelope("stale 0.19 draft", version);
      storageState.values.set(LEGACY_KEY, staleLegacy);

      // A later candidate window must hydrate the candidate occurrence and never rewrite or
      // delete the legacy source.
      const second = await loadStore({ web });
      await waitForHydration(second.store);
      expect(second.store.getState().getDraftInput("agent:legacy")?.text).toBe(
        `candidate after v${version} bootstrap`,
      );
      expect(storageState.values.get(CANDIDATE_KEY)).toContain(
        `candidate after v${version} bootstrap`,
      );
      expect(storageState.values.get(LEGACY_KEY)).toBe(staleLegacy);
    },
  );

  it("recovers after a transient legacy read failure without caching an unread source", async () => {
    storageState.values.set(LEGACY_KEY, legacyEnvelope("recoverable legacy draft"));
    storageState.legacyReadFailures = 1;
    const first = await loadStore({ web });
    await waitForHydration(first.store);

    expect(first.store.getState().getDraftInput("agent:legacy")).toBeUndefined();
    expect(storageState.values.has(CANDIDATE_KEY)).toBe(false);
    expect(storageState.values.get(LEGACY_KEY)).toBe(legacyEnvelope("recoverable legacy draft"));

    await first.store.persist.rehydrate();
    await waitForHydration(first.store);

    expect(first.store.getState().getDraftInput("agent:legacy")?.text).toBe(
      "recoverable legacy draft",
    );
    expect(candidateText(storageState.values.get(CANDIDATE_KEY) ?? null)).toBe(
      "recoverable legacy draft",
    );
    expect(storageState.values.get(LEGACY_KEY)).toBe(legacyEnvelope("recoverable legacy draft"));
  });

  it("revalidates when legacy bytes change between the validated read and the cached raw view", async () => {
    storageState.values.set(LEGACY_KEY, legacyEnvelope("legacy X"));
    const changed = legacyEnvelope("legacy Y");
    storageState.onLegacyRead = (readIndex) => {
      if (readIndex === 2) storageState.values.set(LEGACY_KEY, changed);
    };
    const first = await loadStore({ web });
    await waitForHydration(first.store);

    expect(storageState.values.has(CANDIDATE_KEY)).toBe(false);
    expect(storageState.values.get(LEGACY_KEY)).toBe(changed);

    storageState.onLegacyRead = null;
    await first.store.persist.rehydrate();
    await waitForHydration(first.store);

    expect(first.store.getState().getDraftInput("agent:legacy")?.text).toBe("legacy Y");
    expect(candidateText(storageState.values.get(CANDIDATE_KEY) ?? null)).toBe("legacy Y");
  });

  it("retries a failed bootstrap write after the backing storage recovers", async () => {
    const legacyRaw = legacyEnvelope("legacy survives write failure");
    storageState.values.set(LEGACY_KEY, legacyRaw);
    storageState.failCandidateWrites = 1;
    const { store } = await loadStore({ web });
    await waitForHydration(store);

    expect(storageState.values.has(CANDIDATE_KEY)).toBe(false);
    expect(storageState.values.get(LEGACY_KEY)).toBe(legacyRaw);

    await store.persist.rehydrate();

    expect(store.getState().getDraftInput("agent:legacy")?.text).toBe(
      "legacy survives write failure",
    );
    expect(candidateText(storageState.values.get(CANDIDATE_KEY) ?? null)).toBe(
      "legacy survives write failure",
    );
    expect(storageState.values.get(LEGACY_KEY)).toBe(legacyRaw);
  });

  it("fails closed on ordinary writes while bootstrap remains unresolved", async () => {
    const legacyRaw = legacyEnvelope("legacy survives write failure");
    storageState.values.set(LEGACY_KEY, legacyRaw);
    storageState.failCandidateWrites = 1;
    const { store, flushDraftPersistStorageOrThrow } = await loadStore({ web });
    await waitForHydration(store);

    expect(storageState.values.has(CANDIDATE_KEY)).toBe(false);

    store.getState().saveDraftInput({
      draftKey: "agent:legacy",
      draft: { text: "must not replace legacy bytes", attachments: [] },
    });
    await expect(flushDraftPersistStorageOrThrow()).rejects.toThrow(/bootstrap/i);
    expect(storageState.values.has(CANDIDATE_KEY)).toBe(false);
    expect(storageState.values.get(LEGACY_KEY)).toBe(legacyRaw);
  });

  it("converges drafts saved by two already-initialized windows", async () => {
    storageState.values.set(LEGACY_KEY, legacyEnvelope("legacy draft"));
    const first = await loadStore({ web });
    await waitForHydration(first.store);
    first.store.getState().saveDraftInput({
      draftKey: "agent:first",
      draft: { text: "first window", attachments: [] },
    });
    await first.flushDraftPersistStorageOrThrow();

    const second = await loadStore({ web });
    await waitForHydration(second.store);
    expect(second.store.getState().getDraftInput("agent:first")?.text).toBe("first window");
    second.store.getState().saveDraftInput({
      draftKey: "agent:second",
      draft: { text: "second window", attachments: [] },
    });
    await second.flushDraftPersistStorageOrThrow();
    const secondRaw = storageState.values.get(CANDIDATE_KEY);
    if (!secondRaw) throw new Error("Expected second window candidate bytes");

    expect(first.applyPersistedDraftStorageUpdate(secondRaw)).toBe(true);
    expect(first.store.getState().getDraftInput("agent:first")?.text).toBe("first window");
    expect(first.store.getState().getDraftInput("agent:second")?.text).toBe("second window");
    expect(first.store.getState().drafts["agent:first"]?.draftOccurrenceKey).toBeTruthy();
    expect(first.store.getState().drafts["agent:second"]?.draftOccurrenceKey).toBeTruthy();
    expect(storageState.values.get(LEGACY_KEY)).toBe(legacyEnvelope("legacy draft"));
  });
});
