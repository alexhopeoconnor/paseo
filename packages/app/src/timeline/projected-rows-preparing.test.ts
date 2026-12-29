import { expect, it } from "vitest";
import { createUserMessage } from "@/types/stream";
import { upsertProjectedRows } from "./projected-rows";

it("defers a projected prompt that matches an occurrence still preparing", () => {
  const local = createUserMessage({
    clientMessageId: "same-wire-id",
    text: "newer draft",
    timestamp: new Date(1),
  });
  const canonical = createUserMessage({
    clientMessageId: "same-wire-id",
    messageId: "old-provider-id",
    text: "older prompt",
    timestamp: new Date(2),
    timelineCursor: { epoch: "epoch", seq: 2, anchorSeq: 2 },
  });
  if (!canonical.timelineCursor) throw new Error("Expected a positioned fixture");
  const positioned = { ...canonical, timelineCursor: canonical.timelineCursor };
  const result = upsertProjectedRows({
    tail: [],
    head: [local],
    rows: [{ item: positioned, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }] }],
    loadedEndSeq: 1,
    isLoaded: () => true,
    preparingClientMessageIds: ["same-wire-id"],
  });
  expect(result.head).toEqual([local]);
  expect(result.tail).toEqual([]);
  expect(result.acknowledgedClientMessageIds).toEqual([]);
  expect(result.deferredCanonicalItems).toEqual([
    expect.objectContaining({ item: canonical, protectedClientMessageId: "same-wire-id" }),
  ]);
});
