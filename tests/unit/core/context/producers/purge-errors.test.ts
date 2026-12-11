import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canon } from "../../../../../src/core/context/canon.js";
import type { HostMessage } from "../../../../../src/core/context/lens.js";
import {
  estimateTokenCount,
  measureMessages,
  netReclaimTokens,
} from "../../../../../src/core/context/measure.js";
import { PRUNED_TOOL_ERROR_INPUT_REPLACEMENT } from "../../../../../src/core/context/message-parts.js";
import {
  type PurgeErrorsProducerOptions,
  runPurgeErrors,
} from "../../../../../src/core/context/producers/purge-errors.js";
import {
  buildProtectionMap,
  freezeProtectionMap,
} from "../../../../../src/core/context/protection-map.js";
import {
  markKey,
  type SessionState,
} from "../../../../../src/core/context/state.js";
import {
  lensMsg,
  makeAssistantMsg,
  makeMsg,
  makeState,
  makeToolMsg,
  makeToolResultMsg,
  projectMessages,
  setRegionText,
} from "../../../../testkits/context.js";

const LONG_INPUT = "very long command ".repeat(50);

const SHORT_INPUT = "ls";

const LONG_OUTPUT = "detailed error trace ".repeat(20);

const SHORT_OUTPUT = "err";

const MODEL_LIMIT = 1_000_000;

const INPUT_MARK_TOKENS = 207;

interface CallSpec {
  tool: string;
  input: string;
  output: string;
  status?: string;
}

function errCall(
  tool = "bash",
  input = LONG_INPUT,
  output = LONG_OUTPUT,
  status = "error",
): CallSpec {
  return { tool, input, output, status };
}

function piLensPair(): HostMessage[] {
  return [
    makeMsg("user", ["do it"]),
    makeAssistantMsg({
      toolCalls: [
        {
          name: "bash",
          input: LONG_INPUT,
          output: "",
          status: "error",
          outputRef: { ordinal: 2, regionIndex: 0 },
        },
      ],
    }),
    makeToolResultMsg(LONG_OUTPUT),
  ];
}

function seedOutputMark(
  state: SessionState,
  ordinal: number,
  regionIndex: number,
): void {
  state.marks.set(markKey(ordinal, regionIndex), {
    anchorOrdinal: ordinal,
    regionIndex,
    content: "deduped",
    contentTokens: 9,
    effective: false,
    markedAt: 1,
  });
}

function purgeOptions(
  messages: HostMessage[],
  overrides: Partial<PurgeErrorsProducerOptions> = {},
): PurgeErrorsProducerOptions {
  return {
    minMessages: 0,
    contextLimit: MODEL_LIMIT,
    thresholdContext: 0,
    protection: buildProtectionMap(messages, 0, 0),
    ...overrides,
  };
}

function runOpen(
  messages: HostMessage[],
  overrides: Partial<PurgeErrorsProducerOptions> = {},
): { keys: string[]; tokens: number } {
  const state = makeState();
  const result = runPurgeErrors(
    state,
    projectMessages(messages),
    purgeOptions(messages, overrides),
  );
  return { keys: [...state.marks.keys()].sort(), tokens: result.tokens };
}

describe("purge semantics", () => {
  it("marks an error-status call's input region and returns pending marks", () => {
    const lens = [lensMsg([errCall()])];
    const state = makeState();
    const result = runPurgeErrors(
      state,
      projectMessages(lens),
      purgeOptions(lens),
    );
    assert.equal(result.created, 1);
    assert.equal(result.tokens, INPUT_MARK_TOKENS);
    const mark = state.marks.get(markKey(0, 0));
    assert.ok(mark);
    assert.equal(mark.effective, false, "mark must be pending");
    assert.equal(mark.anchorOrdinal, 0);
    assert.equal(mark.regionIndex, 0);
    assert.equal(mark.content, LONG_INPUT);
    assert.equal(mark.contentTokens, INPUT_MARK_TOKENS);
    assert.equal(state.marks.has(markKey(0, 1)), false, "never output-region");
  });

  it("marks multiple error calls across different messages", () => {
    const lens = [lensMsg([errCall()]), lensMsg([errCall("read")])];
    const { keys, tokens } = runOpen(lens);
    assert.deepEqual(keys, [markKey(0, 0), markKey(1, 0)]);
    assert.equal(tokens, 2 * INPUT_MARK_TOKENS);
  });

  it("marks multiple error calls within a single message", () => {
    const lens = [lensMsg([errCall(), errCall("read")])];
    const { keys, tokens } = runOpen(lens);
    assert.deepEqual(keys, [markKey(0, 0), markKey(0, 2)]);
    assert.equal(tokens, 2 * INPUT_MARK_TOKENS);
  });

  it("skips calls already marked (re-runs are idempotent)", () => {
    const lens = [lensMsg([errCall()])];
    const state = makeState();
    assert.equal(
      runPurgeErrors(state, projectMessages(lens), purgeOptions(lens)).created,
      1,
    );
    const second = runPurgeErrors(
      state,
      projectMessages(lens),
      purgeOptions(lens),
    );
    assert.equal(second.created, 0);
    assert.equal(second.tokens, 0);
    assert.equal(state.marks.size, 1);
  });

  it("honours the message-count protection window", () => {
    const lens = [
      lensMsg([errCall("bash", "call-a".repeat(20), "out-a")]),
      lensMsg([errCall("bash", "call-b".repeat(20), "out-b")]),
      lensMsg([errCall("bash", "call-c".repeat(20), "out-c")]),
      lensMsg([errCall("bash", "call-d".repeat(20), "out-d")]),
    ];
    const { keys, tokens } = runOpen(lens, {
      protection: buildProtectionMap(lens, 2, 0),
    });
    assert.deepEqual(keys, [markKey(0, 0), markKey(1, 0)]);
    assert.equal(tokens, 24);
  });

  it("protects all messages when the window covers the whole transcript", () => {
    const lens = [lensMsg([errCall()]), lensMsg([errCall()])];
    const protection = buildProtectionMap(lens, lens.length, 0);
    assert.deepEqual(runOpen(lens, { protection }), { keys: [], tokens: 0 });
  });

  it("an empty protection window disables the protection", () => {
    const lens = [lensMsg([errCall()]), lensMsg([errCall()])];
    const { keys, tokens } = runOpen(lens, {
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.deepEqual(keys, [markKey(0, 0), markKey(1, 0)]);
    assert.equal(tokens, 2 * INPUT_MARK_TOKENS);
  });

  it("protects a tool region anchored at a user instruction ordinal", () => {
    const lens = [
      lensMsg([errCall()]),
      lensMsg([errCall()]),
      lensMsg([errCall()]),
    ];
    const protection = freezeProtectionMap({
      activeStart: lens.length,
      messageCount: lens.length,
      instructions: [1],
    });
    const { keys } = runOpen(lens, { protection });
    assert.deepEqual(keys, [markKey(0, 0), markKey(2, 0)]);
  });

  it("skips tools in the protectedTools list", () => {
    const lens = [lensMsg([errCall("question")])];
    assert.deepEqual(runOpen(lens, { protectedTools: ["question"] }), {
      keys: [],
      tokens: 0,
    });
  });

  it("marks tools not in the protectedTools list", () => {
    const lens = [lensMsg([errCall("read")])];
    const result = runOpen(lens, { protectedTools: ["bash"] });
    assert.deepEqual(result.keys, [markKey(0, 0)]);
    assert.equal(result.tokens, INPUT_MARK_TOKENS);
  });

  it("skips zero-benefit calls when the input is shorter than the placeholder", () => {
    const short = [lensMsg([errCall("bash", SHORT_INPUT, LONG_OUTPUT)])];
    assert.deepEqual(runOpen(short), { keys: [], tokens: 0 });
    const empty = [lensMsg([errCall("bash", "", LONG_OUTPUT)])];
    assert.deepEqual(runOpen(empty), { keys: [], tokens: 0 });
  });

  it("marks when the input exceeds the placeholder", () => {
    const lens = [lensMsg([errCall()])];
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(0, 0)]);
    assert.equal(result.tokens, INPUT_MARK_TOKENS);
  });

  it("ignores completed-status calls", () => {
    const lens = [
      lensMsg([errCall("bash", LONG_INPUT, LONG_OUTPUT, "completed")]),
    ];
    assert.deepEqual(runOpen(lens), { keys: [], tokens: 0 });
  });

  it("ignores running-status calls", () => {
    const lens = [
      lensMsg([errCall("bash", LONG_INPUT, LONG_OUTPUT, "running")]),
    ];
    assert.deepEqual(runOpen(lens), { keys: [], tokens: 0 });
  });

  it("ignores pending-status calls", () => {
    const lens = [
      lensMsg([errCall("bash", LONG_INPUT, LONG_OUTPUT, "pending")]),
    ];
    assert.deepEqual(runOpen(lens), { keys: [], tokens: 0 });
  });

  it("ignores calls without a status field", () => {
    const lens = [
      lensMsg([{ tool: "bash", input: LONG_INPUT, output: LONG_OUTPUT }]),
    ];
    assert.deepEqual(runOpen(lens), { keys: [], tokens: 0 });
  });

  it("ignores text-only messages and non-tool content", () => {
    const lens = [makeMsg("assistant", ["hello"]), lensMsg([errCall()])];
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(1, 0)]);
    assert.equal(result.tokens, INPUT_MARK_TOKENS);
  });
});

describe("lens-specific gating semantics", () => {
  it("fail-closed: an absent protection map skips with zero side effects", () => {
    const state = makeState();
    const lens = [lensMsg([errCall()])];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
    });
    assert.deepEqual(result, { created: 0, tokens: 0 });
    assert.equal(state.marks.size, 0);
  });

  it("message-count gate: skips at the configured floor, runs above", () => {
    const atTwenty = Array.from({ length: 20 }, () =>
      makeToolMsg("bash", LONG_INPUT, LONG_OUTPUT, { status: "error" }),
    );
    const state20 = makeState();
    const r20 = runPurgeErrors(state20, projectMessages(atTwenty), {
      minMessages: 20,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(atTwenty, 0, 0),
    });
    assert.equal(r20.created, 0);
    assert.equal(state20.marks.size, 0);

    const above = [
      ...atTwenty,
      makeToolMsg("bash", LONG_INPUT, LONG_OUTPUT, { status: "error" }),
    ];
    const state21 = makeState();
    const r21 = runPurgeErrors(state21, projectMessages(above), {
      minMessages: 20,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(above, 0, 0),
    });
    assert.equal(r21.created, 21);
  });

  it("context gate: below threshold skips, at threshold opens, above runs", () => {
    const lens = [lensMsg([errCall()])];
    const total = measureMessages(lens).total;

    const below = makeState();
    const rBelow = runPurgeErrors(below, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0.5,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rBelow.created, 0);

    const at = makeState();
    const rAt = runPurgeErrors(at, projectMessages(lens), {
      minMessages: 0,
      contextLimit: total,
      thresholdContext: 1,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rAt.created, 1);

    const above = makeState();
    const rAbove = runPurgeErrors(above, projectMessages(lens), {
      minMessages: 0,
      contextLimit: 1,
      thresholdContext: 0.5,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rAbove.created, 1);
  });

  it("context gate: configured thresholdContext opens at equality", () => {
    const lens = [lensMsg([errCall()])];
    const total = measureMessages(lens).total;

    const at = makeState();
    const rAt = runPurgeErrors(at, projectMessages(lens), {
      minMessages: 0,
      contextLimit: 2 * total,
      thresholdContext: 0.5,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rAt.created, 1);

    const below = makeState();
    const rBelow = runPurgeErrors(below, projectMessages(lens), {
      minMessages: 0,
      contextLimit: 3 * total,
      thresholdContext: 0.5,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rBelow.created, 0);
  });

  it("context gate: undefined context limit skips (fail-closed)", () => {
    const state = makeState();
    const lens = [lensMsg([errCall()])];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      thresholdContext: 0.5,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 0);
    assert.equal(state.marks.size, 0);
  });

  it("has no default protectedTools list", () => {
    const state = makeState();
    const lens = [lensMsg([errCall("question")])];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
  });
});

describe("lens-specific skip and mark semantics", () => {
  it("skips ordinals reported as folded or pruned via prunedOrdinals", () => {
    const state = makeState();
    const lens = [lensMsg([errCall()]), lensMsg([errCall()])];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
      prunedOrdinals: (ordinal) => ordinal === 0,
    });
    assert.equal(result.created, 1);
    assert.equal(state.marks.size, 1);
    assert.ok(state.marks.has(markKey(1, 0)));
  });

  it("hidden messages' error calls still participate", () => {
    const state = makeState();
    const lens = [
      makeToolMsg("bash", LONG_INPUT, LONG_OUTPUT, {
        status: "error",
        hidden: true,
      }),
      makeToolMsg("bash", LONG_INPUT, LONG_OUTPUT, { status: "error" }),
    ];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 2);
    assert.ok(state.marks.has(markKey(0, 0)));
    assert.ok(state.marks.has(markKey(1, 0)));
  });

  it("an existing mark on either region of the call suppresses the whole call", () => {
    const stateA = makeState();
    stateA.marks.set(markKey(0, 0), {
      anchorOrdinal: 0,
      regionIndex: 0,
      content: "preexisting",
      contentTokens: 5,
      effective: false,
      markedAt: 1,
    });
    const lens = [lensMsg([errCall()])];
    const rA = runPurgeErrors(stateA, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rA.created, 0);
    assert.equal(stateA.marks.size, 1);
    assert.equal(stateA.marks.get(markKey(0, 0))?.content, "preexisting");

    const stateB = makeState();
    stateB.marks.set(markKey(0, 1), {
      anchorOrdinal: 0,
      regionIndex: 1,
      content: "deduped",
      contentTokens: 9,
      effective: false,
      markedAt: 1,
    });
    const rB = runPurgeErrors(stateB, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rB.created, 0);
    assert.equal(stateB.marks.size, 1);
  });

  it("never writes output-region marks", () => {
    const state = makeState();
    const lens = [lensMsg([errCall("bash", LONG_INPUT, SHORT_OUTPUT)])];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
    assert.ok(state.marks.has(markKey(0, 0)));
    assert.equal(state.marks.has(markKey(0, 1)), false);
  });

  it("marks anchor to the tool-input region with the input reclaim", () => {
    const state = makeState();
    const lens = [lensMsg([errCall()])];
    runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });

    const inputMark = state.marks.get(markKey(0, 0));
    assert.ok(inputMark);
    assert.equal(inputMark.anchorOrdinal, 0);
    assert.equal(inputMark.regionIndex, 0);
    assert.equal(lens[0].regions[inputMark.regionIndex].kind, "tool-input");
    assert.equal(
      inputMark.contentTokens,
      netReclaimTokens(LONG_INPUT, PRUNED_TOOL_ERROR_INPUT_REPLACEMENT),
    );
  });

  it("writes pending marks with a truncated content snapshot", () => {
    const big = "x".repeat(20_000);
    const state = makeState();
    const lens = [makeToolMsg("bash", big, LONG_OUTPUT, { status: "error" })];
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
    const inputMark = state.marks.get(markKey(0, 0));
    assert.ok(inputMark);
    assert.equal(inputMark.content.length, 16_000);
    assert.equal(inputMark.content, "x".repeat(16_000));
    assert.equal(
      inputMark.contentTokens,
      estimateTokenCount(big) -
        estimateTokenCount(PRUNED_TOOL_ERROR_INPUT_REPLACEMENT),
    );
  });

  it("pins the error-input placeholder literal", () => {
    assert.equal(
      PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
      "[Input removed due to failed tool call - information no longer relevant]",
    );
  });
});

describe("cross-message output lookup via the invocation table", () => {
  it("marks the input region when the output lives in another message", () => {
    const lens = piLensPair();
    const { keys, tokens } = runOpen(lens);
    assert.deepEqual(keys, [markKey(1, 0)]);
    assert.equal(tokens, INPUT_MARK_TOKENS);
    const invocation = projectMessages(lens).invocations[0];
    assert.deepEqual(invocation.output, { ordinal: 2, regionIndex: 0 });
  });

  it("an existing mark on the referenced output region suppresses the call", () => {
    const state = makeState();
    seedOutputMark(state, 2, 0);
    const lens = piLensPair();
    const result = runPurgeErrors(
      state,
      projectMessages(lens),
      purgeOptions(lens),
    );
    assert.equal(result.created, 0);
    assert.equal(result.tokens, 0);
    assert.equal(state.marks.size, 1);
  });

  it("re-runs on pi-shaped input are idempotent", () => {
    const lens = piLensPair();
    const state = makeState();
    assert.equal(
      runPurgeErrors(state, projectMessages(lens), purgeOptions(lens)).created,
      1,
    );
    const second = runPurgeErrors(
      state,
      projectMessages(lens),
      purgeOptions(lens),
    );
    assert.equal(second.created, 0);
    assert.equal(second.tokens, 0);
    assert.equal(state.marks.size, 1);
  });

  it("an output reference without a region index defaults to 0", () => {
    const state = makeState();
    seedOutputMark(state, 2, 0);
    const lens = [
      makeMsg("user", ["do it"]),
      makeAssistantMsg({
        toolCalls: [
          {
            name: "bash",
            input: LONG_INPUT,
            output: "",
            status: "error",
            outputRef: { ordinal: 2 },
          },
        ],
      }),
      makeToolResultMsg(LONG_OUTPUT),
    ];
    const result = runPurgeErrors(
      state,
      projectMessages(lens),
      purgeOptions(lens),
    );
    assert.equal(result.created, 0);
  });

  it("a dangling output reference (non tool-output region) has no output key", () => {
    const lens = [
      makeMsg("user", ["do it"]),
      makeAssistantMsg({
        toolCalls: [
          {
            name: "bash",
            input: LONG_INPUT,
            output: "",
            status: "error",
            outputRef: { ordinal: 0, regionIndex: 0 },
          },
        ],
      }),
      makeMsg("user", ["nope"]),
    ];
    const { keys } = runOpen(lens);
    assert.deepEqual(keys, [markKey(1, 0)]);
  });
});

describe("canon invariance under purge-errors", () => {
  it("replacing the error input with the placeholder leaves canon unchanged", () => {
    const msg = makeAssistantMsg({
      text: "checking the failure",
      thinking: "reasoning trace",
      toolCalls: [
        {
          name: "bash",
          input: LONG_INPUT,
          output: LONG_OUTPUT,
          status: "error",
        },
      ],
    });
    const snapshot = projectMessages([msg]);
    const before = canon(snapshot, 0);
    setRegionText(msg, 2, PRUNED_TOOL_ERROR_INPUT_REPLACEMENT);
    assert.equal(canon(snapshot, 0), before);
  });

  it("end-to-end: applying the producer's marks keeps canon stable", () => {
    const lens = [makeMsg("user", ["do it"]), lensMsg([errCall()])];
    const snapshot = projectMessages(lens);
    const state = makeState();
    const before = canon(snapshot, 1);
    const result = runPurgeErrors(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);

    for (const mark of state.marks.values()) {
      setRegionText(
        lens[mark.anchorOrdinal],
        mark.regionIndex ?? -1,
        PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
      );
    }
    assert.equal(canon(snapshot, 1), before);
  });
});
