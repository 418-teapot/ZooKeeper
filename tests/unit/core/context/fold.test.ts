import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fold } from "../../../../src/core/context/fold.js";
import type { HostMessage } from "../../../../src/core/context/lens.js";
import {
  makeAssistantMsg,
  makeBlock,
  makeMsg,
  makeState,
  makeToolResultMsg,
  makeTranscript,
  projectMessages,
  setRegionText,
} from "../../../testkits/context.js";

describe("basic fold", () => {
  it("a head block folds into one summary followed by trailing originals", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 0, 3));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 3, end: 4 },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ]);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
  });

  it("a mid-history block keeps both gap and trailing originals", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 4));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ]);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
  });

  it("a tail block folds while keeping the leading originals", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 3, 6));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
      { type: "summary", block: state.blocks.get(1) },
    ]);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
  });
});

describe("adjacent and nested block views", () => {
  it("adjacent (touching) blocks each keep their own summary item", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 3));
    state.blocks.set(2, makeBlock(history, 3, 5));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "summary", block: state.blocks.get(2) },
      { type: "original", start: 5, end: 6 },
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ]);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
  });

  it("a nested block is reported while its container folds", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 5));
    state.blocks.set(2, makeBlock(history, 2, 4));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 5, end: 6 },
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ]);
    assert.equal(result.viewChanged, true);
    assert.deepEqual(result.expired, [{ id: 2, reason: "boundary" }]);
  });
});

describe("hash-invalid blocks silently expand", () => {
  it("a content edit inside the span invalidates the block (spanhash link)", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(7, makeBlock(history, 1, 4));
    setRegionText(history[2], 0, "edited question");
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.expired, [{ id: 7, reason: "hash-invalid" }]);
    assert.equal(result.viewChanged, true);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
      { type: "original", start: 3, end: 4 },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ]);
  });

  it("a truncation cutting into the span expires the block (out of bounds)", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(7, makeBlock(history, 1, 4));
    const truncated = history.slice(0, 3);
    const result = fold(projectMessages(truncated), state);
    assert.deepEqual(result.expired, [{ id: 7, reason: "hash-invalid" }]);
    assert.equal(result.viewChanged, true);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
    ]);
  });

  it("only the invalid block expires; other valid blocks still fold", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 3));
    state.blocks.set(2, makeBlock(history, 4, 6, { spanHash: "deadbeef" }));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.expired, [{ id: 2, reason: "hash-invalid" }]);
    assert.equal(result.viewChanged, true);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 3, end: 4 },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ]);
  });
});

describe("terminal blocks never refold", () => {
  it("a consumed block expands to originals and stays expanded", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 4));
    const before = fold(projectMessages(history), state);
    assert.equal(before.items.length, 4);
    assert.equal(before.items[1].type, "summary");

    const block = state.blocks.get(1);
    assert.ok(block !== undefined);
    block.status = "consumed";
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
      { type: "original", start: 3, end: 4 },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ]);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
    assert.equal(block.status, "consumed");
    assert.equal(state.blocks.size, 1);
  });

  it("a stale block expands, is not re-validated, and never re-expires", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(
      1,
      makeBlock(history, 1, 4, { status: "stale", spanHash: "deadbeef" }),
    );

    const result = fold(projectMessages(history), state);

    assert.deepEqual(result.expired, []);
    assert.equal(result.viewChanged, false);
    assert.equal(result.items.length, 6);
    assert.ok(result.items.every((item) => item.type === "original"));
  });

  it("a stale block alongside active blocks leaves them folding", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 3, { status: "stale" }));
    state.blocks.set(2, makeBlock(history, 4, 7));

    const result = fold(projectMessages(history), state);

    assert.deepEqual(result.expired, []);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
      { type: "original", start: 3, end: 4 },
      { type: "summary", block: state.blocks.get(2) },
      { type: "original", start: 7, end: 8 },
    ]);
  });
});

describe("blocks that cannot render are reported", () => {
  it("a block whose interval a preceding block already folded is a boundary failure", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 4));
    state.blocks.set(2, makeBlock(history, 3, 6));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ]);
    assert.deepEqual(result.expired, [{ id: 2, reason: "boundary" }]);
    assert.equal(result.viewChanged, true);
  });

  it("a hash-invalid block and a boundary failure are told apart", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 4));
    state.blocks.set(2, makeBlock(history, 2, 6, { spanHash: "deadbeef" }));
    state.blocks.set(3, makeBlock(history, 3, 6));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.expired, [
      { id: 2, reason: "hash-invalid" },
      { id: 3, reason: "boundary" },
    ]);
  });
});

describe("empty history and no blocks pass through", () => {
  it("empty history with no blocks yields an empty view", () => {
    const result = fold(projectMessages([]), makeState());
    assert.deepEqual(result.items, []);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
  });

  it("messages with no blocks pass through as originals", () => {
    const history = makeTranscript(3);
    const result = fold(projectMessages(history), makeState());
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
    ]);
    assert.equal(result.viewChanged, false);
    assert.deepEqual(result.expired, []);
  });

  it("hidden messages appear as originals (fold does no hidden filtering)", () => {
    const history = [
      makeMsg("user", ["prompt"]),
      makeMsg("assistant", ["hidden reply"], { hidden: true }),
      makeMsg("user", ["next"]),
    ];
    const result = fold(projectMessages(history), makeState());
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
    ]);
  });

  it("a hidden message inside a block span is folded with it", () => {
    const history = [
      makeMsg("user", ["prompt"]),
      makeMsg("assistant", ["hidden"], { hidden: true }),
      makeMsg("user", ["next"]),
    ];
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 0, 3));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "summary", block: state.blocks.get(1) },
    ]);
  });

  it("an empty history with a block expires the block (span out of bounds)", () => {
    const state = makeState();
    state.blocks.set(1, makeBlock([makeMsg("user", ["prompt"])], 0, 1));
    const result = fold(projectMessages([]), state);
    assert.deepEqual(result.items, []);
    assert.equal(result.viewChanged, true);
    assert.deepEqual(result.expired, [{ id: 1, reason: "hash-invalid" }]);
  });
});

describe("unit correspondence", () => {
  it("original items cover exactly the uncovered units, in order", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 3));
    state.blocks.set(2, makeBlock(history, 5, 6));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 3, end: 4 },
      { type: "original", start: 4, end: 5 },
      { type: "summary", block: state.blocks.get(2) },
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ]);
    const originals = result.items
      .filter(
        (item): item is { type: "original"; start: number; end: number } =>
          item.type === "original",
      )
      .map((item) => [item.start, item.end]);
    assert.deepEqual(originals, [
      [0, 1],
      [3, 4],
      [4, 5],
      [6, 7],
      [7, 8],
    ]);
    for (const [start, end] of originals) {
      assert.equal(end - start, 1);
      assert.ok(start >= 0 && end <= history.length);
    }
  });
});

function batchTranscript(): HostMessage[] {
  return [
    makeMsg("user", ["q"]),
    makeAssistantMsg({
      toolCalls: [
        { name: "bash", input: "a", output: "ra", outputRef: { ordinal: 2 } },
        { name: "read", input: "b", output: "rb", outputRef: { ordinal: 3 } },
      ],
    }),
    makeToolResultMsg("ra"),
    makeToolResultMsg("rb"),
    makeMsg("user", ["next"]),
  ];
}

describe("unit folding", () => {
  it("keeps a parallel call batch as one original unit", () => {
    const history = batchTranscript();
    const result = fold(projectMessages(history), makeState());
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 4 },
      { type: "original", start: 4, end: 5 },
    ]);
  });

  it("folds a block that covers a whole call/result unit", () => {
    const history = batchTranscript();
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 4));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) },
      { type: "original", start: 4, end: 5 },
    ]);
  });

  it("does not fold a block whose boundary falls inside a unit", () => {
    const history = batchTranscript();
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 0, 2));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 4 },
      { type: "original", start: 4, end: 5 },
    ]);
    assert.equal(result.viewChanged, true);
    assert.deepEqual(result.expired, [{ id: 1, reason: "boundary" }]);
  });

  it("an off-seam block does not block a later seam-aligned block", () => {
    const history = batchTranscript();
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 0, 2));
    state.blocks.set(2, makeBlock(history, 4, 5));
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.items, [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 4 },
      { type: "summary", block: state.blocks.get(2) },
    ]);
    assert.deepEqual(result.expired, [{ id: 1, reason: "boundary" }]);
  });

  it("every active valid block is rendered or reported", () => {
    const history = batchTranscript();
    const state = makeState();
    const first = makeBlock(history, 0, 1);
    const second = makeBlock(history, 1, 4);
    const third = makeBlock(history, 4, 5);
    state.blocks.set(1, first);
    state.blocks.set(2, second);
    state.blocks.set(3, third);
    state.blocks.set(4, makeBlock(history, 0, 2));
    const result = fold(projectMessages(history), state);
    const rendered = result.items.flatMap((item) =>
      item.type === "summary" ? [item.block] : [],
    );
    assert.deepEqual(rendered, [first, second, third]);
    assert.deepEqual(result.expired, [{ id: 4, reason: "boundary" }]);
    assert.equal(rendered.length + result.expired.length, state.blocks.size);
  });
});

describe("fold is pure", () => {
  it("returns a fresh items array on every call", () => {
    const history = makeTranscript(3);
    const first = fold(projectMessages(history), makeState());
    const second = fold(projectMessages(history), makeState());
    assert.notEqual(first.items, second.items);
    assert.notEqual(first.items, history);
  });

  it("never mutates the history or the block state", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 4));
    const historyBefore = history.map((msg) =>
      msg.regions.map((region) => region.get()),
    );
    const stored = state.blocks.get(1);
    assert.ok(stored !== undefined);
    const blockBefore = { ...stored };
    fold(projectMessages(history), state);
    assert.deepEqual(
      history.map((msg) => msg.regions.map((region) => region.get())),
      historyBefore,
    );
    assert.deepEqual(state.blocks.get(1), blockBefore);
    assert.equal(state.blocks.size, 1);
    assert.equal(state.marks.size, 0);
  });

  it("an invalid block is reported but not mutated or removed", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 4));
    setRegionText(history[2], 0, "edited");
    const result = fold(projectMessages(history), state);
    assert.deepEqual(result.expired, [{ id: 1, reason: "hash-invalid" }]);
    assert.equal(state.blocks.get(1)?.status, "active");
    assert.equal(state.blocks.size, 1);
  });
});
