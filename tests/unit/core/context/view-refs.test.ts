import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fold } from "../../../../src/core/context/fold.js";
import type { ViewItem } from "../../../../src/core/context/lens.js";
import {
  formatSummaryLabel,
  formatSummaryText,
  itemAtOrdinal,
  numberView,
  refAtOrdinal,
  refPrefix,
  resolveEndpoint,
  resolveRange,
} from "../../../../src/core/context/view-refs.js";
import {
  makeBlock,
  makeState,
  makeTranscript,
  projectMessages,
} from "../../../testkits/context.js";

const noneHidden = (): boolean => false;

describe("numberView — dense per-round numbering", () => {
  it("numbers original items 1..N", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
    ];
    assert.deepEqual(
      numberView(items, noneHidden).map((n) => n.n),
      [1, 2, 3],
    );
  });

  it("keeps numbering dense across summary items", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      {
        type: "summary",
        block: { start: 1, end: 4, title: "t", summary: "s" },
      },
      { type: "original", start: 4, end: 5 },
    ];
    const numbered = numberView(items, noneHidden);
    assert.deepEqual(
      numbered.map((x) => x.n),
      [1, 2, 3],
    );
    assert.equal(numbered[1].item.type, "summary");
  });

  it("produces an empty numbering for an empty view", () => {
    assert.deepEqual(numberView([], noneHidden), []);
  });
});

describe("itemAtOrdinal / refAtOrdinal — ordinal → line lookup", () => {
  it("maps an original item's ordinal back to its own line", () => {
    const history = makeTranscript(6);
    const numbered = numberView(
      projectMessages(history).messages.map((_, ordinal) => ({
        type: "original" as const,
        start: ordinal,
        end: ordinal + 1,
      })),
      () => false,
    );
    assert.equal(itemAtOrdinal(numbered, 0)?.n, 1);
    assert.equal(refAtOrdinal(numbered, 2), "m3");
  });

  it("maps every ordinal folded into a block back to the block's summary line", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6));
    const numbered = numberView(
      fold(projectMessages(history), state).items,
      () => false,
    );
    const refs = [2, 3, 4, 5].map((ordinal) => refAtOrdinal(numbered, ordinal));
    assert.deepEqual(refs, ["m3", "m3", "m3", "m3"]);
    assert.equal(refAtOrdinal(numbered, 6), "m4");
  });

  it("returns undefined for ordinals that occupy no line", () => {
    const history = makeTranscript(4);
    const numbered = numberView(
      projectMessages(history).messages.map((_, ordinal) => ({
        type: "original" as const,
        start: ordinal,
        end: ordinal + 1,
      })),
      (ordinal) => ordinal === 1,
    );
    assert.equal(itemAtOrdinal(numbered, 1), undefined);
    assert.equal(refAtOrdinal(numbered, 1), undefined);
    assert.equal(refAtOrdinal(numbered, 99), undefined);
  });
});

describe("refPrefix", () => {
  it("is a marker plus a trailing space with no zero padding", () => {
    assert.equal(refPrefix(1), "[m1] ");
    assert.equal(refPrefix(9), "[m9] ");
    assert.equal(refPrefix(10), "[m10] ");
    assert.equal(refPrefix(123), "[m123] ");
  });
});

describe("formatSummaryLabel", () => {
  it("renders the block header with the covered message count", () => {
    assert.equal(
      formatSummaryLabel({
        id: 1,
        start: 1,
        end: 4,
        title: "notes",
        summary: "s",
      }),
      "[Block b1 · 3 条] notes",
    );
  });

  it("degrades to the bare header when the title is missing", () => {
    assert.equal(
      formatSummaryLabel({ id: 2, start: 0, end: 5, summary: "s" }),
      "[Block b2 · 5 条]",
    );
  });

  it("degrades on an empty-string title as well", () => {
    assert.equal(
      formatSummaryLabel({ id: 3, start: 2, end: 4, title: "", summary: "s" }),
      "[Block b3 · 2 条]",
    );
  });

  it("shows the count, never the interval line numbers", () => {
    const label = formatSummaryLabel({
      id: 4,
      start: 7,
      end: 10,
      title: "t",
      summary: "s",
    });
    assert.equal(label, "[Block b4 · 3 条] t");
    assert.ok(!label.includes("m7"));
    assert.ok(!label.includes("m10"));
  });
});

describe("formatSummaryText", () => {
  it("renders the label followed by the summary body on the next line", () => {
    assert.equal(
      formatSummaryText({
        id: 1,
        start: 1,
        end: 3,
        title: "t",
        summary: "body",
      }),
      "[Block b1 · 2 条] t\nbody",
    );
  });

  it("adds no body line for an empty summary", () => {
    assert.equal(
      formatSummaryText({ id: 2, start: 0, end: 2, summary: "" }),
      "[Block b2 · 2 条]",
    );
  });

  it("prepends the ref prefix when the item occupies a line", () => {
    assert.equal(
      formatSummaryText({ id: 3, start: 0, end: 2, summary: "s" }, 5),
      "[m5] [Block b3 · 2 条]\ns",
    );
  });
});

describe("resolveEndpoint", () => {
  const items = numberView(
    [
      { type: "original", start: 0, end: 1 },
      {
        type: "summary",
        block: { start: 1, end: 4, title: "t", summary: "s" },
      },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ],
    noneHidden,
  );

  it("accepts both the bare and the bracketed spelling", () => {
    assert.deepEqual(resolveEndpoint("m1", items), { start: 0, end: 1 });
    assert.deepEqual(resolveEndpoint("[m1]", items), { start: 0, end: 1 });
    assert.deepEqual(resolveEndpoint("m2", items), { start: 1, end: 4 });
    assert.deepEqual(resolveEndpoint("[m2]", items), { start: 1, end: 4 });
  });

  it("maps an original item to its unit ordinal interval", () => {
    assert.deepEqual(resolveEndpoint("m3", items), { start: 4, end: 5 });
    assert.deepEqual(resolveEndpoint("m4", items), { start: 5, end: 6 });
  });

  it("maps a summary item to the whole block interval", () => {
    assert.deepEqual(resolveEndpoint("m2", items), { start: 1, end: 4 });
  });
});

describe("resolveRange", () => {
  const items = numberView(
    [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      {
        type: "summary",
        block: { start: 2, end: 5, title: "t", summary: "s" },
      },
      { type: "original", start: 5, end: 6 },
      { type: "original", start: 6, end: 7 },
    ],
    noneHidden,
  );

  it("unions a forward range", () => {
    assert.deepEqual(resolveRange("m1", "m3", items), { start: 0, end: 5 });
  });

  it("rejects a reversed range with an order error naming both refs", () => {
    const result = resolveRange("m5", "m1", items);
    assert.ok("error" in result);
    assert.ok(result.error.includes("顺序颠倒"));
    assert.ok(result.error.includes("m5"));
    assert.ok(result.error.includes("m1"));
    assert.deepEqual(resolveRange("m1", "m5", items), { start: 0, end: 7 });
  });

  it("covers the whole block when the right endpoint lands on a summary", () => {
    assert.deepEqual(resolveRange("m2", "m3", items), { start: 1, end: 5 });
    assert.deepEqual(resolveRange("m3", "m3", items), { start: 2, end: 5 });
  });

  it("resolves a single original item to its unit interval", () => {
    assert.deepEqual(resolveRange("m4", "m4", items), { start: 5, end: 6 });
  });
});

describe("actionable errors", () => {
  const items = numberView(
    [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: { start: 1, end: 4, summary: "s" } },
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
    ],
    noneHidden,
  );

  it("names the valid range for an out-of-view line number", () => {
    const result = resolveEndpoint("m9", items);
    assert.ok("error" in result);
    assert.ok(result.error.includes("当轮视图共 4 行，有效 m1..m4"));
  });

  it("errors on a non-mN ref and identifies the expected format", () => {
    for (const bad of ["abc", "3", "m3]", "[m3", "[3]", "m"]) {
      const result = resolveEndpoint(bad, items);
      assert.ok("error" in result, `expected an error for "${bad}"`);
      assert.ok(result.error.includes("mN"));
      assert.ok(result.error.includes("[mN]"));
    }
  });

  it("reports the failing endpoint of a range", () => {
    const result = resolveRange("m1", "m9", items);
    assert.ok("error" in result);
    assert.ok(result.error.includes("当轮视图共 4 行，有效 m1..m4"));
  });

  it("handles an empty view", () => {
    const result = resolveEndpoint("m1", []);
    assert.ok("error" in result);
    assert.ok(result.error.includes("当轮视图共 0 行"));
  });
});

describe("swallowed blocks occupy no line", () => {
  it("a view without a summary item for the swallowed block numbers densely", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      {
        type: "summary",
        block: { start: 1, end: 5, title: "outer", summary: "s" },
      },
      { type: "original", start: 5, end: 6 },
    ];
    const numbered = numberView(items, noneHidden);
    assert.deepEqual(
      numbered.map((x) => x.n),
      [1, 2, 3],
    );
    assert.deepEqual(resolveEndpoint("m2", numbered), { start: 1, end: 5 });
  });

  it("fold renders one block only, so the conflicting block has no line", () => {
    const history = makeTranscript(7);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 1, 3));
    state.blocks.set(2, makeBlock(history, 2, 5));
    const { items, expired } = fold(projectMessages(history), state);
    assert.equal(items.filter((item) => item.type === "summary").length, 1);
    assert.deepEqual(expired, [{ id: 2, reason: "boundary" }]);
    assert.deepEqual(
      items.map((item) => (item.type === "original" ? item.start : "s")),
      [0, "s", 3, 4, 5, 6],
    );
    assert.deepEqual(
      numberView(items, noneHidden).map((x) => x.n),
      [1, 2, 3, 4, 5, 6],
    );
  });
});

describe("restart reproducibility (stateless numbering)", () => {
  it("independent numberView calls on the same view agree", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: { start: 1, end: 3, summary: "s" } },
      { type: "original", start: 3, end: 4 },
      { type: "original", start: 4, end: 5 },
    ];
    assert.deepEqual(
      numberView(items, noneHidden),
      numberView(items, noneHidden),
    );
    assert.deepEqual(
      numberView(items, noneHidden).map((x) => x.n),
      [1, 2, 3, 4],
    );
  });
});

describe("hidden messages occupy no line", () => {
  it("skips hidden originals so the visible numbering stays dense", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      { type: "original", start: 2, end: 3 },
    ];
    const numbered = numberView(items, (ordinal) => ordinal === 1);
    assert.deepEqual(
      numbered.map((x) => x.n),
      [1, 2],
    );
    assert.deepEqual(
      numbered.map((x) => (x.item.type === "original" ? x.item.start : -1)),
      [0, 2],
    );
  });

  it("keeps summary items numbered regardless of hidden coverage in the block", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: { start: 1, end: 3, summary: "s" } },
      { type: "original", start: 3, end: 4 },
    ];
    const numbered = numberView(
      items,
      (ordinal) => ordinal === 1 || ordinal === 2,
    );
    assert.deepEqual(
      numbered.map((x) => x.n),
      [1, 2, 3],
    );
    assert.equal(numbered[1].item.type, "summary");
  });

  it("reports the visible range when a ref would have landed on a hidden item", () => {
    const items = numberView(
      [
        { type: "original", start: 0, end: 1 },
        { type: "original", start: 1, end: 2 },
        { type: "original", start: 2, end: 3 },
      ],
      (ordinal) => ordinal === 1,
    );
    const result = resolveEndpoint("m3", items);
    assert.ok("error" in result);
    assert.ok(result.error.includes("当轮视图共 2 行，有效 m1..m2"));
  });
});

describe("unit hidden semantics", () => {
  it("numbers a unit when any of its messages is visible", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 3 },
      { type: "original", start: 3, end: 4 },
    ];
    const numbered = numberView(items, (ordinal) => ordinal === 2);
    assert.deepEqual(
      numbered.map((x) => x.n),
      [1, 2, 3],
    );
    const intervals = numbered.map((x) =>
      x.item.type === "original" ? [x.item.start, x.item.end] : null,
    );
    assert.deepEqual(intervals, [
      [0, 1],
      [1, 3],
      [3, 4],
    ]);
    assert.equal(refAtOrdinal(numbered, 1), "m2");
    assert.equal(refAtOrdinal(numbered, 2), "m2");
  });

  it("skips a unit only when every one of its messages is hidden", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 3 },
      { type: "original", start: 3, end: 4 },
    ];
    const numbered = numberView(
      items,
      (ordinal) => ordinal === 1 || ordinal === 2,
    );
    assert.deepEqual(
      numbered.map((x) => x.n),
      [1, 2],
    );
    assert.equal(itemAtOrdinal(numbered, 1), undefined);
    assert.equal(itemAtOrdinal(numbered, 2), undefined);
  });
});
