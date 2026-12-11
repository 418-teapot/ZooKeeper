import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeContextReportLens,
  foldedLensTranscript,
} from "../../../../src/core/context/context-report-lens.js";
import type {
  HostMessage,
  ViewItem,
} from "../../../../src/core/context/lens.js";
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../../../../src/core/context/message-parts.js";
import {
  buildProtectionMap,
  type ProtectionMap,
} from "../../../../src/core/context/protection-map.js";
import { materializeEffectiveMarks } from "../../../../src/core/context/release.js";
import {
  markKey,
  type SessionState,
} from "../../../../src/core/context/state.js";
import {
  makeAssistantMsg,
  makeBlock,
  makeMark,
  makeMsg,
  makeState,
  makeToolMsg,
} from "../../../testkits/context.js";

function compactionMsg(text: string): HostMessage {
  return {
    role: "assistant",
    hidden: false,
    regions: [{ kind: "content", get: () => text }],
    compaction: true,
  };
}

describe("computeContextReportLens", () => {
  it("returns an all-zero report for an empty transcript", () => {
    assert.deepEqual(computeContextReportLens([]), {
      total: 0,
      exact: 0,
      heuristic: 0,
      cacheHitRate: null,
      categories: { user: 0, assistant: 0, tool: 0, system: 0 },
    });
  });

  it("uses the last completed assistant as exact and the tail as heuristic", () => {
    const messages: HostMessage[] = [
      makeMsg("user", ["Hello"]),
      makeAssistantMsg({ text: "OK", usage: { input: 200, output: 50 } }),
    ];
    assert.deepEqual(computeContextReportLens(messages), {
      total: 250,
      exact: 250,
      heuristic: 0,
      cacheHitRate: 0,
      categories: { user: 2, assistant: 50, tool: 0, system: 198 },
    });
  });

  it("excludes hidden messages from the categories", () => {
    const messages: HostMessage[] = [
      makeMsg("user", ["Hello"]),
      makeMsg("user", ["secret"], { hidden: true }),
      makeAssistantMsg({ text: "OK", usage: { input: 100, output: 20 } }),
    ];
    assert.deepEqual(computeContextReportLens(messages), {
      total: 120,
      exact: 120,
      heuristic: 0,
      cacheHitRate: 0,
      categories: { user: 2, assistant: 20, tool: 0, system: 98 },
    });
  });

  it("falls back to pure heuristics without a completed assistant", () => {
    const messages: HostMessage[] = [
      makeMsg("user", ["Hello"]),
      makeAssistantMsg({ text: "thinking" }),
    ];
    assert.deepEqual(computeContextReportLens(messages), {
      total: 4,
      exact: 0,
      heuristic: 4,
      cacheHitRate: null,
      categories: { user: 2, assistant: 2, tool: 0, system: 0 },
    });
  });

  it("returns a null cache rate when the denominator is zero", () => {
    const messages: HostMessage[] = [
      makeAssistantMsg({
        text: "x",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    ];
    assert.equal(computeContextReportLens(messages).cacheHitRate, null);
  });

  it("restricts categories to the last compaction boundary", () => {
    const messages: HostMessage[] = [
      makeMsg("user", ["Old question"]),
      makeAssistantMsg({
        text: "Old answer",
        usage: { input: 1000, output: 200 },
      }),
      compactionMsg("Previous conversation condensed"),
      makeMsg("user", ["New question"]),
      makeAssistantMsg({
        text: "New answer",
        usage: { input: 300, output: 60 },
      }),
    ];
    assert.deepEqual(computeContextReportLens(messages), {
      total: 360,
      exact: 360,
      heuristic: 0,
      cacheHitRate: 0,
      categories: { user: 3, assistant: 68, tool: 0, system: 289 },
    });
  });

  it("counts a pruned tool output as input plus placeholder", () => {
    const messages: HostMessage[] = [
      makeMsg("user", ["Run command"]),
      makeToolMsg("bash", "echo pruned", PRUNED_TOOL_OUTPUT_REPLACEMENT, {
        usage: { input: 500, output: 100 },
      }),
    ];
    assert.deepEqual(computeContextReportLens(messages), {
      total: 600,
      exact: 600,
      heuristic: 0,
      cacheHitRate: 0,
      categories: { user: 3, assistant: 100, tool: 23, system: 474 },
    });
  });

  it("tolerates a nullish transcript", () => {
    assert.equal(computeContextReportLens(undefined).total, 0);
    assert.equal(computeContextReportLens(null).total, 0);
  });
});

describe("computeContextReportLens over a marks-overlaid transcript", () => {
  const reportOver = (
    messages: HostMessage[],
    state: SessionState,
    protection: ProtectionMap | undefined,
  ): ReturnType<typeof computeContextReportLens> =>
    computeContextReportLens(
      materializeEffectiveMarks(messages, state, protection),
    );

  function rawToolTranscript(): HostMessage[] {
    return [
      makeMsg("user", ["Run command"]),
      makeToolMsg("bash", "echo pruned", "raw output text", {
        usage: { input: 500, output: 100 },
      }),
    ];
  }

  function emptyWindow(messages: HostMessage[]): ProtectionMap {
    return buildProtectionMap(messages, 0, 0);
  }

  it("counts an effective mark's raw tool output as input plus placeholder", () => {
    const state = makeState();
    state.marks.set(
      markKey(1, 1),
      makeMark({
        anchorOrdinal: 1,
        regionIndex: 1,
        content: "raw output text",
        effective: true,
      }),
    );

    const messages = rawToolTranscript();
    const report = reportOver(messages, state, emptyWindow(messages));

    assert.equal(report.categories.tool, 23);
    assert.equal(report.total, 600);
  });

  it("leaves a pending mark's raw output in place", () => {
    const state = makeState();
    state.marks.set(
      markKey(1, 1),
      makeMark({
        anchorOrdinal: 1,
        regionIndex: 1,
        content: "raw output text",
        effective: false,
      }),
    );

    const messages = rawToolTranscript();
    const report = reportOver(messages, state, emptyWindow(messages));

    assert.equal(report.categories.tool, 7);
  });

  it("counts the raw output when no mark addresses it", () => {
    const messages = rawToolTranscript();
    const report = reportOver(messages, makeState(), emptyWindow(messages));
    assert.equal(report.categories.tool, 7);
  });

  it("keeps a protected effective mark's raw output", () => {
    const messages = rawToolTranscript();
    const state = makeState();
    state.marks.set(
      markKey(1, 1),
      makeMark({
        anchorOrdinal: 1,
        regionIndex: 1,
        content: "raw output text",
        effective: true,
      }),
    );

    const report = reportOver(
      messages,
      state,
      buildProtectionMap(messages, 1, 0),
    );

    assert.equal(report.categories.tool, 7);
  });

  it("shows the placeholder once the mark's ordinal leaves the active tail", () => {
    const messages = rawToolTranscript();
    const state = makeState();
    state.marks.set(
      markKey(1, 1),
      makeMark({
        anchorOrdinal: 1,
        regionIndex: 1,
        content: "raw output text",
        effective: true,
      }),
    );

    const report = reportOver(messages, state, emptyWindow(messages));

    assert.equal(report.categories.tool, 23);
  });

  it("overlays nothing without a protection map", () => {
    const state = makeState();
    state.marks.set(
      markKey(1, 1),
      makeMark({
        anchorOrdinal: 1,
        regionIndex: 1,
        content: "raw output text",
        effective: true,
      }),
    );

    const report = reportOver(rawToolTranscript(), state, undefined);

    assert.equal(report.categories.tool, 7);
  });

  it("does not double count a text placeholder a mark also addresses", () => {
    const messages: HostMessage[] = [
      makeMsg("user", ["Run command"]),
      makeToolMsg("bash", "echo pruned", PRUNED_TOOL_OUTPUT_REPLACEMENT, {
        usage: { input: 500, output: 100 },
      }),
    ];
    const state = makeState();
    state.marks.set(
      markKey(1, 1),
      makeMark({
        anchorOrdinal: 1,
        regionIndex: 1,
        content: PRUNED_TOOL_OUTPUT_REPLACEMENT,
        effective: true,
      }),
    );

    const report = reportOver(messages, state, emptyWindow(messages));

    assert.equal(report.categories.tool, 23);
  });
});

describe("foldedLensTranscript", () => {
  it("returns undefined when no item is a summary", () => {
    const messages = [makeMsg("user", ["a"]), makeMsg("assistant", ["b"])];
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
    ];
    assert.equal(foldedLensTranscript(items, messages, makeState()), undefined);
  });

  it("copies originals verbatim and renders summaries via the block map", () => {
    const messages = [
      makeMsg("user", ["a"]),
      makeMsg("assistant", ["b"]),
      makeMsg("user", ["c"]),
    ];
    const state = makeState();
    state.blocks.set(7, makeBlock(messages, 0, 1));
    const items: ViewItem[] = [
      {
        type: "summary",
        block: { start: 0, end: 1, summary: "summary [0, 1)" },
      },
      { type: "original", start: 1, end: 3 },
    ];

    const folded = foldedLensTranscript(items, messages, state);

    assert.ok(folded);
    assert.equal(folded.length, 3);
    assert.equal(folded[0].role, "user");
    assert.equal(
      folded[0].regions[0].get(),
      "[Block b7 · 1 条]\nsummary [0, 1)",
    );
    assert.equal(folded[1], messages[1]);
    assert.equal(folded[2], messages[2]);
  });

  it("renders the bare label when no active block covers the interval", () => {
    const messages = [makeMsg("user", ["a"])];
    const items: ViewItem[] = [
      { type: "summary", block: { start: 0, end: 1, summary: "gone" } },
    ];

    const folded = foldedLensTranscript(items, messages, makeState());

    assert.ok(folded);
    assert.equal(folded[0].regions[0].get(), "[Block 1 条]\ngone");
  });
});
