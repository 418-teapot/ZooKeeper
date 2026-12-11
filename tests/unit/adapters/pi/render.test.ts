import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { history } from "../../../../src/adapters/pi/history.js";
import { applyEdits, materialize } from "../../../../src/adapters/pi/render.js";
import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiBashExecutionMessage,
  PiCompactionSummaryMessage,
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
  imagePart,
  textPart,
  thinkingPart,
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
  return materialize(messages, planViewRender(lens, items, numbered, state));
}

describe("pi render", () => {
  it("injects line refs on text content and tool-output only", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([textPart("answer"), thinkingPart("trace")]),
      assistantMessage([toolCallPart("call-1", "bash", { cmd: "ls" })]),
      toolResultMessage("call-1", "bash", [textPart("output")]),
      userMessage([imagePart()]),
      userMessage("follow-up"),
    ];
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original",
      start: ordinal,
      end: ordinal + 1,
    }));

    const out = materializeRound(messages, items, state);

    assert.equal((out[0] as PiUserMessage).content, "[m1] question");
    assert.equal(
      ((out[1] as PiAssistantMessage).content[0] as { text: string }).text,
      "[m2] answer",
    );
    assert.equal(
      ((out[1] as PiAssistantMessage).content[1] as { thinking: string })
        .thinking,
      "trace",
    );
    assert.deepEqual(
      (
        (out[2] as PiAssistantMessage).content[0] as {
          arguments: Record<string, unknown>;
        }
      ).arguments,
      { cmd: "ls" },
    );
    assert.equal(
      ((out[3] as PiToolResultMessage).content[0] as { text: string }).text,
      "[m4] output",
    );
    assert.deepEqual((out[4] as PiUserMessage).content, [imagePart()]);
    assert.equal((out[5] as PiUserMessage).content, "[m6] follow-up");
  });

  it("numbers hidden transcript entries like the published round view", () => {
    const hiddenEntry = {
      separator: "system divider",
    } as unknown as PiAgentMessage;
    const messages: PiAgentMessage[] = [
      userMessage("before"),
      hiddenEntry,
      userMessage("after"),
    ];
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original",
      start: ordinal,
      end: ordinal + 1,
    }));

    const lens = history(messages).messages;
    assert.ok(lens[1].hidden, "fixture: the entry must project as hidden");
    const published = numberView(items, (ordinal) => lens[ordinal].hidden);
    const publishedRefs = published.map(
      ({ n, item }) =>
        `${n}:${item.type === "original" ? item.start : "summary"}`,
    );
    assert.deepEqual(
      publishedRefs,
      ["1:0", "2:2"],
      "fixture: the published view skips the hidden ordinal and stays dense",
    );

    const out = materializeRound(messages, items, state);

    const rendered = out
      .map((message) =>
        typeof (message as PiUserMessage).content === "string"
          ? (message as PiUserMessage).content
          : "",
      )
      .filter((text) => text.length > 0);
    assert.deepEqual(rendered, [
      `[m${published[0].n}] before`,
      `[m${published[1].n}] after`,
    ]);
  });

  it("applies edits and skips unresolvable anchors", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([textPart("answer")]),
    ];
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original",
      start: ordinal,
      end: ordinal + 1,
    }));
    const edits: RegionEdit[] = [
      { messageOrdinal: 1, regionIndex: 0, text: "edited answer" },
      { messageOrdinal: 9, regionIndex: 0, text: "vanished message" },
      { messageOrdinal: 1, regionIndex: 5, text: "bad region" },
      { messageOrdinal: 0, text: "missing region index" },
    ];

    const out = materializeRound(applyEdits(messages, edits), items, state);

    assert.equal((out[0] as PiUserMessage).content, "[m1] question");
    assert.equal(
      ((out[1] as PiAssistantMessage).content[0] as { text: string }).text,
      "[m2] edited answer",
    );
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

  it("renders a unit-boundary block without widening its interval", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([toolCallPart("call-1", "bash", { cmd: "ls" })]),
      toolResultMessage("call-1", "bash", [textPart("output")]),
      userMessage("follow-up"),
    ];
    const state = makeState();
    seedBlock(state, messages, 1, 1, 3, "tool round", "did a thing");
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
      "[m2] [Block b1 · 2 条] tool round\ndid a thing",
    );
    assert.equal((out[2] as PiUserMessage).content, "[m3] follow-up");
  });

  it("renders a cross-message unit under one line with both messages", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([
        textPart("preface"),
        toolCallPart("call-1", "bash", { cmd: "ls" }),
      ]),
      toolResultMessage("call-1", "bash", [textPart("output")]),
      userMessage("follow-up"),
    ];
    const state = makeState();
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 3 },
      { type: "original", start: 3, end: 4 },
    ];

    const out = materializeRound(messages, items, state);

    assert.equal(out.length, 4);
    assert.equal((out[0] as PiUserMessage).content, "[m1] question");
    const assistant = out[1] as PiAssistantMessage;
    assert.equal(
      (assistant.content[0] as { text: string }).text,
      "[m2] preface",
    );
    assert.deepEqual(
      (assistant.content[1] as { arguments: Record<string, unknown> })
        .arguments,
      { cmd: "ls" },
    );
    assert.equal(
      ((out[2] as PiToolResultMessage).content[0] as { text: string }).text,
      "output",
    );
    assert.equal((out[3] as PiUserMessage).content, "[m3] follow-up");
  });

  it("never mutates the input array or messages", () => {
    const messages: PiAgentMessage[] = [
      userMessage("question"),
      assistantMessage([textPart("answer")]),
      toolResultMessage("call-1", "bash", [textPart("output")]),
    ];
    const snapshot = structuredClone(messages);
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original",
      start: ordinal,
      end: ordinal + 1,
    }));

    const out = materializeRound(messages, items, state);

    assert.notEqual(out, messages);
    assert.deepEqual(messages, snapshot);
  });

  it("renders a post-compaction transcript with the host summary intact", () => {
    const summary: PiCompactionSummaryMessage = {
      role: "compactionSummary",
      summary: "earlier work summarized here",
      tokensBefore: 50000,
      timestamp: 1,
    };
    const bash: PiBashExecutionMessage = {
      role: "bashExecution",
      command: "ls",
      output: "a.ts",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 1,
    };
    const messages: PiAgentMessage[] = [
      summary,
      userMessage("question"),
      bash,
      assistantMessage([textPart("answer")]),
    ];
    const snapshot = structuredClone(messages);
    const state = makeState();
    const items: ViewItem[] = messages.map((_, ordinal) => ({
      type: "original",
      start: ordinal,
      end: ordinal + 1,
    }));

    const out = materializeRound(messages, items, state);

    assert.equal(out.length, messages.length);
    assert.deepEqual(out[0], snapshot[0]);
    assert.deepEqual(out[2], snapshot[2]);
    assert.equal((out[1] as PiUserMessage).content, "[m2] question");
    assert.deepEqual((out[3] as PiAssistantMessage).content[0], {
      type: "text",
      text: "[m4] answer",
    });
    assert.deepEqual(messages, snapshot);
  });
});
