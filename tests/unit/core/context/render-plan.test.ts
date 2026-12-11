import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  HostMessage,
  RegionKind,
  TextRegion,
  ViewItem,
} from "../../../../src/core/context/lens.js";
import {
  applyLineInjections,
  planViewRender,
  type RenderEntry,
} from "../../../../src/core/context/render-plan.js";
import type { SessionState } from "../../../../src/core/context/state.js";
import { numberView } from "../../../../src/core/context/view-refs.js";
import {
  type RegionProvenance,
  recordRegionProvenance,
  type WritableRegion,
} from "../../../../src/core/context/writable-regions.js";

function region(
  kind: RegionKind,
  text: string,
  provenance?: RegionProvenance,
): WritableRegion {
  let value = text;
  const built: WritableRegion = {
    kind,
    get: () => value,
    set: (next) => {
      value = next;
    },
  };
  if (provenance !== undefined) recordRegionProvenance(built, provenance);
  return built;
}

function message(regions: TextRegion[], hidden = false): HostMessage {
  return { role: "user", hidden, regions };
}

function emptyState(): SessionState {
  return { blocks: new Map(), marks: new Map() };
}

function plan(
  lens: HostMessage[],
  items: ViewItem[],
  state: SessionState,
): RenderEntry[] {
  const numbered = numberView(
    items,
    (ordinal) => lens[ordinal]?.hidden ?? true,
  );
  return planViewRender(lens, items, numbered, state);
}

function unitItems(count: number): ViewItem[] {
  return Array.from({ length: count }, (_, ordinal) => ({
    type: "original",
    start: ordinal,
    end: ordinal + 1,
  }));
}

describe("planViewRender line placement", () => {
  it("takes line numbers from the published view and skips hidden units", () => {
    const lens = [
      message([region("content", "q", "text")]),
      message([
        region("thinking", "trace", "thinking"),
        region("content", "a", "text"),
      ]),
      message([region("content", "hidden", "text")], true),
      message([region("content", "b", "text")]),
    ];

    assert.deepEqual(plan(lens, unitItems(4), emptyState()), [
      { kind: "source", ordinal: 0, line: 1 },
      { kind: "source", ordinal: 1, line: 2 },
      { kind: "source", ordinal: 2 },
      { kind: "source", ordinal: 3, line: 3 },
    ] as RenderEntry[]);
  });

  it("places a unit's line on its first member that carries an injectable region", () => {
    const lens = [
      message([region("thinking", "trace", "thinking")]),
      message([region("tool-output", "out", "tool")]),
    ];
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 2 },
      { type: "original", start: 2, end: 3 },
    ];
    lens.push(message([region("content", "next", "text")]));

    assert.deepEqual(plan(lens, items, emptyState()), [
      { kind: "source", ordinal: 0 },
      { kind: "source", ordinal: 1, line: 1 },
      { kind: "source", ordinal: 2, line: 2 },
    ] as RenderEntry[]);
  });

  it("leaves a visible unit without a line when no member is injectable", () => {
    const lens = [
      message([region("thinking", "trace", "thinking")]),
      message([region("content", "q", "text")]),
    ];

    assert.deepEqual(plan(lens, unitItems(2), emptyState()), [
      { kind: "source", ordinal: 0 },
      { kind: "source", ordinal: 1, line: 2 },
    ] as RenderEntry[]);
  });

  it("treats a transcript hole inside a unit as hidden", () => {
    const lens = [
      undefined,
      message([region("content", "a", "text")]),
    ] as unknown as HostMessage[];

    assert.deepEqual(
      plan(lens, [{ type: "original", start: 0, end: 2 }], emptyState()),
      [
        { kind: "source", ordinal: 0 },
        { kind: "source", ordinal: 1, line: 1 },
      ] as RenderEntry[],
    );
  });
});

describe("planViewRender summary text", () => {
  it("renders the folded block through the shared summary format", () => {
    const lens = [
      message([region("content", "q", "text")]),
      message([region("content", "a1", "text")]),
      message([region("content", "a2", "text")]),
      message([region("content", "b", "text")]),
    ];
    const state = emptyState();
    state.blocks.set(1, {
      start: 1,
      end: 3,
      title: "第一段",
      summary: "摘要正文",
      spanHash: "hash",
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block: state.blocks.get(1) as never },
      { type: "original", start: 3, end: 4 },
    ];

    assert.deepEqual(plan(lens, items, state), [
      { kind: "source", ordinal: 0, line: 1 },
      {
        kind: "summary",
        text: "[m2] [Block b1 · 2 条] 第一段\n摘要正文",
        id: 1,
      },
      { kind: "source", ordinal: 3, line: 3 },
    ] as RenderEntry[]);
  });

  it("renders a block whose id is not in the map without the bN segment", () => {
    const lens = [message([region("content", "a1", "text")])];
    const items: ViewItem[] = [
      {
        type: "summary",
        block: { start: 0, end: 1, title: "标题", summary: "正文" },
      },
    ];

    assert.deepEqual(plan(lens, items, emptyState()), [
      { kind: "summary", text: "[m1] [Block 1 条] 标题\n正文" },
    ] as RenderEntry[]);
  });
});

describe("applyLineInjections", () => {
  it("writes each planned line as a prefix on the addressed message only", () => {
    const first = region("content", "q", "text");
    const second = region("tool-output", "out", "tool");
    const third = region("content", "hidden", "text");
    const lens = [message([first]), message([second]), message([third], true)];
    const renderPlan: RenderEntry[] = [
      { kind: "source", ordinal: 0, line: 1 },
      { kind: "source", ordinal: 1, line: 2 },
      { kind: "source", ordinal: 2 },
      { kind: "summary", text: "[m3] [Block b1 · 1 条]\n正文" },
    ];

    applyLineInjections(lens, renderPlan);

    assert.equal(first.get(), "[m1] q");
    assert.equal(second.get(), "[m2] out");
    assert.equal(third.get(), "hidden");
  });

  it("skips entries whose ordinal addresses no message", () => {
    const content = region("content", "q", "text");
    const lens = [message([content])];

    applyLineInjections(lens, [{ kind: "source", ordinal: 4, line: 9 }]);

    assert.equal(content.get(), "q");
  });

  it("prepends without stripping an existing line-start marker", () => {
    const content = region("content", "[m3] marked text", "text");
    const lens = [message([content])];

    applyLineInjections(lens, [{ kind: "source", ordinal: 0, line: 1 }]);

    assert.equal(content.get(), "[m1] [m3] marked text");
  });
});
