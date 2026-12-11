import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type CompressOptions,
  type CompressRangeInput,
  compressRanges,
  resolveSpan,
  SUPERSEDED_BLOCKS_LEAD_IN,
  validateRange,
} from "../../../../src/core/context/compress.js";
import { fold } from "../../../../src/core/context/fold.js";
import type {
  HostMessage,
  Projection,
} from "../../../../src/core/context/lens.js";
import { project } from "../../../../src/core/context/lens.js";
import { estimateMessageHeuristic } from "../../../../src/core/context/measure.js";
import { computeEligibility } from "../../../../src/core/context/nudge.js";
import { buildProtectionMap } from "../../../../src/core/context/protection-map.js";
import {
  computeSpanHash,
  validateBlock,
} from "../../../../src/core/context/spanhash.js";
import type { SessionState } from "../../../../src/core/context/state.js";
import { markKey } from "../../../../src/core/context/state.js";
import type { NumberedItem } from "../../../../src/core/context/view-refs.js";
import { numberView } from "../../../../src/core/context/view-refs.js";
import {
  makeAssistantMsg,
  makeBlock,
  makeMark,
  makeMsg,
  makeState,
  makeToolResultMsg,
  projectMessages,
} from "../../../testkits/context.js";

function makeTranscript(count: number): HostMessage[] {
  const msgs: HostMessage[] = [];
  if (count > 0) {
    msgs.push(makeMsg("user", [`prompt 0 ${"x".repeat(60)}`]));
  }
  for (let i = 1; i < count; i++) {
    msgs.push(makeAssistantMsg({ text: `reply ${i} ${"x".repeat(60)}` }));
  }
  return msgs;
}

function numberedViewOf(
  snapshot: Projection,
  state: SessionState,
): NumberedItem[] {
  const { items } = fold(snapshot, state);
  return numberView(items, (ordinal) => snapshot.messages[ordinal].hidden);
}

function numberedView(
  history: HostMessage[],
  state: SessionState,
): NumberedItem[] {
  return numberedViewOf(projectMessages(history), state);
}

function ordinalLine(items: NumberedItem[], ordinal: number): string | null {
  const entry = items.find(
    (item) =>
      item.item.type === "original" &&
      item.item.start <= ordinal &&
      ordinal < item.item.end,
  );
  return entry === undefined ? null : `m${entry.n}`;
}

function summaryLineOf(items: NumberedItem[]): number | null {
  const entry = items.find((item) => item.item.type === "summary");
  return entry === undefined ? null : entry.n;
}

function compressRange(
  history: HostMessage[],
  items: NumberedItem[],
  state: SessionState,
  fromOrdinal: number,
  toOrdinal: number,
  title: string,
  summary: string,
) {
  const fromRef = ordinalLine(items, fromOrdinal);
  const toRef = ordinalLine(items, toOrdinal);
  assert.ok(fromRef !== null, `ordinal ${fromOrdinal} must be visible`);
  assert.ok(toRef !== null, `ordinal ${toOrdinal} must be visible`);
  return compressRanges(
    projectMessages(history),
    items,
    state,
    buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
    OPTIONS,
    [{ fromRef, toRef, title, summary }],
  );
}

const ACTIVE_MESSAGES = 2;

const ACTIVE_TOKENS = 30;

const OPTIONS: CompressOptions = { thresholdTokens: 20 };

describe("resolveSpan — endpoint resolution", () => {
  it("resolves original line refs to ordinal intervals", () => {
    const history = makeTranscript(6);
    const state = makeState();
    const items = numberedView(history, state);
    assert.deepEqual(resolveSpan(items, state, "m2", "m5"), {
      start: 1,
      end: 5,
    });
  });

  it("rejects a reversed pair of refs with an order error", () => {
    const history = makeTranscript(6);
    const state = makeState();
    const items = numberedView(history, state);
    const result = resolveSpan(items, state, "m5", "m2");
    assert.ok("error" in result);
    assert.ok(result.error.includes("顺序颠倒"));
    assert.ok(result.error.includes("m5"));
    assert.ok(result.error.includes("m2"));
    assert.deepEqual(resolveSpan(items, state, "m2", "m5"), {
      start: 1,
      end: 5,
    });
  });

  it("covers the whole block when an endpoint lands on a summary item", () => {
    const history = makeTranscript(8);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6));
    const items = numberedView(history, state);
    const summaryLine = summaryLineOf(items);
    assert.ok(summaryLine !== null);
    assert.deepEqual(resolveSpan(items, state, "m2", `m${summaryLine}`), {
      start: 1,
      end: 6,
    });
  });

  it("rejects a ref that is not an mN form", () => {
    const history = makeTranscript(4);
    const state = makeState();
    const items = numberedView(history, state);
    const result = resolveSpan(items, state, "abc", "m2");
    assert.ok("error" in result);
    assert.ok(result.error.includes("mN"));
    assert.ok(result.error.includes("[mN]"));
  });

  it("enriches an out-of-view error with the block id and decompress option", () => {
    const history = makeTranscript(6);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 3));
    const items = numberedView(history, state);
    const result = resolveSpan(items, state, "m9", "m2");
    assert.ok("error" in result);
    assert.ok(result.error.includes("b1"));
    assert.ok(result.error.includes("decompress"));
    assert.ok(result.error.includes("不存在"));
  });

  it("keeps the plain out-of-view error when no active block exists", () => {
    const history = makeTranscript(4);
    const state = makeState();
    const items = numberedView(history, state);
    const result = resolveSpan(items, state, "m9", "m2");
    assert.ok("error" in result);
    assert.ok(result.error.includes("行号 m9 不存在"));
    assert.ok(!result.error.includes("decompress"));
  });
});

describe("validateRange — protection-zone gate", () => {
  it("rejects a range reaching into the protected window", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      1,
      9,
    );
    assert.ok(result.error !== null);
    assert.ok(
      result.error.includes("包含受保护的最近活跃对话内容"),
      result.error,
    );
    assert.ok(result.error.includes("范围 m2 至 m9"), result.error);
    assert.ok(result.error.includes("（从 m9 开始）"), result.error);
    assert.ok(result.error.includes("请将终点改为 m8 或更早"), result.error);
    assert.ok(!result.error.includes("[1, 9)"), result.error);
  });

  it("accepts a range ending exactly at the boundary", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      1,
      8,
    );
    assert.equal(result.error, null);
  });

  it("names a consistent boundary when it lands inside a tool unit", () => {
    const history: HostMessage[] = [makeMsg("user", ["q0"])];
    for (let i = 1; i <= 3; i++) {
      history.push(
        makeAssistantMsg({
          toolCalls: [
            {
              name: "bash",
              input: "x",
              output: "",
              outputRef: { ordinal: history.length + 1 },
            },
          ],
        }),
      );
      history.push(makeToolResultMsg("y".repeat(100)));
    }
    history.push(makeMsg("user", ["last question"]));
    history.push(makeAssistantMsg({ text: "done" }));

    const state = makeState();
    const items = numberedView(history, state);
    const options: CompressOptions = { thresholdTokens: 20 };
    const result = validateRange(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, 5, 0),
      options,
      1,
      6,
    );
    assert.ok(result.error !== null);
    assert.ok(result.error.includes("（从 m3 开始）"), result.error);
    assert.ok(result.error.includes("请将终点改为 m2 或更早"), result.error);
    assert.ok(!result.error.includes("请将终点改为 m3"), result.error);
    const free = resolveSpan(items, state, "m2", "m2");
    assert.ok(!("error" in free) && free.end <= 4);
  });
});

describe("validateRange — user-instruction gate", () => {
  it("rejects a range containing the first user instruction", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      0,
      5,
    );
    assert.ok(result.error !== null);
    assert.ok(result.error.includes("用户指令"), result.error);
    assert.ok(
      result.error.includes("所有非隐藏用户指令都受保护"),
      result.error,
    );
    assert.ok(result.error.includes("（m1）"), result.error);
  });

  it("accepts work strictly after the user instruction", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      1,
      6,
    );
    assert.equal(result.error, null);
  });

  it("rejects a middle user instruction and names it", () => {
    const history = makeTranscript(10);
    history[4] = makeMsg("user", ["middle instruction"]);
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, 0),
      OPTIONS,
      3,
      6,
    );
    assert.ok(result.error !== null);
    assert.ok(result.error.includes("用户指令"), result.error);
    assert.ok(result.error.includes("（m5）"), result.error);
    assert.ok(
      result.error.includes("所有非隐藏用户指令都受保护"),
      result.error,
    );
  });
});

describe("validateRange — overlap gate", () => {
  it("rejects a partial overlap with an active block", () => {
    const history = makeTranscript(10);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6));
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      4,
      8,
    );
    assert.ok(result.error !== null);
    assert.ok(result.error.includes("部分重叠"));
    assert.ok(result.error.includes("b1"));
    assert.ok(result.error.includes("范围 m3 至 m5"), result.error);
    assert.ok(result.error.includes("摘要行 m3"), result.error);
    assert.ok(result.error.includes("请将范围扩展到完整覆盖 m3"), result.error);
  });

  it("accepts a range disjoint from every active block", () => {
    const history = makeTranscript(10);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6));
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      6,
      8,
    );
    assert.equal(result.error, null);
  });
});

describe("validateRange — swallow gate", () => {
  it("collects a fully-covered active block for consumption", () => {
    const history = makeTranscript(10);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6));
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      2,
      8,
    );
    assert.equal(result.error, null);
    assert.deepEqual(
      result.swallowed.map((ref) => ref.id),
      [1],
    );
    assert.deepEqual(result.coveredInactive, []);
  });

  it("collects a fully-covered terminal block as an absorbed record", () => {
    const history = makeTranscript(10);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6, { status: "consumed" }));
    state.blocks.set(2, makeBlock(history, 6, 8, { status: "stale" }));
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      2,
      8,
    );
    assert.equal(result.error, null);
    assert.deepEqual(result.swallowed, []);
    assert.deepEqual(
      result.coveredInactive.map((ref) => ref.id),
      [1, 2],
    );
  });

  it("ignores a partially-covered terminal block entirely", () => {
    const history = makeTranscript(10);
    const state = makeState();
    state.blocks.set(1, makeBlock(history, 2, 6, { status: "consumed" }));
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      4,
      8,
    );
    assert.equal(result.error, null);
    assert.deepEqual(result.swallowed, []);
    assert.deepEqual(result.coveredInactive, []);
  });
});

describe("validateRange — phantom gate", () => {
  it("rejects a range below the threshold", () => {
    const history = [
      makeMsg("user", ["开场"]),
      makeAssistantMsg({ text: "好的" }),
      makeAssistantMsg({ text: "收到" }),
      makeAssistantMsg({ text: "完成" }),
      makeAssistantMsg({ text: "继续" }),
      makeAssistantMsg({ text: "明白" }),
      makeAssistantMsg({ text: "最后" }),
      makeAssistantMsg({ text: "回复" }),
    ];
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, 0, 0),
      { thresholdTokens: 50 },
      1,
      5,
    );
    assert.ok(result.error !== null);
    assert.ok(result.error.includes("无法带来足够收益"));
    assert.ok(result.error.includes("50"));
    assert.ok(result.error.includes("范围 m2 至 m5"), result.error);
    assert.ok(result.error.includes("低于最小压缩规模"), result.error);
    assert.ok(!result.error.includes("[1, 5)"), result.error);
  });

  it("accepts a range at or above the threshold", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const result = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      1,
      3,
    );
    assert.equal(result.error, null);
  });
});

function makeToolInputMsg(input: string): HostMessage {
  return {
    role: "assistant",
    hidden: false,
    regions: [{ kind: "tool-input", get: () => input }],
  };
}

function makePairTranscript(): Projection {
  const messages = [
    makeMsg("user", ["开场问题"]),
    makeToolInputMsg('{"cmd":"ls"}'),
    makeToolResultMsg(`data 1 ${"x".repeat(40)}`),
    makeToolInputMsg('{"cmd":"find"}'),
    makeToolResultMsg(`data 2 ${"x".repeat(40)}`),
    makeMsg("user", ["最后一个问题"]),
    makeAssistantMsg({ text: "回答完毕" }),
  ];
  return project(messages, [
    {
      name: "bash",
      status: "completed",
      input: { ordinal: 1, regionIndex: 0 },
      output: { ordinal: 2, regionIndex: 0 },
    },
    {
      name: "bash",
      status: "completed",
      input: { ordinal: 3, regionIndex: 0 },
      output: { ordinal: 4, regionIndex: 0 },
    },
  ]);
}

const PAIR_OPTIONS: CompressOptions = { thresholdTokens: 0 };

describe("validateRange — full unit coverage", () => {
  it("resolves a pair line to the whole call/result unit interval", () => {
    const transcript = makePairTranscript();
    const state = makeState();
    const items = numberedViewOf(transcript, state);
    assert.deepEqual(resolveSpan(items, state, "m2", "m2"), {
      start: 1,
      end: 3,
    });
  });

  it("accepts a range covering exactly one complete unit", () => {
    const transcript = makePairTranscript();
    const state = makeState();
    const result = validateRange(
      transcript,
      numberedViewOf(transcript, state),
      state,
      buildProtectionMap(transcript.messages, 0, 0),
      PAIR_OPTIONS,
      1,
      3,
    );
    assert.equal(result.error, null);
  });
});

describe("compressRanges — full unit coverage", () => {
  it("compresses exactly one complete call/result unit", () => {
    const transcript = makePairTranscript();
    const state = makeState();
    const items = numberView(
      fold(transcript, state).items,
      (ordinal) => transcript.messages[ordinal].hidden,
    );
    const result = compressRanges(
      transcript,
      items,
      state,
      buildProtectionMap(transcript.messages, 0, 0),
      PAIR_OPTIONS,
      [{ fromRef: "m2", toRef: "m2", title: "整对", summary: "摘要。" }],
    );
    assert.equal(result.failed.length, 0);
    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].start, 1);
    assert.equal(result.created[0].end, 3);
  });
});

describe("compressRanges — block creation", () => {
  it("creates a block with complete fields and a self-validating spanHash", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRange(
      history,
      items,
      state,
      1,
      5,
      "执行主题",
      "摘要。",
    );
    assert.deepEqual(result.failed, []);
    assert.equal(result.error, undefined);
    assert.equal(result.created.length, 1);
    const block = result.created[0];
    assert.equal(block.start, 1);
    assert.equal(block.end, 6);
    assert.equal(block.title, "执行主题");
    assert.equal(block.status, "active");
    assert.equal(
      block.spanHash,
      computeSpanHash(projectMessages(history), 1, 6),
    );
    assert.ok(validateBlock(projectMessages(history), block));
    assert.equal(typeof block.createdAt, "number");
    assert.ok(block.compressedTokens > block.summaryTokens);
    assert.equal(block.summary, "摘要。");
    assert.equal(state.blocks.size, 1);
    assert.equal(state.blocks.get(1), block);
  });
});

describe("compressRanges — pending-mark accounting", () => {
  it("adds swallowed pending-mark tokens and removes the marks", () => {
    const history = makeTranscript(10);
    const state = makeState();
    state.marks.set(
      markKey(3),
      makeMark({ anchorOrdinal: 3, contentTokens: 30 }),
    );
    state.marks.set(
      markKey(4, 0),
      makeMark({ anchorOrdinal: 4, regionIndex: 0, contentTokens: 20 }),
    );
    state.marks.set(
      markKey(2),
      makeMark({ anchorOrdinal: 2, contentTokens: 99, effective: true }),
    );
    const items = numberedView(history, state);
    const result = compressRange(history, items, state, 1, 5, "主题", "摘要。");

    assert.equal(result.swallowedMarks, 2);
    let expected = 30 + 20;
    for (let i = 1; i < 6; i++) {
      expected += estimateMessageHeuristic(history[i]);
    }
    assert.equal(result.created[0].compressedTokens, expected);
    assert.equal(state.marks.has(markKey(3)), false);
    assert.equal(state.marks.has(markKey(4, 0)), false);
    assert.equal(state.marks.get(markKey(2))?.effective, true);
  });
});

describe("compressRanges — batch semantics", () => {
  it("creates three blocks for three valid non-overlapping ranges in one pass", () => {
    const history = makeTranscript(12);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        { fromRef: "m2", toRef: "m3", title: "主题A", summary: "摘要A。" },
        { fromRef: "m4", toRef: "m7", title: "主题B", summary: "摘要B。" },
        { fromRef: "m8", toRef: "m9", title: "主题C", summary: "摘要C。" },
      ],
    );
    assert.deepEqual(result.failed, []);
    assert.equal(result.created.length, 3);
    assert.deepEqual(
      result.created.map((b) => [b.start, b.end]),
      [
        [1, 3],
        [3, 7],
        [7, 9],
      ],
    );
    assert.equal(state.blocks.size, 3);
    assert.equal(state.blocks.get(1)?.title, "主题A");
    assert.equal(state.blocks.get(2)?.title, "主题B");
    assert.equal(state.blocks.get(3)?.title, "主题C");
    for (const block of state.blocks.values()) {
      assert.ok(validateBlock(projectMessages(history), block));
    }
  });

  it("rejects a range that would consume an earlier range's block (same snapshot)", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        { fromRef: "m2", toRef: "m4", title: "主题A", summary: "摘要A。" },
        { fromRef: "m2", toRef: "m8", title: "主题B", summary: "摘要B。" },
      ],
    );
    assert.deepEqual(result.created, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].index, 2);
    assert.ok(result.failed[0].error.includes("消费"));
    assert.equal(state.blocks.size, 0);
  });

  it("rejects the whole batch when any range fails a gate, naming the range", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        { fromRef: "m2", toRef: "m4", title: "主题A", summary: "摘要A。" },
        { fromRef: "m8", toRef: "m10", title: "主题B", summary: "摘要B。" },
      ],
    );
    assert.deepEqual(result.created, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].index, 2);
    assert.ok(
      result.failed[0].error.includes("包含受保护的最近活跃对话内容"),
      result.failed[0].error,
    );
    assert.equal(state.blocks.size, 0);
  });

  it("consumes a pre-existing block in one batch range alongside an independent range", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        { fromRef: "m2", toRef: "m5", title: "主题A", summary: "摘要A。" },
        { fromRef: "m6", toRef: "m7", title: "主题B", summary: "摘要B。" },
      ],
    );
    assert.deepEqual(result.failed, []);
    assert.equal(result.created.length, 2);
    assert.equal(state.blocks.get(1)?.status, "consumed");
    const b2 = state.blocks.get(2);
    assert.ok(b2 !== undefined);
    assert.deepEqual([b2.start, b2.end], [1, 6]);
    assert.ok(b2.summary.includes("--- b1: 第一段主题 ---"));
    const b3 = state.blocks.get(3);
    assert.ok(b3 !== undefined);
    assert.deepEqual([b3.start, b3.end], [6, 8]);
    assert.equal(b3.status, "active");
  });

  it("commits each block's compressedTokens from the single prepared account (batch)", () => {
    const history = makeTranscript(12);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const consumedBlock = state.blocks.get(1);
    assert.ok(consumedBlock !== undefined);

    state.marks.set(
      markKey(3),
      makeMark({ anchorOrdinal: 3, contentTokens: 30 }),
    );
    state.marks.set(
      markKey(6, 0),
      makeMark({ anchorOrdinal: 6, regionIndex: 0, contentTokens: 25 }),
    );
    state.marks.set(
      markKey(7),
      makeMark({ anchorOrdinal: 7, contentTokens: 99, effective: true }),
    );

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        { fromRef: "m2", toRef: "m5", title: "主题A", summary: "摘要A。" },
        { fromRef: "m6", toRef: "m7", title: "主题B", summary: "摘要B。" },
      ],
    );
    assert.deepEqual(result.failed, []);
    assert.equal(result.created.length, 2);
    assert.equal(result.swallowedMarks, 2, "one pending mark per range");

    const intervalTokensOf = (start: number, end: number): number => {
      let total = 0;
      for (let i = start; i < end; i++) {
        total += estimateMessageHeuristic(history[i]);
      }
      return total;
    };
    const [blockA, blockB] = result.created;
    assert.equal(
      blockA.compressedTokens,
      intervalTokensOf(1, 6) + 30 - consumedBlock.compressedTokens,
      "range A: interval + mark tokens − consumed block",
    );
    assert.equal(
      blockB.compressedTokens,
      intervalTokensOf(6, 8) + 25,
      "range B: interval + mark tokens (effective mark excluded)",
    );
  });
});

describe("compressRanges — maxRanges and title rules", () => {
  it("rejects a call exceeding maxRanges with batch guidance", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      { ...OPTIONS, maxRanges: 1 },
      [
        { fromRef: "m2", toRef: "m3", title: "A", summary: "s" },
        { fromRef: "m4", toRef: "m5", title: "B", summary: "s" },
      ],
    );
    assert.deepEqual(result.created, []);
    assert.ok(result.error !== undefined);
    assert.ok(result.error.includes("分批"));
    assert.ok(result.error.includes("1 个"));
    assert.equal(state.blocks.size, 0);
  });

  it("rejects an empty title with range-indexed guidance", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [{ fromRef: "m2", toRef: "m3", title: "   ", summary: "s" }],
    );
    assert.deepEqual(result.created, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].index, 1);
    assert.ok(result.failed[0].error.includes("title 不能为空"));
    assert.equal(state.blocks.size, 0);
  });

  it("rejects a title containing control characters", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [{ fromRef: "m2", toRef: "m3", title: "a\nb", summary: "s" }],
    );
    assert.ok(result.failed[0]?.error.includes("控制字符"));
    assert.equal(state.blocks.size, 0);
  });

  it("rejects a title with three or more consecutive hyphens", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [{ fromRef: "m2", toRef: "m3", title: "a---b", summary: "s" }],
    );
    assert.ok(result.failed[0]?.error.includes("连字符"));
    assert.equal(state.blocks.size, 0);
  });

  it("rejects a title over 80 characters", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [{ fromRef: "m2", toRef: "m3", title: "x".repeat(81), summary: "s" }],
    );
    assert.ok(result.failed[0]?.error.includes("80 字符上限"));
    assert.equal(state.blocks.size, 0);
  });

  it("trims surrounding whitespace from a valid title", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [{ fromRef: "m2", toRef: "m3", title: "  主题  ", summary: "s" }],
    );
    assert.deepEqual(result.failed, []);
    assert.equal(result.created[0].title, "主题");
  });
});

describe("compressRanges — apply-time gates", () => {
  it("fires the dedicated no-new-content error for a range equal to a block span", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");

    const items = numberedView(history, state);
    const summaryLine = summaryLineOf(items);
    assert.ok(summaryLine !== null);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: `m${summaryLine}`,
          toRef: `m${summaryLine}`,
          title: "重复主题",
          summary: "重复摘要。",
        },
      ],
    );
    assert.deepEqual(result.created, []);
    assert.equal(result.failed.length, 1);
    assert.ok(result.failed[0].error.includes("没有带来新的可压缩内容"));
    assert.ok(!result.failed[0].error.includes("收益为负"));
    assert.equal(state.blocks.size, 1);
    assert.equal(state.blocks.get(1)?.status, "active");
  });

  it("rejects a negative benefit evaluated over the merged summary", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: "m2",
          toRef: "m5",
          title: "长主题",
          summary: "y".repeat(300),
        },
      ],
    );
    assert.deepEqual(result.created, []);
    assert.equal(result.failed.length, 1);
    assert.ok(result.failed[0].error.includes("收益为负"));
    assert.equal(state.blocks.size, 1);
    assert.equal(state.blocks.get(1)?.status, "active");
  });

  it("swallows a covered block and merges index lines without double counting", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const b1 = state.blocks.get(1);
    assert.ok(b1 !== undefined);

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: "m2",
          toRef: "m5",
          title: "第二段主题",
          summary: "第二段摘要。",
        },
      ],
    );
    assert.equal(result.failed.length, 0);
    const b2 = result.created[0];
    assert.deepEqual([b2.start, b2.end], [1, 6]);
    assert.ok(b2.summary.includes(SUPERSEDED_BLOCKS_LEAD_IN));
    assert.ok(b2.summary.includes("--- b1: 第一段主题 ---"));
    assert.ok(!b2.summary.includes("第一段摘要。"));
    assert.equal(state.blocks.get(1)?.status, "consumed");
    let intervalTokens = 0;
    for (let i = 1; i < 6; i++) {
      intervalTokens += estimateMessageHeuristic(history[i]);
    }
    assert.equal(b2.compressedTokens, intervalTokens - b1.compressedTokens);
    assert.ok(validateBlock(projectMessages(history), b2));
  });

  it("nets an absorbed record whose content a consumed parent still folds", () => {
    const history = makeTranscript(16);
    const state = makeState();
    compressRange(
      history,
      numberedView(history, state),
      state,
      2,
      3,
      "第一段主题",
      "第一段摘要。",
    );
    const b1 = state.blocks.get(1);
    assert.ok(b1 !== undefined);
    const gen2 = compressRange(
      history,
      numberedView(history, state),
      state,
      1,
      5,
      "第二段主题",
      "第二段摘要。",
    );
    assert.equal(gen2.failed.length, 0);
    const b2 = state.blocks.get(2);
    assert.ok(b2 !== undefined);
    assert.equal(b1.status, "consumed");

    const thirdItems = numberedView(history, state);
    const summaryLine = summaryLineOf(thirdItems);
    assert.ok(summaryLine !== null);
    const toRef = ordinalLine(thirdItems, 11);
    assert.ok(toRef !== null);
    const gen3 = compressRanges(
      projectMessages(history),
      thirdItems,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: `m${summaryLine}`,
          toRef,
          title: "第三段主题",
          summary: "第三段摘要。",
        },
      ],
    );
    assert.equal(gen3.failed.length, 0);
    const b3 = gen3.created[0];
    assert.deepEqual([b3.start, b3.end], [1, 12]);
    assert.ok(b3.summary.includes("--- b1: 第一段主题 ---"));
    assert.ok(b3.summary.includes("--- b2: 第二段主题 ---"));

    let intervalTokens = 0;
    for (let i = 1; i < 12; i++) {
      intervalTokens += estimateMessageHeuristic(history[i]);
    }
    assert.equal(
      b3.compressedTokens,
      intervalTokens - b2.compressedTokens - b1.compressedTokens,
    );
    let freshTokens = 0;
    for (let i = 6; i < 12; i++) {
      freshTokens += estimateMessageHeuristic(history[i]);
    }
    assert.equal(b3.compressedTokens, freshTokens);
  });

  it("does not net an absorbed record whose content is visible again", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const b1 = state.blocks.get(1);
    assert.ok(b1 !== undefined);
    b1.status = "stale";

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: ordinalLine(items, 2) as string,
          toRef: ordinalLine(items, 3) as string,
          title: "重压缩主题",
          summary: "重压缩摘要。",
        },
      ],
    );

    assert.equal(result.failed.length, 0);
    const b2 = result.created[0];
    assert.ok(b2.summary.includes("--- b1: 第一段主题 ---"));
    assert.equal(b2.compressedTokens, b1.compressedTokens);
    assert.equal(state.blocks.get(1)?.status, "stale");
    assert.equal(state.blocks.size, 2);
  });

  it("re-compresses a stale span under a fresh id, never reusing b1", () => {
    const history = makeTranscript(10);
    const state = makeState();
    compressRange(
      history,
      numberedView(history, state),
      state,
      2,
      3,
      "第一段",
      "第一段摘要。",
    );
    const b1 = state.blocks.get(1);
    assert.ok(b1 !== undefined);
    b1.status = "stale";

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: ordinalLine(items, 2) as string,
          toRef: ordinalLine(items, 3) as string,
          title: "重压缩",
          summary: "重压缩摘要。",
        },
      ],
    );

    assert.equal(result.failed.length, 0);
    const created = result.created[0];
    assert.equal(created.status, "active");
    assert.equal(state.blocks.get(2), created);
    assert.notEqual(state.blocks.get(1), created);
    assert.equal(state.blocks.size, 2);
    assert.equal(state.blocks.get(1)?.status, "stale");
    assert.equal(state.blocks.get(1)?.summary, "第一段摘要。");
    assert.equal(state.nextBlockId, 3);
  });

  it("does not net an absorbed record left visible by a restore", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const b1 = state.blocks.get(1);
    assert.ok(b1 !== undefined);
    b1.status = "consumed";

    const items = numberedView(history, state);
    const result = compressRanges(
      projectMessages(history),
      items,
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      [
        {
          fromRef: ordinalLine(items, 2) as string,
          toRef: ordinalLine(items, 3) as string,
          title: "重压缩主题",
          summary: "重压缩摘要。",
        },
      ],
    );

    assert.equal(result.failed.length, 0);
    assert.equal(result.created[0].compressedTokens, b1.compressedTokens);
  });
});

function runNewBatch(
  history: HostMessage[],
  state: SessionState,
  ranges: CompressRangeInput[],
  protection = buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
  options: CompressOptions = OPTIONS,
): { ok: boolean; error?: string; count?: number } {
  const items = numberedView(history, state);
  const result = compressRanges(
    projectMessages(history),
    items,
    state,
    protection,
    options,
    ranges,
  );
  if (result.error !== undefined) return { ok: false, error: result.error };
  if (result.failed.length > 0)
    return { ok: false, error: result.failed[0].error };
  return { ok: true, count: result.created.length };
}

describe("end-to-end gate decisions", () => {
  it("accepts a valid plain range", () => {
    const result = runNewBatch(makeTranscript(10), makeState(), [
      { fromRef: "m2", toRef: "m6", title: "主题", summary: "摘要。" },
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
  });

  it("rejects a range reaching into the protection zone", () => {
    const result = runNewBatch(makeTranscript(10), makeState(), [
      { fromRef: "m2", toRef: "m9", title: "主题", summary: "摘要。" },
    ]);
    assert.equal(result.ok, false);
    assert.ok(
      result.error?.includes("包含受保护的最近活跃对话内容"),
      result.error,
    );
  });

  it("rejects a range containing a user instruction", () => {
    const result = runNewBatch(makeTranscript(10), makeState(), [
      { fromRef: "m1", toRef: "m5", title: "主题", summary: "摘要。" },
    ]);
    assert.equal(result.ok, false);
    assert.ok(result.error?.includes("用户指令"), result.error);
  });

  it("rejects a phantom range below the threshold", () => {
    const newHistory: HostMessage[] = [
      makeMsg("user", ["开场"]),
      makeAssistantMsg({ text: "好的" }),
      makeAssistantMsg({ text: "继续" }),
      makeAssistantMsg({ text: "收到" }),
      makeAssistantMsg({ text: "明白" }),
      makeAssistantMsg({ text: "完成" }),
      makeAssistantMsg({ text: "最后" }),
      makeAssistantMsg({ text: "回复" }),
    ];
    const phantomOptions: CompressOptions = { thresholdTokens: 50 };
    const result = runNewBatch(
      newHistory,
      makeState(),
      [{ fromRef: "m2", toRef: "m5", title: "主题", summary: "摘要。" }],
      buildProtectionMap(newHistory, 0, 0),
      phantomOptions,
    );
    assert.equal(result.ok, false);
    assert.ok(result.error?.includes("无法带来足够收益"), result.error);
  });

  it("rejects a partial overlap with an active block (gate level)", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 5, "第一段主题", "第一段摘要。");
    const newError = validateRange(
      projectMessages(history),
      numberedView(history, state),
      state,
      buildProtectionMap(history, ACTIVE_MESSAGES, ACTIVE_TOKENS),
      OPTIONS,
      4,
      8,
    ).error;
    assert.ok(newError !== null);
    assert.ok(newError.includes("部分重叠"));
    assert.ok(newError.includes("范围 m3 至 m5"), newError);
    assert.ok(newError.includes("摘要行 m3"), newError);
  });

  it("swallows a fully-covered block in a later batch range", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const result = runNewBatch(history, state, [
      { fromRef: "m2", toRef: "m6", title: "主题B", summary: "摘要B。" },
    ]);
    const consumed = state.blocks.get(1);
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
    assert.equal(consumed?.status, "consumed");
  });

  it("rejects a range equal to a block span (no-new-content)", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const items = numberedView(history, state);
    const summaryLine = summaryLineOf(items);
    assert.ok(summaryLine !== null);
    const result = runNewBatch(history, state, [
      {
        fromRef: `m${summaryLine}`,
        toRef: `m${summaryLine}`,
        title: "重复主题",
        summary: "重复摘要。",
      },
    ]);
    assert.equal(result.ok, false);
    assert.ok(result.error?.includes("没有带来新的可压缩内容"));
  });

  it("rejects a negative benefit evaluated over the merged summary", () => {
    const history = makeTranscript(10);
    const state = makeState();
    const initial = numberedView(history, state);
    compressRange(history, initial, state, 2, 3, "第一段主题", "第一段摘要。");
    const result = runNewBatch(history, state, [
      { fromRef: "m2", toRef: "m6", title: "长主题", summary: "y".repeat(300) },
    ]);
    assert.equal(result.ok, false);
    assert.ok(result.error?.includes("收益为负"));
  });

  it("rejects a reversed range pair with an order error", () => {
    const result = runNewBatch(makeTranscript(10), makeState(), [
      { fromRef: "m6", toRef: "m2", title: "主题", summary: "摘要。" },
    ]);
    assert.equal(result.ok, false);
    assert.ok(result.error?.includes("顺序颠倒"));
  });
});

describe("nudge alignment", () => {
  it("advertises a window the compression gates accept", () => {
    const history: HostMessage[] = [makeMsg("user", ["instruction"])];
    for (let i = 1; i <= 20; i++) {
      history.push(makeAssistantMsg({ text: `step ${i} ${"x".repeat(60)}` }));
    }
    const state = makeState();
    const items = numberedView(history, state);
    const protection = buildProtectionMap(history, 2, 0);
    const eligibility = computeEligibility(protection, history, items, {
      thresholdTokens: 0,
    });
    assert.ok(eligibility !== null, "a work segment is advertised");

    const span = resolveSpan(
      items,
      state,
      eligibility.startRef,
      eligibility.endRef,
    );
    assert.ok(!("error" in span), "the advertised refs resolve");
    const result = validateRange(
      projectMessages(history),
      items,
      state,
      protection,
      { thresholdTokens: 0 },
      span.start,
      span.end,
    );
    assert.equal(result.error, null, "the advertised window passes the gates");
  });
});
