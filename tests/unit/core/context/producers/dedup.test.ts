import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HostMessage } from "../../../../../src/core/context/lens.js";
import { measureMessages } from "../../../../../src/core/context/measure.js";
import {
  type DedupProducerOptions,
  runDedup,
} from "../../../../../src/core/context/producers/dedup.js";
import {
  buildProtectionMap,
  freezeProtectionMap,
} from "../../../../../src/core/context/protection-map.js";
import { markKey } from "../../../../../src/core/context/state.js";
import {
  lensMsg,
  makeAssistantMsg,
  makeState,
  makeToolMsg,
  makeToolResultMsg,
  projectMessages,
} from "../../../../testkits/context.js";

const LONG_OUTPUT = "x".repeat(500);

const SHORT_OUTPUT = "short";

const MODEL_LIMIT = 1_000_000;

const MARK_TOKENS = 105;

interface CallSpec {
  tool: string;
  input: Record<string, unknown> | string | null;
  output: string;
  status?: string;
}

function bash(
  input: Record<string, unknown> | string | null,
  output = LONG_OUTPUT,
  status?: string,
): CallSpec {
  return { tool: "bash", input, output, status };
}

function dedupOptions(
  messages: HostMessage[],
  overrides: Partial<DedupProducerOptions> = {},
): DedupProducerOptions {
  return {
    minMessages: 0,
    contextLimit: MODEL_LIMIT,
    thresholdContext: 0,
    protection: buildProtectionMap(messages, 0, 0),
    protectedTools: [],
    ...overrides,
  };
}

function runOpen(
  messages: HostMessage[],
  overrides: Partial<DedupProducerOptions> = {},
): { keys: string[]; tokens: number } {
  const state = makeState();
  const result = runDedup(
    state,
    projectMessages(messages),
    dedupOptions(messages, overrides),
  );
  return { keys: [...state.marks.keys()].sort(), tokens: result.tokens };
}

describe("dedup semantics", () => {
  it("marks older duplicates and keeps the newest (2 and 3 occurrences)", () => {
    const two = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    assert.deepEqual(runOpen(two), {
      keys: [markKey(0, 1)],
      tokens: MARK_TOKENS,
    });

    const three = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runOpen(three);
    assert.deepEqual(result.keys, [markKey(0, 1), markKey(1, 1)]);
    assert.equal(result.tokens, 2 * MARK_TOKENS);
  });

  it("treats different tool names as different signatures", () => {
    const lens = [
      lensMsg([{ tool: "bash", input: { path: "/tmp" }, output: LONG_OUTPUT }]),
      lensMsg([{ tool: "read", input: { path: "/tmp" }, output: LONG_OUTPUT }]),
    ];
    assert.deepEqual(runOpen(lens), { keys: [], tokens: 0 });
  });

  it("treats different input key order as equivalent", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls", path: "/tmp" })]),
      lensMsg([bash({ path: "/tmp", cmd: "ls" })]),
    ];
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("strips null fields from input", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls", extra: null })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("strips volatile fields (timestamp/ts/date) at any depth", () => {
    const top = [
      lensMsg([bash({ cmd: "grep", timestamp: "2024-01-01T00:00:00Z" })]),
      lensMsg([bash({ cmd: "grep" })]),
    ];
    const nested = [
      lensMsg([bash({ args: { path: "/etc", ts: 1234567890 } })]),
      lensMsg([bash({ args: { path: "/etc" } })]),
    ];
    const array = [
      lensMsg([bash({ items: [{ path: "/tmp", ts: 123 }] })]),
      lensMsg([bash({ items: [{ path: "/tmp" }] })]),
    ];
    for (const messages of [top, nested, array]) {
      const result = runOpen(messages);
      assert.deepEqual(result.keys, [markKey(0, 1)]);
      assert.equal(result.tokens, MARK_TOKENS);
    }
  });

  it("keeps arrays order-sensitive", () => {
    const lens = [
      lensMsg([bash({ args: ["-la", "/tmp"] })]),
      lensMsg([bash({ args: ["/tmp", "-la"] })]),
    ];
    assert.deepEqual(runOpen(lens), { keys: [], tokens: 0 });
  });

  it("normalises null inputs to the same signature", () => {
    const lens = [lensMsg([bash(null)]), lensMsg([bash(null)])];
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("skips protected tools by name", () => {
    const lens = [
      lensMsg([{ tool: "read", input: { path: "/tmp" }, output: LONG_OUTPUT }]),
      lensMsg([{ tool: "read", input: { path: "/tmp" }, output: LONG_OUTPUT }]),
    ];
    assert.deepEqual(runOpen(lens, { protectedTools: ["read"] }), {
      keys: [],
      tokens: 0,
    });
  });

  it("skips non-completed statuses (error/running/pending)", () => {
    for (const status of ["error", "running", "pending"]) {
      const lens = [
        lensMsg([bash({ cmd: "ls" }, LONG_OUTPUT, status)]),
        lensMsg([bash({ cmd: "ls" })]),
      ];
      const result = runOpen(lens);
      assert.deepEqual(result.keys, [], `status ${status}`);
      assert.equal(result.tokens, 0, `status ${status}`);
    }
  });

  it("processes completed and absent statuses normally", () => {
    for (const status of ["completed", undefined]) {
      const lens = [
        lensMsg([bash({ cmd: "ls" }, LONG_OUTPUT, status)]),
        lensMsg([bash({ cmd: "ls" })]),
      ];
      const result = runOpen(lens);
      assert.deepEqual(result.keys, [markKey(0, 1)], `status ${status}`);
      assert.equal(result.tokens, MARK_TOKENS, `status ${status}`);
    }
  });

  it("marks older duplicates within a single message", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" }), bash({ cmd: "ls" }), bash({ cmd: "pwd" })]),
    ];
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("honours the message-count protection window", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runOpen(lens, {
      protection: buildProtectionMap(lens, 2, 0),
    });
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("protects all messages when the window covers the whole transcript", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const protection = buildProtectionMap(lens, lens.length, 0);
    assert.deepEqual(runOpen(lens, { protection }), { keys: [], tokens: 0 });
  });

  it("an empty protection window disables the protection", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runOpen(lens, {
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("protects a tool region anchored at a user instruction ordinal", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const protection = freezeProtectionMap({
      activeStart: lens.length,
      messageCount: lens.length,
      instructions: [1],
    });
    const result = runOpen(lens, { protection });
    assert.deepEqual(result.keys, [markKey(0, 1)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("skips zero-benefit marks when outputs are shorter than the placeholder", () => {
    const bothShort = [
      lensMsg([bash({ cmd: "ls" }, SHORT_OUTPUT)]),
      lensMsg([bash({ cmd: "ls" }, SHORT_OUTPUT)]),
    ];
    assert.deepEqual(runOpen(bothShort), { keys: [], tokens: 0 });

    const mixed = [
      lensMsg([bash({ cmd: "ls" }, SHORT_OUTPUT)]),
      lensMsg([bash({ cmd: "ls" }, LONG_OUTPUT)]),
    ];
    assert.deepEqual(runOpen(mixed), { keys: [], tokens: 0 });
  });

  it("re-runs are idempotent", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const state = makeState();
    assert.equal(
      runDedup(state, projectMessages(lens), dedupOptions(lens)).created,
      1,
    );
    const second = runDedup(state, projectMessages(lens), dedupOptions(lens));
    assert.equal(second.created, 0);
    assert.equal(second.tokens, 0);
    assert.equal(state.marks.size, 1);
  });
});

describe("lens-specific gating semantics", () => {
  it("fail-closed: an absent protection map skips with zero side effects", () => {
    const state = makeState();
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
    });
    assert.deepEqual(result, { created: 0, tokens: 0 });
    assert.equal(state.marks.size, 0);
  });

  it("message-count gate: skips at the configured floor, runs above", () => {
    const atTwenty = Array.from({ length: 20 }, () =>
      makeToolMsg("bash", '{"cmd":"ls"}', LONG_OUTPUT),
    );
    const state20 = makeState();
    const r20 = runDedup(state20, projectMessages(atTwenty), {
      minMessages: 20,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(atTwenty, 0, 0),
    });
    assert.equal(r20.created, 0);
    assert.equal(state20.marks.size, 0);

    const above = [
      ...atTwenty,
      makeToolMsg("bash", '{"cmd":"ls"}', LONG_OUTPUT),
    ];
    const state21 = makeState();
    const r21 = runDedup(state21, projectMessages(above), {
      minMessages: 20,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(above, 0, 0),
    });
    assert.equal(r21.created, 20);
  });

  it("context gate: below threshold skips, at threshold opens, above runs", () => {
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const total = measureMessages(lens).total;

    const below = makeState();
    const rBelow = runDedup(below, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0.4,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rBelow.created, 0);

    const at = makeState();
    const rAt = runDedup(at, projectMessages(lens), {
      minMessages: 0,
      contextLimit: total,
      thresholdContext: 1,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rAt.created, 1);

    const above = makeState();
    const rAbove = runDedup(above, projectMessages(lens), {
      minMessages: 0,
      contextLimit: 1,
      thresholdContext: 0.4,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(rAbove.created, 1);
  });

  it("context gate: undefined model limit skips (fail-closed)", () => {
    const state = makeState();
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      thresholdContext: 0.4,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 0);
    assert.equal(state.marks.size, 0);
  });
});

describe("lens-specific skip and dedup semantics", () => {
  it("undefined protectedTools protects nothing (neutral)", () => {
    const state = makeState();
    const lens = [
      makeToolMsg("batch", '{"x":1}', LONG_OUTPUT),
      makeToolMsg("batch", '{"x":1}', LONG_OUTPUT),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
  });

  it("protectedTools matching is case-sensitive ('Batch' is not protected)", () => {
    const state = makeState();
    const lens = [
      makeToolMsg("Batch", '{"x":1}', LONG_OUTPUT),
      makeToolMsg("Batch", '{"x":1}', LONG_OUTPUT),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
  });

  it("'systemioprompt' is not protected by default", () => {
    const state = makeState();
    const lens = [
      makeToolMsg("systemioprompt", '{"x":1}', LONG_OUTPUT),
      makeToolMsg("systemioprompt", '{"x":1}', LONG_OUTPUT),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
  });

  it("hidden messages' tool calls still participate in dedup", () => {
    const state = makeState();
    const lens = [
      makeToolMsg("bash", '{"cmd":"ls"}', LONG_OUTPUT, { hidden: true }),
      makeToolMsg("bash", '{"cmd":"ls"}', LONG_OUTPUT),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
    assert.ok(state.marks.has(markKey(0, 1)));
  });

  it("skips ordinals reported as folded or pruned via prunedOrdinals", () => {
    const state = makeState();
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
      prunedOrdinals: (ordinal) => ordinal === 0,
    });
    assert.equal(result.created, 0);
    assert.equal(state.marks.size, 0);
  });

  it("parse-failure inputs fall back to the raw text", () => {
    const same = makeState();
    const lensSame = [
      makeToolMsg("bash", "not json at all", LONG_OUTPUT),
      makeToolMsg("bash", "not json at all", LONG_OUTPUT),
    ];
    assert.equal(
      runDedup(same, projectMessages(lensSame), {
        minMessages: 0,
        contextLimit: MODEL_LIMIT,
        thresholdContext: 0,
        protection: buildProtectionMap(lensSame, 0, 0),
      }).created,
      1,
    );

    const different = makeState();
    const lensDiff = [
      makeToolMsg("bash", "aaa", LONG_OUTPUT),
      makeToolMsg("bash", "bbb", LONG_OUTPUT),
    ];
    assert.equal(
      runDedup(different, projectMessages(lensDiff), {
        minMessages: 0,
        contextLimit: MODEL_LIMIT,
        thresholdContext: 0,
        protection: buildProtectionMap(lensDiff, 0, 0),
      }).created,
      0,
    );
  });

  it("writes pending marks with a truncated content snapshot", () => {
    const big = "x".repeat(20_000);
    const state = makeState();
    const lens = [
      makeToolMsg("bash", '{"cmd":"ls"}', big),
      makeToolMsg("bash", '{"cmd":"ls"}', big),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 1);
    const mark = state.marks.get(markKey(0, 1));
    assert.ok(mark);
    assert.equal(mark.effective, false);
    assert.equal(mark.content.length, 16_000);
    assert.equal(mark.content, "x".repeat(16_000));
    assert.equal(mark.anchorOrdinal, 0);
    assert.equal(mark.regionIndex, 1);
    assert.ok(mark.contentTokens !== undefined && mark.contentTokens > 0);
  });

  it("never overwrites an existing mark at the same key (first-write-wins)", () => {
    const state = makeState();
    state.marks.set(markKey(0, 1), {
      anchorOrdinal: 0,
      regionIndex: 1,
      content: "preexisting",
      contentTokens: 5,
      effective: false,
      markedAt: 1,
    });
    const lens = [
      lensMsg([bash({ cmd: "ls" })]),
      lensMsg([bash({ cmd: "ls" })]),
    ];
    const result = runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(result.created, 0);
    assert.equal(result.tokens, 0);
    const mark = state.marks.get(markKey(0, 1));
    assert.equal(mark?.content, "preexisting");
    assert.equal(mark?.contentTokens, 5);
  });

  it("leaves input regions untouched", () => {
    const state = makeState();
    const lens = [
      makeAssistantMsg({
        toolCalls: [
          { name: "bash", input: '{"cmd":"ls"}', output: LONG_OUTPUT },
        ],
      }),
      makeToolMsg("bash", '{"cmd":"ls"}', LONG_OUTPUT),
    ];
    runDedup(state, projectMessages(lens), {
      minMessages: 0,
      contextLimit: MODEL_LIMIT,
      thresholdContext: 0,
      protection: buildProtectionMap(lens, 0, 0),
    });
    assert.equal(lens[0].regions[0].get(), '{"cmd":"ls"}');
    assert.equal(lens[1].regions[0].get(), '{"cmd":"ls"}');
  });
});

describe("pi cross-message dedup (invocation-table pairing)", () => {
  function piTranscript(inputs: string[]): {
    lens: HostMessage[];
    resultOrdinals: number[];
  } {
    const lens: HostMessage[] = [];
    const resultOrdinals: number[] = [];
    for (const input of inputs) {
      const resultOrdinal = lens.length + 1;
      lens.push(
        makeAssistantMsg({
          toolCalls: [
            {
              name: "bash",
              input,
              output: "",
              status: "completed",
              outputRef: { ordinal: resultOrdinal, regionIndex: 0 },
            },
          ],
        }),
      );
      lens.push(makeToolResultMsg(LONG_OUTPUT));
      resultOrdinals.push(resultOrdinal);
    }
    return { lens, resultOrdinals };
  }

  it("keeps same-name pi calls with DIFFERENT arguments apart", () => {
    const { lens, resultOrdinals } = piTranscript([
      '{"cmd":"ls"}',
      '{"cmd":"pwd"}',
      '{"cmd":"ls -la"}',
    ]);
    const result = runOpen(lens);
    assert.deepEqual(result, { keys: [], tokens: 0 }, "no false duplicates");
    assert.deepEqual(resultOrdinals, [1, 3, 5]);
    const snapshot = projectMessages(lens);
    assert.equal(snapshot.invocations.length, 3);
    for (const invocation of snapshot.invocations) {
      assert.ok(invocation.output);
      const region =
        snapshot.messages[invocation.output?.ordinal].regions[
          invocation.output?.regionIndex
        ];
      assert.equal(region.kind, "tool-output");
      assert.equal(region.get(), LONG_OUTPUT);
    }
  });

  it("dedups same-name pi calls with SAME arguments, marking the older result", () => {
    const { lens } = piTranscript(['{"cmd":"ls"}', '{"cmd":"ls"}']);
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(1, 0)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("normalises pi cross-message signatures like the same-message shape", () => {
    const { lens } = piTranscript([
      '{"cmd":"ls","path":"/tmp"}',
      '{"path":"/tmp","cmd":"ls"}',
    ]);
    const result = runOpen(lens);
    assert.deepEqual(result.keys, [markKey(1, 0)]);
    assert.equal(result.tokens, MARK_TOKENS);
  });

  it("abstains from unpaired pi result messages (fail-closed)", () => {
    const lens = [
      makeToolResultMsg(LONG_OUTPUT),
      makeToolResultMsg(LONG_OUTPUT),
    ];
    const result = runOpen(lens);
    assert.deepEqual(result, { keys: [], tokens: 0 });
  });
});
