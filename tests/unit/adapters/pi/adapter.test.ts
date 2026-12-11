import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPiAdapter } from "../../../../src/adapters/pi/adapter.js";
import { history } from "../../../../src/adapters/pi/history.js";
import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiToolResultMessage,
  PiUserMessage,
} from "../../../../src/adapters/pi/types.js";
import type {
  RegionEdit,
  ViewItem,
} from "../../../../src/core/context/lens.js";
import { planViewRender } from "../../../../src/core/context/render-plan.js";
import { computeSpanHash } from "../../../../src/core/context/spanhash.js";
import type { SessionState } from "../../../../src/core/context/state.js";
import { numberView } from "../../../../src/core/context/view-refs.js";
import { makeState } from "../../../testkits/context.js";
import {
  assistantMessage,
  textPart,
  toolCallPart,
  toolResultMessage,
  userMessage,
} from "../../../testkits/pi-messages.js";

function seedBlock(
  state: SessionState,
  messages: PiAgentMessage[],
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
    spanHash: computeSpanHash(history(messages), start, end),
    status: "active",
    compressedTokens: 100,
    summaryTokens: 10,
    createdAt: 1000,
  });
}

describe("pi adapter applyEdits", () => {
  it("returns a new array and leaves the input untouched", () => {
    const adapter = createPiAdapter();
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([textPart("answer")]),
    ];
    const snapshot = structuredClone(messages);
    const edits: RegionEdit[] = [
      { messageOrdinal: 1, regionIndex: 0, text: "edited answer" },
    ];

    const out = adapter.applyEdits(messages, edits);

    assert.notEqual(out, messages);
    assert.deepEqual(messages, snapshot);
    assert.equal(
      ((out[1] as PiAssistantMessage).content[0] as { text: string }).text,
      "edited answer",
    );
  });

  it("skips edits that cannot be resolved", () => {
    const adapter = createPiAdapter();
    const messages: PiAgentMessage[] = [userMessage("question")];
    const edits: RegionEdit[] = [
      { messageOrdinal: 9, regionIndex: 0, text: "missing message" },
      { messageOrdinal: 0, text: "missing region index" },
      { messageOrdinal: 0, regionIndex: 5, text: "bad region" },
    ];

    const out = adapter.applyEdits(messages, edits);

    assert.notEqual(out, messages);
    assert.equal((out[0] as PiUserMessage).content, "question");
  });
});

describe("pi adapter materialize", () => {
  const adapter = createPiAdapter();

  function materializeRound(
    messages: PiAgentMessage[],
    items: ViewItem[],
    state: SessionState,
  ): PiAgentMessage[] {
    const lens = history(messages).messages;
    const numbered = numberView(
      items,
      (ordinal) => lens[ordinal]?.hidden ?? true,
    );
    return adapter.materialize(
      messages,
      planViewRender(lens, items, numbered, state),
    );
  }

  it("returns a new array and leaves the input untouched", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([textPart("answer")]),
    ];
    const snapshot = structuredClone(messages);
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original" as const,
      start: ordinal,
      end: ordinal + 1,
    }));

    const out = materializeRound(messages, items, state);

    assert.notEqual(out, messages);
    assert.deepEqual(messages, snapshot);
    assert.equal((out[0] as PiUserMessage).content, "[m1] question");
  });

  it("materializes a folded block as a synthetic user message", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([textPart("answer one")]),
      userMessage("next question"),
      assistantMessage([textPart("answer two")]),
    ];
    const state = makeState();
    seedBlock(state, messages, 1, 1, 3, "first block", "summary body");
    const block = state.blocks.get(1);
    assert.ok(block);
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "summary", block },
      { type: "original", start: 3, end: 4 },
    ];

    const out = materializeRound(messages, items, state);

    assert.equal(out.length, 3);
    assert.equal((out[0] as PiUserMessage).content, "[m1] question");
    assert.equal(
      (out[1] as PiUserMessage).content,
      "[m2] [Block b1 · 2 条] first block\nsummary body",
    );
    assert.equal(
      ((out[2] as PiAssistantMessage).content[0] as { text: string }).text,
      "[m3] answer two",
    );
  });

  it("composes applyEdits and materialize without mutating input", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([toolCallPart("call-1", "bash", { cmd: "ls" })]),
      toolResultMessage("call-1", "bash", [textPart("output line")]),
    ];
    const snapshot = structuredClone(messages);
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original" as const,
      start: ordinal,
      end: ordinal + 1,
    }));
    const edits: RegionEdit[] = [
      { messageOrdinal: 2, regionIndex: 0, text: "pruned output" },
    ];

    const out = materializeRound(
      adapter.applyEdits(messages, edits),
      items,
      state,
    );

    assert.notEqual(out, messages);
    assert.deepEqual(messages, snapshot);
    assert.equal(
      ((out[2] as PiToolResultMessage).content[0] as { text: string }).text,
      "[m3] pruned output",
    );
  });
});

describe("pi adapter appendUserMessage", () => {
  it("appends a synthetic user message to a new array", () => {
    const adapter = createPiAdapter();
    const messages: PiAgentMessage[] = [userMessage("hello")];
    const snapshot = structuredClone(messages);

    const out = adapter.appendUserMessage(
      messages,
      "zoo-nudge",
      "sess",
      "nudge text",
    );

    assert.notEqual(out, messages);
    assert.deepEqual(messages, snapshot);
    assert.equal(out.length, 2);
    assert.equal((out[1] as PiUserMessage).content, "nudge text");
    assert.equal((out[1] as PiUserMessage).role, "user");
  });
});
