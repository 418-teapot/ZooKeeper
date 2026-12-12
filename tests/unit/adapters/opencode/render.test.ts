import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createOpenCodeAdapter } from "../../../../src/adapters/opencode/adapter.js";
import { history } from "../../../../src/adapters/opencode/history.js";
import {
  applyEdits,
  materialize,
} from "../../../../src/adapters/opencode/render.js";
import type {
  OpenCodeAssistantMessage,
  OpenCodeMessage,
  OpenCodeToolMessage,
  OpenCodeUserMessage,
} from "../../../../src/adapters/opencode/types.js";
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

const LONG_OUTPUT = "x".repeat(500);

function userMsg(id: string, text: string): OpenCodeUserMessage {
  return { id, role: "user", content: [{ type: "text", text }] };
}

function assistantMsg(
  id: string,
  content: OpenCodeAssistantMessage["content"],
): OpenCodeAssistantMessage {
  return { id, role: "assistant", content };
}

function toolMsg(
  callId: string,
  name: string,
  value: string,
  isError = false,
): OpenCodeToolMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        id: callId,
        name,
        result: { type: isError ? "error" : "text", value },
      },
    ],
  };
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
  messages: OpenCodeMessage[],
  items: ViewItem[],
  state: SessionState,
): OpenCodeMessage[] {
  const lens = history(messages).messages;
  const numbered = numberView(
    items,
    (ordinal) => lens[ordinal]?.hidden ?? true,
  );
  return materialize(messages, planViewRender(lens, items, numbered, state));
}

function runRound(
  buildMessages: () => OpenCodeMessage[],
  seed: (state: SessionState, snapshot: Projection) => void,
  options: ReleaseOptions,
): OpenCodeMessage[] {
  const original = buildMessages();
  const snapshot = history(original);
  const state = makeState();
  seed(state, snapshot);
  const roundOptions: ReleaseOptions = {
    protection: buildProtectionMap(snapshot.messages, 0, 0),
    ...options,
  };
  const edits = computeEdits(state, snapshot.messages, roundOptions);
  const edited = applyEdits(original, edits);
  const editedSnapshot = history(edited);
  const items = fold(editedSnapshot, state).items;
  return materializeRound(edited, items, state);
}

function partText(msg: OpenCodeMessage, index = 0): unknown {
  const part = msg.content[index];
  return part && "text" in part ? part.text : undefined;
}

function toolResultValue(msg: OpenCodeMessage, index = 0): unknown {
  const part = msg.content[index];
  return part && part.type === "tool-result" ? part.result.value : undefined;
}

function toolCallInput(msg: OpenCodeMessage, index = 0): unknown {
  const part = msg.content[index];
  return part && part.type === "tool-call" ? part.input : undefined;
}

describe("V2 round render", () => {
  it("renders cross-message tool-calls, reasoning, and system messages", () => {
    const rendered = runRound(
      () => [
        userMsg("m0", "开场问题"),
        assistantMsg("m1", [
          { type: "reasoning", text: "内心推理" },
          { type: "tool-call", id: "c1", name: "bash", input: "ls" },
          { type: "tool-call", id: "c2", name: "read", input: "a.ts" },
        ]),
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "c1",
              name: "bash",
              result: { type: "text", value: LONG_OUTPUT },
            },
            {
              type: "tool-result",
              id: "c2",
              name: "read",
              result: { type: "text", value: LONG_OUTPUT },
            },
          ],
        },
        {
          id: "sys1",
          role: "system",
          content: [{ type: "text", text: "系统更新" }],
        },
        assistantMsg("m4", [{ type: "text", text: "回答完毕" }]),
      ],
      (state, snapshot) => {
        seedMark(state, snapshot, 2, 0, true, 100);
        seedMark(state, snapshot, 2, 1, false, 200);
      },
      { promptTokens: 100_000, releasedPercent: 0, pendingViewChange: false },
    );

    assert.equal(partText(rendered[0], 0), "[m1] 开场问题");
    assert.equal(partText(rendered[1], 0), "内心推理");
    assert.equal(
      toolResultValue(rendered[2], 0),
      `[m2] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
    assert.equal(
      toolResultValue(rendered[2], 1),
      PRUNED_TOOL_OUTPUT_REPLACEMENT,
    );
    assert.equal(partText(rendered[3], 0), "系统更新");
    assert.equal(partText(rendered[4], 0), "[m4] 回答完毕");
  });

  it("folds summary blocks into standard synthetic user messages", () => {
    const rendered = runRound(
      () => [
        userMsg("u0", "开场问题"),
        assistantMsg("a1", [{ type: "text", text: "回答一" }]),
        userMsg("u2", "第二个问题"),
        assistantMsg("a3", [
          { type: "tool-call", id: "c1", name: "bash", input: "ls" },
          {
            type: "tool-result",
            id: "c1",
            name: "bash",
            result: { type: "text", value: LONG_OUTPUT },
            providerExecuted: true,
          },
          { type: "text", text: "回答二" },
        ]),
        assistantMsg("a4", [{ type: "text", text: "回答三" }]),
      ],
      (state, lens) => {
        seedBlock(state, lens, 1, 1, 3, "第一段", "摘要正文");
        seedMark(state, lens, 3, 1, true, 100);
      },
      { promptTokens: 100_000, releasedPercent: 5, pendingViewChange: false },
    );

    assert.equal(rendered.length, 4);
    assert.equal(partText(rendered[0], 0), "[m1] 开场问题");
    assert.deepEqual(rendered[1], {
      id: "zoo-fold-b1",
      role: "user",
      content: [
        { type: "text", text: "[m2] [Block b1 · 2 条] 第一段\n摘要正文" },
      ],
      metadata: { zooSynthetic: true },
    });
    assert.equal(
      toolResultValue(rendered[2], 1),
      `[m3] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    );
    assert.equal(partText(rendered[2], 2), "回答二");
    assert.equal(partText(rendered[3], 0), "[m4] 回答三");
  });

  it("error-input mark released by gate preserves error result type", () => {
    const rendered = runRound(
      () => [
        userMsg("u0", "问题"),
        assistantMsg("a1", [
          { type: "tool-call", id: "c1", name: "bash", input: { cmd: "bad" } },
          { type: "text", text: "已失败" },
        ]),
        toolMsg("c1", "bash", "boom", true),
      ],
      (state, snapshot) => {
        seedMark(state, snapshot, 1, 0, false, 3000);
      },
      { promptTokens: 100_000, releasedPercent: 0, pendingViewChange: false },
    );

    assert.deepEqual(toolCallInput(rendered[1], 0), {
      pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    });
    assert.equal(toolResultValue(rendered[2], 0), "boom");
    assert.equal(
      (rendered[2] as OpenCodeToolMessage).content[0].result.type,
      "error",
    );
    assert.equal(partText(rendered[1], 1), "[m2] 已失败");
  });

  it("never injects into thinking or tool-input regions", () => {
    const msgs: OpenCodeMessage[] = [
      assistantMsg("a0", [
        { type: "reasoning", text: "think" },
        { type: "tool-call", id: "c1", name: "read", input: "a.ts" },
      ]),
      toolMsg("c1", "read", "content"),
    ];
    const snapshot = history(msgs);
    assert.equal(isInjectableRegion(snapshot.messages[0].regions[0]), false);
    assert.equal(isInjectableRegion(snapshot.messages[0].regions[1]), false);
    assert.equal(isInjectableRegion(snapshot.messages[1].regions[0]), true);

    const state = makeState();
    const out = materializeRound(msgs, fold(snapshot, state).items, state);
    assert.equal(partText(out[0], 0), "think");
    assert.equal(toolCallInput(out[0], 1), "a.ts");
    assert.equal(toolResultValue(out[1], 0), "[m1] content");
  });
});

describe("createOpenCodeAdapter immutability", () => {
  function fixture(): OpenCodeMessage[] {
    return [
      userMsg("u0", "开场"),
      assistantMsg("a1", [
        { type: "reasoning", text: "旧推理" },
        { type: "tool-call", id: "c1", name: "bash", input: "ls" },
      ]),
      toolMsg("c1", "bash", LONG_OUTPUT),
    ];
  }

  it("applyEdits returns a copy and leaves the input untouched", () => {
    const adapter = createOpenCodeAdapter();
    const entries = fixture();
    const before = structuredClone(entries);
    const edits: RegionEdit[] = [
      { messageOrdinal: 0, regionIndex: 0, text: "改写" },
      {
        messageOrdinal: 2,
        regionIndex: 0,
        text: PRUNED_TOOL_OUTPUT_REPLACEMENT,
      },
    ];

    const out = adapter.applyEdits(entries, edits);
    assert.deepEqual(entries, before);
    assert.notEqual(out, entries);
    assert.equal(partText(out[0], 0), "改写");
    assert.equal(toolResultValue(out[2], 0), PRUNED_TOOL_OUTPUT_REPLACEMENT);
  });

  it("materialize returns a rendered copy and leaves the input untouched", () => {
    const adapter = createOpenCodeAdapter();
    const entries = fixture();
    const before = structuredClone(entries);
    const snapshot = history(entries);
    const state = makeState();
    const items = fold(snapshot, state).items;
    const lens = snapshot.messages;
    const numbered = numberView(
      items,
      (ordinal) => lens[ordinal]?.hidden ?? true,
    );
    const plan = planViewRender(lens, items, numbered, state);

    const out = adapter.materialize(entries, plan);
    assert.deepEqual(entries, before);
    assert.notEqual(out, entries);
    assert.equal(partText(out[0], 0), "[m1] 开场");
    assert.equal(toolResultValue(out[2], 0), `[m2] ${LONG_OUTPUT}`);
  });

  it("appendUserMessage appends a standard user message with zooSynthetic metadata", () => {
    const adapter = createOpenCodeAdapter();
    const entries = fixture();
    const before = structuredClone(entries);

    const out = adapter.appendUserMessage(entries, "zoo-nudge", "sess", "提醒");
    assert.deepEqual(entries, before);
    assert.equal(out.length, 4);
    assert.deepEqual(out[3], {
      id: "zoo-nudge",
      role: "user",
      content: [{ type: "text", text: "提醒" }],
      metadata: { zooSynthetic: true },
    });
  });
});
