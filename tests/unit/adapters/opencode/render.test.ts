import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createV1Adapter } from "../../../../src/adapters/opencode/adapter.js";
import { history } from "../../../../src/adapters/opencode/history.js";
import {
  applyEdits,
  materialize,
} from "../../../../src/adapters/opencode/render.js";
import type { ContextMessageEntry } from "../../../../src/adapters/opencode/types.js";
import { fold } from "../../../../src/core/context/fold.js";
import type {
  Projection,
  RegionEdit,
  ViewItem,
} from "../../../../src/core/context/lens.js";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../../src/core/context/message-parts.js";
import { buildProtectionMap } from "../../../../src/core/context/protection-map.js";
import {
  computeEdits,
  type ReleaseOptions,
} from "../../../../src/core/context/release.js";
import { planViewRender } from "../../../../src/core/context/render-plan.js";
import {
  computeSpanHash,
  contentFingerprint,
} from "../../../../src/core/context/spanhash.js";
import {
  markKey,
  type SessionState,
} from "../../../../src/core/context/state.js";
import { numberView } from "../../../../src/core/context/view-refs.js";
import { isInjectableRegion } from "../../../../src/core/context/writable-regions.js";
import { makeState } from "../../../testkits/context.js";
import { toolPart } from "../../../testkits/opencode-messages.js";

const LONG_OUTPUT = "x".repeat(500);

function entry(
  role: string,
  id: string,
  parts?: unknown[],
  ignored?: boolean,
): ContextMessageEntry {
  return {
    info: {
      role,
      id,
      ...(ignored ? { ignored: true } : {}),
    } as unknown as ContextMessageEntry["info"],
    parts: (parts ?? []) as unknown as ContextMessageEntry["parts"],
  };
}

function text(text: string): Record<string, unknown> {
  return { type: "text", text };
}

function reasoning(text: string): Record<string, unknown> {
  return { type: "reasoning", text };
}

function seedMark(
  state: SessionState,
  snapshot: Projection,
  ordinal: number,
  regionIndex: number | undefined,
  effective: boolean,
  tokens = 100,
): void {
  const content =
    regionIndex === undefined
      ? ""
      : (snapshot.messages[ordinal]?.regions[regionIndex]?.get() ?? "");
  state.marks.set(markKey(ordinal, regionIndex), {
    anchorOrdinal: ordinal,
    ...(regionIndex !== undefined ? { regionIndex } : {}),
    content,
    contentHash: contentFingerprint(content),
    contentTokens: tokens,
    effective,
    markedAt: 1,
  });
}

function seedBlock(
  state: SessionState,
  lens: Projection,
  id: number,
  start: number,
  end: number,
  title: string,
  summary: string,
): void {
  state.blocks.set(id, {
    start,
    end,
    title,
    summary,
    spanHash: computeSpanHash(lens, start, end),
    status: "active",
    compressedTokens: 100,
    summaryTokens: 10,
    createdAt: 1000,
  });
}

function materializeRound(
  entries: ContextMessageEntry[],
  items: ViewItem[],
  state: SessionState,
): ContextMessageEntry[] {
  const lens = history(entries).messages;
  const numbered = numberView(
    items,
    (ordinal) => lens[ordinal]?.hidden ?? true,
  );
  return materialize(entries, planViewRender(lens, items, numbered, state));
}

function runRound(
  buildEntries: () => ContextMessageEntry[],
  seed: (state: SessionState, snapshot: Projection) => void,
  options: ReleaseOptions,
): ContextMessageEntry[] {
  const entries = buildEntries();
  const snapshot = history(entries);
  const state = makeState();
  seed(state, snapshot);
  const roundOptions: ReleaseOptions = {
    protection: buildProtectionMap(snapshot.messages, 0, 0),
    ...options,
  };
  const edits = computeEdits(state, snapshot.messages, roundOptions);
  applyEdits(entries, edits);
  const items = fold(snapshot, state).items;
  return materializeRound(entries, items, state);
}

function partText(entryToRead: ContextMessageEntry, index: number): unknown {
  return (entryToRead.parts?.[index] as { text?: string } | undefined)?.text;
}

function toolOutput(entryToRead: ContextMessageEntry, index: number): unknown {
  return (
    entryToRead.parts?.[index] as { state?: { output?: unknown } } | undefined
  )?.state?.output;
}

describe("round render", () => {
  it("plain transcript with tool parts, reasoning, and a hidden message", () => {
    const rendered = runRound(
      () => [
        entry("user", "m0", [text("开场问题")]),
        entry("assistant", "m1", [
          reasoning("内心推理"),
          toolPart("bash", "ls", LONG_OUTPUT),
          toolPart("read", "a.ts", LONG_OUTPUT),
        ]),
        entry("user", "m2", [text("隐藏注入报告")], true),
        entry("user", "m3", [
          { type: "step-start", text: "步骤开始" },
          text("普通文本"),
        ]),
        entry("assistant", "m4", [text("回答完毕")]),
      ],
      (state, snapshot) => {
        seedMark(state, snapshot, 1, 2, true, 100);
        seedMark(state, snapshot, 1, 4, false, 200);
      },
      { promptTokens: 100_000, releasedPercent: 0, pendingViewChange: false },
    );

    assert.equal(partText(rendered[0], 0), "[m1] 开场问题");
    assert.equal(
      toolOutput(rendered[1], 1),
      `[m2] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
    assert.equal(toolOutput(rendered[1], 2), PRUNED_TOOL_OUTPUT_REPLACEMENT);
    assert.equal(partText(rendered[1], 0), "内心推理");
    assert.equal(partText(rendered[2], 0), "隐藏注入报告");
    assert.equal(partText(rendered[3], 0), "步骤开始");
    assert.equal(partText(rendered[3], 1), "[m3] 普通文本");
    assert.equal(partText(rendered[4], 0), "[m4] 回答完毕");
  });

  it("folded summary block with a pruned message outside the block", () => {
    const rendered = runRound(
      () => [
        entry("user", "u0", [text("开场问题")]),
        entry("assistant", "a1", [text("回答一")]),
        entry("user", "u2", [text("第二个问题")]),
        entry("assistant", "a3", [
          toolPart("bash", "ls", LONG_OUTPUT),
          text("回答二"),
        ]),
        entry("assistant", "a4", [text("回答三")]),
      ],
      (state, lens) => {
        seedBlock(state, lens, 1, 1, 3, "第一段", "摘要正文");
        seedMark(state, lens, 3, 1, true, 100);
      },
      { promptTokens: 100_000, releasedPercent: 5, pendingViewChange: false },
    );

    assert.equal(rendered.length, 4);
    assert.equal(partText(rendered[0], 0), "[m1] 开场问题");
    assert.equal(rendered[1].info.synthetic, true);
    assert.equal(
      partText(rendered[1], 0),
      "[m2] [Block b1 · 2 条] 第一段\n摘要正文",
    );
    assert.equal(
      toolOutput(rendered[2], 0),
      `[m3] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
    assert.equal(partText(rendered[2], 1), "回答二");
    assert.equal(partText(rendered[3], 0), "[m4] 回答三");
  });

  it("error-input mark released by the gate", () => {
    const rendered = runRound(
      () => [
        entry("user", "u0", [text("问题")]),
        entry("assistant", "a1", [
          toolPart("bash", '"bad"', "boom", "error"),
          text("已失败"),
        ]),
      ],
      (state, snapshot) => {
        seedMark(state, snapshot, 1, 0, false, 3000);
      },
      { promptTokens: 100_000, releasedPercent: 0, pendingViewChange: false },
    );

    const toolState = (
      rendered[1].parts?.[0] as { state?: { input: unknown; output: unknown } }
    ).state;
    assert.equal(toolState?.input, PRUNED_TOOL_ERROR_INPUT_REPLACEMENT);
    assert.equal(toolState?.output, "[m2] boom");
    assert.equal(partText(rendered[1], 1), "已失败");
  });

  it("defensive anchors are skipped — only the resolvable region changes", () => {
    const rendered = runRound(
      () => [
        entry("user", "m0", [text("开场问题")]),
        entry("assistant", "m1", [
          reasoning("内心推理"),
          toolPart("bash", "ls", LONG_OUTPUT),
        ]),
      ],
      (state, snapshot) => {
        seedMark(state, snapshot, 1, 2, true, 100);
        seedMark(state, snapshot, 9, 0, true, 100);
        seedMark(state, snapshot, 1, 9, false, 100);
        seedMark(state, snapshot, 0, undefined, false, 100);
      },
      { promptTokens: 100_000, releasedPercent: 0, pendingViewChange: false },
    );

    assert.equal(partText(rendered[0], 0), "[m1] 开场问题");
    assert.equal(partText(rendered[1], 0), "内心推理");
    assert.equal(
      toolOutput(rendered[1], 1),
      `[m2] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
  });

  it("closed gate — only effective marks are written", () => {
    const rendered = runRound(
      () => [
        entry("user", "u0", [text("开场问题")]),
        entry("assistant", "a1", [toolPart("bash", "ls", LONG_OUTPUT)]),
        entry("assistant", "a2", [toolPart("bash", "pwd", LONG_OUTPUT)]),
      ],
      (state, snapshot) => {
        seedMark(state, snapshot, 1, 1, true, 100);
        seedMark(state, snapshot, 2, 1, false, 200);
      },
      {
        promptTokens: 100_000,
        releasedPercent: undefined,
        pendingViewChange: false,
      },
    );

    assert.equal(
      toolOutput(rendered[1], 0),
      `[m2] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
    assert.equal(toolOutput(rendered[2], 0), `[m3] ${LONG_OUTPUT}`);
  });
});

describe("summary message shape", () => {
  it("every output message keeps the v1 schema complete", () => {
    const msgs = [
      entry("user", "u0", [text("开场问题")]),
      entry("assistant", "a1", [
        reasoning("推理"),
        toolPart("bash", "ls", "o"),
      ]),
      entry("user", "u2", [text("第二个问题")]),
      entry("assistant", "a3", [text("回答")]),
    ];
    const lens = history(msgs);
    const state: SessionState = { blocks: new Map(), marks: new Map() };
    state.blocks.set(1, {
      start: 2,
      end: 4,
      title: "第一段",
      summary: "摘要正文",
      spanHash: computeSpanHash(lens, 2, 4),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
    const { items } = fold(lens, state);
    materializeRound(msgs, items, state);

    assert.equal(msgs.length, 3);
    for (const msg of msgs) {
      assert.equal(typeof msg.info.role, "string");
      assert.ok(msg.info.role.length > 0);
      assert.equal(typeof msg.info.id, "string");
      assert.ok(msg.info.id.length > 0);
      assert.ok(Array.isArray(msg.parts));
      for (const part of msg.parts ?? []) {
        assert.equal(typeof part.type, "string");
      }
    }
    assert.equal(new Set(msgs.map((msg) => msg.info.id)).size, msgs.length);
    assert.equal(msgs[2].info.synthetic, true);
    assert.equal(msgs[2].info.id, "zoo-fold-b1");
    assert.equal(msgs[2].parts?.length, 1);
    assert.deepEqual(msgs[2].parts?.[0], {
      type: "text",
      text: "[m3] [Block b1 · 2 条] 第一段\n摘要正文",
    });
  });
});

describe("render injection", () => {
  function noBlockFixture(): ContextMessageEntry[] {
    return [
      entry("user", "m0", [text("开场问题")]),
      entry("assistant", "m1", [
        reasoning("内心推理"),
        toolPart("bash", "ls", "out1"),
      ]),
      entry("user", "m2", [text("隐藏注入报告")], true),
      entry("user", "m3", [
        { type: "step-start", text: "步骤开始" },
        text("普通文本"),
      ]),
      entry("assistant", "m4", [text("回答完毕")]),
    ];
  }

  it("injects the dense prefix into text content and tool-output only", () => {
    const msgs = noBlockFixture();
    const lens = history(msgs);
    const state: SessionState = { blocks: new Map(), marks: new Map() };
    const { items } = fold(lens, state);
    materializeRound(msgs, items, state);

    assert.equal(
      (msgs[0].parts?.[0] as { text: string }).text,
      "[m1] 开场问题",
    );
    assert.equal((msgs[1].parts?.[0] as { text: string }).text, "内心推理");
    const toolState = (
      msgs[1].parts?.[1] as {
        state?: { input: string; output: string };
      }
    ).state;
    assert.equal(toolState?.input, "ls");
    assert.equal(toolState?.output, "[m2] out1");
    assert.equal((msgs[2].parts?.[0] as { text: string }).text, "隐藏注入报告");
    assert.equal((msgs[3].parts?.[0] as { text: string }).text, "步骤开始");
    assert.equal(
      (msgs[3].parts?.[1] as { text: string }).text,
      "[m3] 普通文本",
    );
    assert.equal(
      (msgs[4].parts?.[0] as { text: string }).text,
      "[m4] 回答完毕",
    );
  });

  it("never injects into thinking or tool-input regions", () => {
    const msgs = [
      entry("assistant", "a0", [
        reasoning("think"),
        toolPart("read", "a.ts", "content"),
      ]),
    ];
    const snapshot = history(msgs);
    const lens = snapshot.messages;
    assert.equal(isInjectableRegion(lens[0].regions[0]), false);
    assert.equal(isInjectableRegion(lens[0].regions[1]), false);
    assert.equal(isInjectableRegion(lens[0].regions[2]), true);

    const state: SessionState = { blocks: new Map(), marks: new Map() };
    const { items } = fold(snapshot, state);
    materializeRound(msgs, items, state);
    assert.equal((msgs[0].parts?.[0] as { text: string }).text, "think");
    const toolState = (
      msgs[0].parts?.[1] as {
        state?: { input: string; output: string };
      }
    ).state;
    assert.equal(toolState?.input, "a.ts");
    assert.equal(toolState?.output, "[m1] content");
  });

  it("numbers summary items and injects the prefix on the synthetic first line", () => {
    const msgs = [
      entry("user", "u0", [text("开场问题")]),
      entry("assistant", "a1", [text("回答一")]),
      entry("user", "u2", [text("第二个问题")]),
      entry("assistant", "a3", [text("回答二")]),
      entry("assistant", "a4", [text("回答三")]),
    ];
    const lens = history(msgs);
    const state: SessionState = { blocks: new Map(), marks: new Map() };
    state.blocks.set(1, {
      start: 1,
      end: 3,
      title: "第一段",
      summary: "摘要正文",
      spanHash: computeSpanHash(lens, 1, 3),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
    const { items } = fold(lens, state);
    materializeRound(msgs, items, state);

    assert.equal(msgs.length, 4);
    assert.equal(
      (msgs[0].parts?.[0] as { text: string }).text,
      "[m1] 开场问题",
    );
    assert.equal(msgs[1].info.synthetic, true);
    assert.equal(
      (msgs[1].parts?.[0] as { text: string }).text,
      "[m2] [Block b1 · 2 条] 第一段\n摘要正文",
    );
    assert.equal((msgs[2].parts?.[0] as { text: string }).text, "[m3] 回答二");
    assert.equal((msgs[3].parts?.[0] as { text: string }).text, "[m4] 回答三");
  });

  it("injects as a pure prefix — an existing line-start marker is preserved verbatim", () => {
    const msgs = [entry("user", "m0", [text("[m3] marked text")])];
    const lens = history(msgs);
    const state: SessionState = { blocks: new Map(), marks: new Map() };
    const { items } = fold(lens, state);
    materializeRound(msgs, items, state);
    assert.equal(
      (msgs[0].parts?.[0] as { text: string }).text,
      "[m1] [m3] marked text",
    );
  });

  it("a message with no injectable region keeps its raw text", () => {
    const msgs = [
      entry("assistant", "a0", [
        { type: "step-start", text: "步骤开始" },
        reasoning("think"),
      ]),
    ];
    const lens = history(msgs);
    const state: SessionState = { blocks: new Map(), marks: new Map() };
    const { items } = fold(lens, state);
    materializeRound(msgs, items, state);
    assert.equal((msgs[0].parts?.[0] as { text: string }).text, "步骤开始");
    assert.equal((msgs[0].parts?.[1] as { text: string }).text, "think");
  });
});

describe("host adapter immutability", () => {
  function fixture(): ContextMessageEntry[] {
    return [
      entry("user", "u0", [text("开场")]),
      entry("assistant", "a1", [
        reasoning("旧推理"),
        toolPart("bash", "ls", LONG_OUTPUT),
      ]),
    ];
  }

  it("applyEdits returns the edited copy and leaves the input untouched", () => {
    const adapter = createV1Adapter();
    const entries = fixture();
    const before = structuredClone(entries);
    const edits: RegionEdit[] = [
      { messageOrdinal: 0, regionIndex: 0, text: "改写" },
      {
        messageOrdinal: 1,
        regionIndex: 2,
        text: PRUNED_TOOL_OUTPUT_REPLACEMENT,
      },
    ];

    const out = adapter.applyEdits(entries, edits) as ContextMessageEntry[];

    assert.deepEqual(entries, before, "the caller's array is unchanged");
    assert.notEqual(out, entries, "a new array is returned");
    assert.equal(partText(out[0], 0), "改写");
    assert.equal(toolOutput(out[1], 1), PRUNED_TOOL_OUTPUT_REPLACEMENT);
  });

  it("materialize returns the rendered copy and leaves the input untouched", () => {
    const adapter = createV1Adapter();
    const entries = fixture();
    const before = structuredClone(entries);
    const snapshot = history(entries);
    const state = makeState();
    const items = fold(snapshot, state).items;
    const lens = history(entries).messages;
    const numbered = numberView(
      items,
      (ordinal) => lens[ordinal]?.hidden ?? true,
    );
    const plan = planViewRender(lens, items, numbered, state);

    const out = adapter.materialize(entries, plan) as ContextMessageEntry[];

    assert.deepEqual(entries, before, "the caller's array is unchanged");
    assert.notEqual(out, entries, "a new array is returned");
    assert.equal(partText(out[0], 0), "[m1] 开场");
    assert.equal(
      toolOutput(out[1], 1),
      `[m2] ${LONG_OUTPUT}`,
      "the rendered copy carries the line ref",
    );
  });

  it("appendUserMessage returns a new array", () => {
    const adapter = createV1Adapter();
    const entries = fixture();
    const before = structuredClone(entries);

    const out = adapter.appendUserMessage(
      entries,
      "zoo-nudge",
      "sess",
      "提醒",
    ) as ContextMessageEntry[];

    assert.deepEqual(entries, before, "the caller's array is unchanged");
    assert.equal(out.length, 3);
    assert.equal(out[2].info.id, "zoo-nudge");
  });

  it("a full round through the adapter equals the in-place render", () => {
    const adapter = createV1Adapter();
    const options: ReleaseOptions = {
      promptTokens: 100_000,
      releasedPercent: 0,
      pendingViewChange: false,
    };

    const reference = runRound(
      () => [
        entry("user", "u0", [text("开场")]),
        entry("assistant", "a1", [text("回答一")]),
        entry("user", "u2", [text("第二个问题")]),
        entry("assistant", "a3", [toolPart("bash", "ls", LONG_OUTPUT)]),
      ],
      (state, snapshot) => {
        seedBlock(state, snapshot, 1, 0, 2, "第一段", "摘要正文");
        seedMark(state, snapshot, 3, 1, true, 100);
      },
      options,
    );

    const state = makeState();
    const entries: ContextMessageEntry[] = [
      entry("user", "u0", [text("开场")]),
      entry("assistant", "a1", [text("回答一")]),
      entry("user", "u2", [text("第二个问题")]),
      entry("assistant", "a3", [toolPart("bash", "ls", LONG_OUTPUT)]),
    ];
    const before = structuredClone(entries);
    const snapshot = history(entries);
    seedBlock(state, snapshot, 1, 0, 2, "第一段", "摘要正文");
    seedMark(state, snapshot, 3, 1, true, 100);
    const edits = computeEdits(state, snapshot.messages, {
      ...options,
      protection: buildProtectionMap(snapshot.messages, 0, 0),
    });
    const withEdits = adapter.applyEdits(
      entries,
      edits,
    ) as ContextMessageEntry[];
    const editedSnapshot = history(withEdits);
    const items = fold(editedSnapshot, state).items;
    const lens = editedSnapshot.messages;
    const numbered = numberView(
      items,
      (ordinal) => lens[ordinal]?.hidden ?? true,
    );
    const out = adapter.materialize(
      withEdits,
      planViewRender(lens, items, numbered, state),
    ) as ContextMessageEntry[];

    assert.deepEqual(out, reference, "the adapter round matches the render");
    assert.deepEqual(
      entries,
      before,
      "the caller's fixture is never rewritten",
    );
  });
});

describe("render behavior", () => {
  it("applies a direct edit to the addressed v1 part and returns the array in place", () => {
    const entries = [
      entry("user", "u0", [text("开场")]),
      entry("assistant", "a1", [reasoning("旧推理")]),
    ];
    const snapshot = history(entries);
    const state = makeState();
    const edits: RegionEdit[] = [
      { messageOrdinal: 1, regionIndex: 0, text: "新推理" },
    ];
    applyEdits(entries, edits);
    const out = materializeRound(entries, fold(snapshot, state).items, state);
    assert.equal(out, entries, "same array reference returned");
    assert.equal(partText(entries[0], 0), "[m1] 开场");
    assert.equal(partText(entries[1], 0), "新推理");
  });

  it("applyEdits and materialize together equal one round", () => {
    const entries = [
      entry("user", "u0", [text("开场")]),
      entry("assistant", "a1", [
        reasoning("旧推理"),
        toolPart("bash", "ls", LONG_OUTPUT),
      ]),
    ];
    const state = makeState();
    const snapshot = history(entries);
    seedMark(state, snapshot, 1, 2, true, 100);
    const edits = computeEdits(state, snapshot.messages, {
      promptTokens: 100_000,
      releasedPercent: 0,
      pendingViewChange: false,
      protection: buildProtectionMap(snapshot.messages, 0, 0),
    });
    const items = fold(snapshot, state).items;

    applyEdits(entries, edits);
    const out = materializeRound(entries, items, state);
    assert.equal(out, entries, "same array reference returned");
    assert.equal(
      toolOutput(entries[1], 1),
      `[m2] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
  });

  it("skips edits whose anchor cannot be resolved", () => {
    const entries = [entry("user", "u0", [text("开场")])];
    const snapshot = history(entries);
    const state = makeState();
    const edits: RegionEdit[] = [
      { messageOrdinal: 9, regionIndex: 0, text: "x" },
      { messageOrdinal: 0, regionIndex: 5, text: "y" },
      { messageOrdinal: 0, text: "z" },
    ];
    applyEdits(entries, edits);
    materializeRound(entries, fold(snapshot, state).items, state);
    assert.equal(partText(entries[0], 0), "[m1] 开场");
  });

  it("materializes folded blocks as synthetic summary messages", () => {
    const entries = [
      entry("user", "u0", [text("开场问题")]),
      entry("assistant", "a1", [text("回答一")]),
      entry("user", "u2", [text("第二个问题")]),
      entry("assistant", "a3", [text("回答二")]),
      entry("assistant", "a4", [text("回答三")]),
    ];
    const snapshot = history(entries);
    const state = makeState();
    seedBlock(state, snapshot, 1, 1, 3, "第一段", "摘要正文");
    materializeRound(entries, fold(snapshot, state).items, state);

    assert.equal(entries.length, 4);
    assert.equal(entries[1].info.synthetic, true);
    assert.equal(
      partText(entries[1], 0),
      "[m2] [Block b1 · 2 条] 第一段\n摘要正文",
    );
    assert.equal(partText(entries[0], 0), "[m1] 开场问题");
    assert.equal(partText(entries[2], 0), "[m3] 回答二");
    assert.equal(partText(entries[3], 0), "[m4] 回答三");
  });
});
