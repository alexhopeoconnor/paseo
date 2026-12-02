/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { useExplorerRevealScroll } from "./reveal-scroll";

interface TestTarget {
  id: string;
  path: string;
  index: number;
}

test("retries an unmeasured deep row and acknowledges only its visible token", () => {
  const scrollToIndex = vi.fn();
  const scrollToOffset = vi.fn();
  const onVisible = vi.fn();
  const target = { id: "request", path: "file-199.txt", index: 199 };
  const { result } = renderHook(() =>
    useExplorerRevealScroll({
      target,
      list: { current: { scrollToIndex, scrollToOffset } },
      pathOf: (path: string) => path,
      onVisible,
    }),
  );
  expect(scrollToIndex).toHaveBeenCalledWith({ index: 199, viewPosition: 0.5, animated: false });
  expect(onVisible).not.toHaveBeenCalled();
  act(() => result.current.onScrollToIndexFailed({ index: 199, averageItemLength: 28 }));
  expect(scrollToOffset).toHaveBeenCalledWith({ offset: 5572, animated: false });
  act(() => result.current.onContentSizeChange());
  expect(scrollToIndex).toHaveBeenCalledTimes(2);
  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: "file-180.txt", isViewable: true }],
    }),
  );
  expect(onVisible).not.toHaveBeenCalled();
  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: target.path, isViewable: true }],
    }),
  );
  expect(onVisible).toHaveBeenCalledExactlyOnceWith(target.id);
  act(() => result.current.onContentSizeChange());
  expect(onVisible).toHaveBeenCalledTimes(1);
});

test("a cached row is not visible while the tree is unmounted for a filter", () => {
  const onVisible = vi.fn();
  const listA = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  const listRef: { current: typeof listA | null } = { current: listA };
  let target: TestTarget | null = null;
  const { result, rerender } = renderHook(
    ({ nextTarget }: { nextTarget: TestTarget | null }) =>
      useExplorerRevealScroll({
        target: nextTarget,
        scope: "server:workspace",
        list: listRef,
        pathOf: (path: string) => path,
        onVisible,
      }),
    { initialProps: { nextTarget: null as TestTarget | null } },
  );

  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: "src/a.ts", isViewable: true }],
    }),
  );

  // Filter results replace the tree: the FlatList ref is gone before a passive reveal arrives.
  listRef.current = null;
  target = { id: "reveal-filtered", path: "src/a.ts", index: 2 };
  rerender({ nextTarget: target });
  act(() => result.current.onContentSizeChange());
  expect(onVisible).not.toHaveBeenCalled();

  // Clearing the filter mounts a new list. The old observation cannot acknowledge the row.
  const listB = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  listRef.current = listB;
  rerender({ nextTarget: target });
  act(() => result.current.onContentSizeChange());
  expect(onVisible).not.toHaveBeenCalled();
  expect(listB.scrollToIndex).toHaveBeenCalledWith({
    index: 2,
    viewPosition: 0.5,
    animated: false,
  });

  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: target!.path, isViewable: true }],
    }),
  );
  expect(onVisible).toHaveBeenCalledExactlyOnceWith("reveal-filtered");
});

test("a filter surface does not reuse tree visibility before the filter clears", () => {
  const onVisible = vi.fn();
  const listA = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  const listRef = { current: listA };
  let target: TestTarget | null = null;
  let scope = "server:workspace";
  const { result, rerender } = renderHook(
    ({ nextTarget, nextScope }: { nextTarget: TestTarget | null; nextScope: string }) =>
      useExplorerRevealScroll({
        target: nextTarget,
        scope: nextScope,
        list: listRef,
        pathOf: (path: string) => path,
        onVisible,
      }),
    { initialProps: { nextTarget: null as TestTarget | null, nextScope: scope } },
  );

  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: "src/a.ts", isViewable: true }],
    }),
  );

  scope = "server:workspace:filter";
  target = { id: "reveal-scoped", path: "src/a.ts", index: 6 };
  rerender({ nextTarget: target, nextScope: scope });
  act(() => result.current.onContentSizeChange());
  expect(onVisible).not.toHaveBeenCalled();

  // Explicit reveal clears the filter: a fresh tree scope and list must observe the row.
  scope = "server:workspace";
  const listB = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  listRef.current = listB;
  rerender({ nextTarget: target, nextScope: scope });
  act(() => result.current.onContentSizeChange());
  expect(onVisible).not.toHaveBeenCalled();
  expect(listB.scrollToIndex).toHaveBeenCalledWith({
    index: 6,
    viewPosition: 0.5,
    animated: false,
  });

  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: target!.path, isViewable: true }],
    }),
  );
  expect(onVisible).toHaveBeenCalledExactlyOnceWith("reveal-scoped");
});

test("an observation from a previous list instance cannot acknowledge a remounted list", () => {
  const onVisible = vi.fn();
  const listA = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  const listRef: { current: typeof listA } = { current: listA };
  let target: TestTarget | null = null;
  const { result, rerender } = renderHook(
    ({ nextTarget }: { nextTarget: TestTarget | null }) =>
      useExplorerRevealScroll({
        target: nextTarget,
        scope: "server:workspace",
        list: listRef,
        pathOf: (path: string) => path,
        onVisible,
      }),
    { initialProps: { nextTarget: null as TestTarget | null } },
  );

  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: "src/a.ts", isViewable: true }],
    }),
  );

  const listB = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  listRef.current = listB;
  target = { id: "reveal-remounted", path: "src/a.ts", index: 4 };
  rerender({ nextTarget: target });
  act(() => result.current.onContentSizeChange());
  expect(onVisible).not.toHaveBeenCalled();
  expect(listB.scrollToIndex).toHaveBeenCalledWith({
    index: 4,
    viewPosition: 0.5,
    animated: false,
  });

  act(() =>
    result.current.onViewableItemsChanged({
      viewableItems: [{ item: target!.path, isViewable: true }],
    }),
  );
  expect(onVisible).toHaveBeenCalledExactlyOnceWith("reveal-remounted");
});

test("late measurement after request cancellation cannot acknowledge or retry it", () => {
  const scrollToIndex = vi.fn();
  const onVisible = vi.fn();
  const target = { id: "canceled", path: "target.txt", index: 199 };
  const { result, rerender } = renderHook(
    ({ active }) =>
      useExplorerRevealScroll({
        target: active ? target : null,
        list: { current: { scrollToIndex, scrollToOffset: vi.fn() } },
        pathOf: (path: string) => path,
        onVisible,
      }),
    { initialProps: { active: true } },
  );
  const callback = result.current.onViewableItemsChanged;
  rerender({ active: false });
  expect(result.current.onViewableItemsChanged).toBe(callback);
  act(() => callback({ viewableItems: [{ item: target.path, isViewable: true }] }));
  act(() => result.current.onContentSizeChange());
  expect(onVisible).not.toHaveBeenCalled();
  expect(scrollToIndex).toHaveBeenCalledTimes(1);
});
