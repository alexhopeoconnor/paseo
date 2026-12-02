import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import type { StreamItem } from "@/types/stream";
import type { DisclosureTriggerEdge, StreamRenderInput, StreamViewportHandle } from "./strategy";
import { createWebStreamStrategy } from "./strategy-web";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const VIEWPORT_HEIGHT = 100;
const ROW_HEIGHT = 40;

// A row's height comes from its text, so a disclosure that opens or grows a row is a new item
// for that row, as it is in the app.
function row(index: number, height = ROW_HEIGHT): Extract<StreamItem, { kind: "user_message" }> {
  return {
    kind: "user_message",
    id: `message-${index}`,
    text: String(height),
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  };
}

function assistantRow(
  index: number,
  height = ROW_HEIGHT,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id: `assistant-${index}`,
    text: String(height),
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  };
}

function thoughtRow(index: number, height = ROW_HEIGHT): Extract<StreamItem, { kind: "thought" }> {
  return {
    kind: "thought",
    id: `thought-${index}`,
    text: String(height),
    status: "ready",
    timestamp: new Date(`2026-04-20T00:00:${String(index % 60).padStart(2, "0")}.000Z`),
  };
}

const rowStyleByHeight = new Map<number, { height: number }>();

function renderRow(item: StreamItem) {
  const height =
    item.kind === "user_message" || item.kind === "assistant_message" || item.kind === "thought"
      ? Number(item.text)
      : ROW_HEIGHT;
  let style = rowStyleByHeight.get(height);
  if (!style) {
    style = { height };
    rowStyleByHeight.set(height, style);
  }
  return <div style={style}>{item.id}</div>;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  host.style.cssText = `display:flex;flex-direction:column;width:500px;height:${VIEWPORT_HEIGHT}px`;
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

type OlderHistoryInput = Pick<
  StreamRenderInput,
  "onNearHistoryStart" | "hasOlderHistory" | "olderHistoryProgressKey"
>;

interface MountTimelineOptions {
  olderHistory?: OlderHistoryInput;
  isMobileBreakpoint?: boolean;
  historyVirtualized?: StreamItem[];
  viewportHeight?: number;
}

function mountTimeline(
  historyMounted: StreamItem[],
  {
    olderHistory,
    isMobileBreakpoint = true,
    historyVirtualized = [],
    viewportHeight = VIEWPORT_HEIGHT,
  }: MountTimelineOptions = {},
) {
  host.style.height = `${viewportHeight}px`;
  const strategy = createWebStreamStrategy({ isMobileBreakpoint });
  const viewportRef = React.createRef<StreamViewportHandle>();
  let currentInput: StreamRenderInput = {
    agentId: "agent",
    segments: { historyVirtualized, historyMounted, liveHead: [] },
    boundary: {
      hasVirtualizedHistory: historyVirtualized.length > 0,
      hasMountedHistory: historyMounted.length > 0,
      hasLiveHead: false,
    },
    renderers: {
      renderHistoryVirtualizedRow: renderRow,
      renderHistoryMountedRow: renderRow,
      renderLiveHeadRow: renderRow,
      renderLiveAuxiliary: () => null,
    },
    listEmptyComponent: null,
    viewportRef,
    routeBottomAnchorRequest: null,
    isAuthoritativeHistoryReady: true,
    onNearBottomChange: () => {},
    onNearHistoryStart: async () => true,
    isLoadingOlderHistory: false,
    hasOlderHistory: false,
    olderHistoryProgressKey: null,
    scrollEnabled: true,
    listStyle: null,
    baseListContentContainerStyle: null,
    forwardListContentContainerStyle: null,
    contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
    ...olderHistory,
  };
  const render = (
    segments: Partial<StreamRenderInput["segments"]>,
    overrides: Partial<Omit<StreamRenderInput, "segments">> = {},
  ) => {
    const nextSegments = { ...currentInput.segments, ...segments };
    currentInput = {
      ...currentInput,
      ...overrides,
      segments: nextSegments,
      boundary: {
        hasVirtualizedHistory: nextSegments.historyVirtualized.length > 0,
        hasMountedHistory: nextSegments.historyMounted.length > 0,
        hasLiveHead: nextSegments.liveHead.length > 0,
      },
    };
    root.render(strategy.render(currentInput));
  };
  act(() => render({}));

  const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
  if (!scrollContainer) throw new Error("Expected agent chat scroll container");
  const rowElement = (id: string) => {
    const element = host.querySelector<HTMLElement>(`[data-history-row-id="${id}"]`);
    if (!element) throw new Error(`Expected row ${id}`);
    return element;
  };

  return {
    render: (
      segments: Partial<StreamRenderInput["segments"]>,
      overrides?: Partial<Omit<StreamRenderInput, "segments">>,
    ) => act(() => render(segments, overrides)),
    retarget: (agentId: string, segments: Partial<StreamRenderInput["segments"]>) => {
      currentInput.agentId = agentId;
      act(() => render(segments));
    },
    hold: (rowId: string, apply: () => void, triggerEdge: DisclosureTriggerEdge = "top") =>
      act(() => viewportRef.current!.holdRow(rowId, apply, triggerEdge)),
    rowTop: (id: string) =>
      rowElement(id).getBoundingClientRect().top - scrollContainer.getBoundingClientRect().top,
    rowBottom: (id: string) =>
      rowElement(id).getBoundingClientRect().bottom - scrollContainer.getBoundingClientRect().top,
    scrollTo: (top: number) => {
      scrollContainer.scrollTop = top;
    },
    // A wheel listener runs before the browser applies the scroll the wheel causes.
    wheelUpTo: (top: number) => {
      scrollContainer.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1000 }));
      scrollContainer.scrollTop = top;
    },
    keyPageUpTo: (top: number, beforeDefaultScroll?: () => void) =>
      act(() => {
        scrollContainer.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }),
        );
        beforeDefaultScroll?.();
        scrollContainer.scrollTop = top;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }),
    distanceFromEnd: () =>
      scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop,
    scrollTop: () => scrollContainer.scrollTop,
    scrollUp: (distance: number) =>
      act(() => {
        scrollContainer.dispatchEvent(new WheelEvent("wheel", { deltaY: -distance }));
        scrollContainer.scrollTop -= distance;
        scrollContainer.dispatchEvent(new Event("scroll"));
      }),
    // Resize observers and the hold's settle run on animation frames.
    settle: (frames = 4) =>
      act(async () => {
        for (let frame = 0; frame < frames; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      }),
  };
}

// Firefox keeps fractional layout rects while its scroll offsets round, so a preserved
// position can differ by the strategy's own 0.5px correction threshold. Chromium snaps to
// whole pixels and stays exact; assert the contract instead of one engine's rounding.
const POSITION_TOLERANCE_PX = 0.5;

function expectPosition(actual: number, expected: number): void {
  expect(
    Math.abs(actual - expected),
    `expected ${actual} to be within ${POSITION_TOLERANCE_PX}px of ${expected}`,
  ).toBeLessThanOrEqual(POSITION_TOLERANCE_PX);
}

async function expectTimelineKeepsFollowingAfterIgnoredPageUp(
  dispatchKey: (scrollContainer: HTMLElement) => void,
): Promise<void> {
  const history = Array.from({ length: 80 }, (_, index) => row(index));
  const timeline = mountTimeline(history);
  await timeline.settle();
  const scrollContainer = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
  if (!scrollContainer) throw new Error("Expected agent chat scroll container");
  act(() => dispatchKey(scrollContainer));

  timeline.render({ liveHead: [row(80)] });
  await timeline.settle();
  expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
}

function preventKeyboardDefault(event: KeyboardEvent): void {
  event.preventDefault();
}

describe("web disclosure hold", () => {
  it.each([{ isMobileBreakpoint: true }, { isMobileBreakpoint: false }])(
    "keeps the reading position when mounted history becomes virtualized (compact: $isMobileBreakpoint)",
    async (options) => {
      const history = Array.from({ length: 80 }, (_, index) => row(index));
      const timeline = mountTimeline(history, options);
      await timeline.settle();
      timeline.scrollUp(600);
      await timeline.settle();
      const offset = timeline.scrollTop();
      const readingTop = timeline.rowTop("message-64");
      expect(offset).toBeGreaterThan(0);

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
      });
      await timeline.settle();

      expect(timeline.scrollTop()).toBe(offset);
      expectPosition(timeline.rowTop("message-64"), readingTop);
    },
  );

  it.each([{ isMobileBreakpoint: true }, { isMobileBreakpoint: false }])(
    "keeps the reader fixed when PageUp's default scroll follows its input evidence window (compact: $isMobileBreakpoint)",
    async (options) => {
      const history = Array.from({ length: 80 }, (_, index) => row(index));
      const timeline = mountTimeline(history, options);
      await timeline.settle();
      const initialOffset = timeline.scrollTop();
      let now = 0;
      const performanceNow = vi.spyOn(window.performance, "now").mockImplementation(() => now);
      try {
        timeline.keyPageUpTo(initialOffset - 600, () => {
          now = 1_000;
        });
      } finally {
        performanceNow.mockRestore();
      }
      await timeline.settle();
      const readingTop = timeline.rowTop("message-64");

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
        liveHead: [row(80)],
      });
      await timeline.settle();

      expectPosition(timeline.rowTop("message-64"), readingTop);
    },
  );

  it("keeps following when an inner control consumes PageUp", async () => {
    await expectTimelineKeepsFollowingAfterIgnoredPageUp((scrollContainer) => {
      const control = document.createElement("button");
      control.addEventListener("keydown", preventKeyboardDefault);
      scrollContainer.appendChild(control);
      control.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "PageUp" }),
      );
    });
  });

  it("keeps following when PageUp belongs to an editable field", async () => {
    await expectTimelineKeepsFollowingAfterIgnoredPageUp((scrollContainer) => {
      const input = document.createElement("input");
      scrollContainer.appendChild(input);
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
    });
  });

  it("keeps following when PageUp belongs to a nested scroll region", async () => {
    await expectTimelineKeepsFollowingAfterIgnoredPageUp((scrollContainer) => {
      const nested = document.createElement("div");
      nested.style.overflowY = "auto";
      Object.defineProperties(nested, {
        clientHeight: { configurable: true, value: 100 },
        scrollHeight: { configurable: true, value: 200 },
        scrollTop: { configurable: true, value: 20, writable: true },
      });
      scrollContainer.appendChild(nested);
      nested.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
    });
  });

  it.each([{ isMobileBreakpoint: true }, { isMobileBreakpoint: false }])(
    "keeps following output when mounted history becomes virtualized at the end (compact: $isMobileBreakpoint)",
    async (options) => {
      const history = Array.from({ length: 80 }, (_, index) => row(index));
      const timeline = mountTimeline(history, options);
      await timeline.settle();

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
      });
      await timeline.settle();
      expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

      timeline.render({
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
        liveHead: [row(80)],
      });
      await timeline.settle();
      expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
    },
  );

  it("keeps the trigger's top when an anchored toggle at the bottom opens rows below it, and stops following", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
    const triggerTop = timeline.rowTop("message-5");

    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 5), row(7, 200), history[5]!] }),
    );
    await timeline.settle();
    expectPosition(timeline.rowTop("message-5"), triggerTop);

    timeline.render({ liveHead: [row(8)] });
    await timeline.settle();
    expectPosition(timeline.rowTop("message-5"), triggerTop);
  });

  it("keeps the trigger's top when its row grows while following output", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    const triggerTop = timeline.rowTop("message-5");

    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 4), row(5, 240), history[5]!] }),
    );
    await timeline.settle();
    expectPosition(timeline.rowTop("message-5"), triggerTop);
  });

  // A long message's show more sits under the text it opens, on the bottom edge of its row.
  it("keeps the bottom of a bottom-trigger row through show more and show less while following output", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    const triggerBottom = timeline.rowBottom("message-5");

    timeline.hold(
      "message-5",
      () => timeline.render({ historyMounted: [...history.slice(0, 4), row(5, 240), history[5]!] }),
      "bottom",
    );
    await timeline.settle();
    expectPosition(timeline.rowBottom("message-5"), triggerBottom);

    timeline.hold("message-5", () => timeline.render({ historyMounted: history }), "bottom");
    await timeline.settle();
    expectPosition(timeline.rowBottom("message-5"), triggerBottom);
  });

  it("keeps the bottom of a bottom-trigger row through show more and show less when scrolled up", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    timeline.scrollTo(60);
    await timeline.settle();
    // message-2 is cut off at the top; message-3 is fully in view.
    for (const index of [2, 3]) {
      const triggerBottom = timeline.rowBottom(`message-${index}`);
      const grown = history.map((item, position) =>
        position === index - 1 ? row(index, 240) : item,
      );

      timeline.hold(`message-${index}`, () => timeline.render({ historyMounted: grown }), "bottom");
      await timeline.settle();
      expectPosition(timeline.rowBottom(`message-${index}`), triggerBottom);

      timeline.hold(
        `message-${index}`,
        () => timeline.render({ historyMounted: history }),
        "bottom",
      );
      await timeline.settle();
      expectPosition(timeline.rowBottom(`message-${index}`), triggerBottom);
    }
  });

  it("resumes following when collapsing an anchored row lands back at the end", async () => {
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 4), row(5, 240), history[5]!] }),
    );
    await timeline.settle();

    timeline.hold("message-5", () => timeline.render({ historyMounted: history }));
    await timeline.settle();

    timeline.render({ liveHead: [row(8)] });
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
  });
});

describe("web selection ownership", () => {
  it("releases the previous agent's selected rows when the viewport is retargeted", async () => {
    const history = Array.from({ length: 80 }, (_, index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    const scrollContainer = host.querySelector('[data-testid="agent-chat-scroll"]');
    const selectedRow = host.querySelector('[data-history-row-id="message-10"]')!;
    act(() => {
      const selection = document.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(selectedRow);
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const segments = {
      historyVirtualized: history.slice(0, 60),
      historyMounted: history.slice(60),
    };
    timeline.render(segments);
    await timeline.settle();
    expect(document.getSelection()?.isCollapsed).toBe(false);
    expect(host.querySelector('[data-history-row-id="message-10"]')).not.toBeNull();

    timeline.retarget("other-agent", segments);
    await timeline.settle();

    // Upstream retains the viewport element when an agent is retargeted.
    expect(host.querySelector('[data-testid="agent-chat-scroll"]')).toBe(scrollContainer);
    expect(document.getSelection()?.isCollapsed).toBe(true);
    expect(host.querySelector('[data-history-row-id="message-10"]')).toBeNull();
    timeline.render({ ...segments, liveHead: [row(80)] });
    await timeline.settle();
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);
  });

  it("pins only in-viewport rows from a multi-range selection", async () => {
    const history = Array.from({ length: 80 }, (_, index) => row(index));
    const timeline = mountTimeline(history);
    await timeline.settle();
    const row10 = host.querySelector('[data-history-row-id="message-10"]')!;
    const row14 = host.querySelector('[data-history-row-id="message-14"]')!;
    const editableRow = host.querySelector('[data-history-row-id="message-30"]')!;
    const editable = document.createElement("span");
    editable.contentEditable = "true";
    editable.textContent = "editor selection";
    editableRow.appendChild(editable);
    const outside = document.createElement("p");
    outside.textContent = "outside selection";
    document.body.appendChild(outside);

    const rangeForContents = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range;
    };
    const validStart = rangeForContents(row10);
    const validEnd = rangeForContents(row14);
    const editableRange = rangeForContents(editable.firstChild!);
    const externalRange = rangeForContents(outside);
    const selectionWithRanges = (ranges: Range[]) =>
      ({
        isCollapsed: false,
        anchorNode: outside.firstChild,
        focusNode: outside.firstChild,
        rangeCount: ranges.length,
        getRangeAt: (index: number) => ranges[index]!,
      }) as unknown as Selection;
    let selection = selectionWithRanges([validStart, validEnd, editableRange, externalRange]);
    const getSelection = vi.spyOn(document, "getSelection").mockImplementation(() => selection);
    try {
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      const segments = {
        historyVirtualized: history.slice(0, 60),
        historyMounted: history.slice(60),
      };
      timeline.render(segments);
      await timeline.settle();

      expect(host.querySelector('[data-history-row-id="message-10"]')).not.toBeNull();
      expect(host.querySelector('[data-history-row-id="message-12"]')).not.toBeNull();
      expect(host.querySelector('[data-history-row-id="message-14"]')).not.toBeNull();
      expect(host.querySelector('[data-history-row-id="message-30"]')).toBeNull();

      selection = selectionWithRanges([editableRange, externalRange]);
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      await timeline.settle();

      expect(host.querySelector('[data-history-row-id="message-10"]')).toBeNull();
      expect(host.querySelector('[data-history-row-id="message-12"]')).toBeNull();
      expect(host.querySelector('[data-history-row-id="message-14"]')).toBeNull();
    } finally {
      getSelection.mockRestore();
      document.getSelection()?.removeAllRanges();
      editable.remove();
      outside.remove();
    }
  });

  it("preserves a selection outside the viewport when its agent changes", async () => {
    const timeline = mountTimeline([row(1), row(2)]);
    const outside = document.createElement("p");
    outside.textContent = "editor selection";
    document.body.appendChild(outside);
    try {
      const selection = document.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(outside);
      selection.removeAllRanges();
      selection.addRange(range);
      timeline.retarget("other-agent", { historyMounted: [row(3)] });
      await timeline.settle();
      expect(selection.toString()).toBe("editor selection");
    } finally {
      document.getSelection()?.removeAllRanges();
      outside.remove();
    }
  });
});

describe("web history start", () => {
  it("loads older history when an upward wheel lands at the start after the reader stopped following", async () => {
    let olderHistoryLoads = 0;
    const history = [1, 2, 3, 4, 5, 6].map((index) => row(index));
    const timeline = mountTimeline(history, {
      olderHistory: {
        hasOlderHistory: true,
        olderHistoryProgressKey: "epoch:1",
        onNearHistoryStart: async () => {
          olderHistoryLoads += 1;
          return true;
        },
      },
    });
    await timeline.settle();
    // Opening a row at the bottom stops following output without any scroll.
    timeline.hold("message-5", () =>
      timeline.render({ historyMounted: [...history.slice(0, 5), row(7, 200), history[5]!] }),
    );
    await timeline.settle();
    expect(olderHistoryLoads).toBe(0);

    timeline.wheelUpTo(0);
    await timeline.settle();

    expect(olderHistoryLoads).toBe(1);
  });
});

describe("web virtualizer reconcile stability", () => {
  it("settles without nested update loops when virtualized rows grow far past estimates above a mounted anchor", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(500 + index));
    const timeline = mountTimeline(mounted, { viewportHeight: 200 });
    await timeline.settle();
    timeline.scrollUp(200);
    await timeline.settle();
    const readingTop = timeline.rowTop("message-500");

    const virtualized = Array.from({ length: 500 }, (_, index) => thoughtRow(index, 800));
    timeline.render({ historyVirtualized: virtualized, historyMounted: mounted });
    await timeline.settle();

    expectPosition(timeline.rowTop("message-500"), readingTop);
    expectPosition(timeline.rowBottom("thought-499"), readingTop);
  });

  it("does not overflow React update depth via reconcileReadingPosition when growing virtualized rows reach the start on desktop", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(400 + index));
    const timeline = mountTimeline(mounted, {
      viewportHeight: 200,
      isMobileBreakpoint: false,
    });
    await timeline.settle();
    timeline.scrollUp(200);
    await timeline.settle();
    const readingTop = timeline.rowTop("message-400");

    const virtualized = Array.from({ length: 170 }, (_, index) => thoughtRow(index, 800));
    timeline.render({ historyVirtualized: virtualized, historyMounted: mounted });
    await timeline.settle();

    expectPosition(timeline.rowTop("message-400"), readingTop);
    expectPosition(timeline.rowBottom("thought-169"), readingTop);
  });

  it("does not runaway-loop when unmeasured virtualized rows shrink near the bottom of a long chat", async () => {
    const virtualized = Array.from({ length: 2000 }, (_, index) => assistantRow(index, 20));
    const mounted = Array.from({ length: 10 }, (_, index) => row(2000 + index, 40));
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 600,
    });
    await timeline.settle(10);
    timeline.scrollUp(120);
    await timeline.settle(10);

    const readingTop = timeline.rowTop("message-2000");
    timeline.render({}, { contentMaxWidth: 360 });
    await timeline.settle(10);

    expectPosition(timeline.rowTop("message-2000"), readingTop);
    expectPosition(timeline.rowBottom("assistant-1999"), readingTop);
    expectPosition(timeline.rowTop("assistant-1990"), readingTop - 200);
  });

  it("keeps a mounted anchor near the bottom when prepended virtualized rows shrink below estimate", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(40 + index, 40));
    const timeline = mountTimeline(mounted, { viewportHeight: 200 });
    await timeline.settle();
    timeline.scrollUp(60);
    await timeline.settle();
    const readingTop = timeline.rowTop("message-44");

    const virtualized = Array.from({ length: 40 }, (_, index) => assistantRow(index, 40));
    timeline.render({ historyVirtualized: virtualized, historyMounted: mounted });
    await timeline.settle();

    expectPosition(timeline.rowTop("message-44"), readingTop);
    expect(timeline.rowBottom("assistant-39")).toBe(timeline.rowTop("message-40"));
  });

  it("settles across frames without hitting React update depth limits for hundreds of tiny virtualized rows", async () => {
    const mounted = Array.from({ length: 4 }, (_, index) => row(800 + index, 40));
    const virtualized = Array.from({ length: 800 }, (_, index) => assistantRow(index, 2));
    const timeline = mountTimeline(mounted, {
      historyVirtualized: virtualized,
      viewportHeight: 1200,
    });
    await timeline.settle(16);
    expect(timeline.distanceFromEnd()).toBeLessThanOrEqual(1);

    const readingTop = timeline.rowTop("message-800");
    timeline.hold("message-800", () => timeline.render({}, { contentMaxWidth: 360 }));
    await timeline.settle(16);

    expectPosition(timeline.rowTop("message-800"), readingTop);
    expectPosition(timeline.rowBottom("assistant-799"), readingTop);
    expectPosition(timeline.rowTop("assistant-700"), readingTop - 200);
  });

  it("resumes following when a layout commit precedes the scroll event at the bottom", async () => {
    const mounted = Array.from({ length: 10 }, (_, index) => row(index, 40));
    const timeline = mountTimeline(mounted, { viewportHeight: 200 });
    await timeline.settle();
    timeline.scrollUp(120);
    await timeline.settle();

    timeline.scrollTo(1000);
    timeline.render({ historyMounted: [...mounted] });
    await timeline.settle();

    timeline.render({ liveHead: [row(10, 40)] });
    await timeline.settle();

    expect(timeline.distanceFromEnd()).toBe(0);
  });

  it("mounts the top of a newly virtualized block when all history fits in the viewport", async () => {
    const timeline = mountTimeline([row(99, 40)], {
      viewportHeight: 1200,
      isMobileBreakpoint: false,
    });
    await timeline.settle();

    timeline.render({
      historyVirtualized: Array.from({ length: 24 }, (_, index) => thoughtRow(index, 40)),
    });
    await timeline.settle();

    expect(timeline.scrollTop()).toBe(0);
    expect(timeline.rowTop("thought-0")).toBe(48);
    expect(timeline.rowTop("message-99")).toBe(48 + 24 * 40);
  });

  it("mounts the top of a newly virtualized block when a mounted row shrinks in the same commit", async () => {
    const timeline = mountTimeline([row(99, 1100)], {
      viewportHeight: 1200,
      isMobileBreakpoint: false,
    });
    await timeline.settle();
    expect(timeline.scrollTop()).toBe(0);

    timeline.render({
      historyVirtualized: Array.from({ length: 24 }, (_, index) => thoughtRow(index, 40)),
      historyMounted: [row(99, 40)],
    });
    await timeline.settle();

    expect(timeline.scrollTop()).toBe(0);
    expect(timeline.rowTop("message-99")).toBe(1008);
    expect(timeline.rowTop("thought-0")).toBe(48);
  });
});
