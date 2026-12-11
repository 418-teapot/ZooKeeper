import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BlockSpan,
  HostMessage,
  ViewItem,
} from "../../../../src/core/context/lens.js";
import {
  computeEligibility,
  creditReclaim,
  type EligibilityConfig,
  evaluateNudge,
  type NudgeConfig,
  type NudgeInjectOptions,
  readLevel,
  resolveThresholds,
} from "../../../../src/core/context/nudge.js";
import { buildProtectionMap } from "../../../../src/core/context/protection-map.js";
import type { NumberedItem } from "../../../../src/core/context/view-refs.js";
import { numberView } from "../../../../src/core/context/view-refs.js";
import { COMPRESS_USAGE_POINTER } from "../../../../src/core/prompts.js";
import { makeMsg, makeState } from "../../../testkits/context.js";

const NUDGE_CONFIG: NudgeConfig = {
  minContext: "60%",
  minContextCap: 200000,
  maxContext: "80%",
  maxContextCap: 300000,
  growthContext: "5%",
  growthContextCap: 10000,
};

function numberedOf(
  messages: HostMessage[],
  items: ViewItem[] = messages.map((_, ordinal) => ({
    type: "original" as const,
    start: ordinal,
    end: ordinal + 1,
  })),
): NumberedItem[] {
  return numberView(items, (ordinal) => messages[ordinal].hidden);
}

function summaryItem(start: number, end: number): ViewItem {
  const block: BlockSpan = {
    start,
    end,
    title: "folded",
    summary: "already folded into a summary.",
  };
  return { type: "summary", block };
}

function parityOpts(messages: HostMessage[]): NudgeInjectOptions {
  return {
    contextLimit: 200000,
    protection: buildProtectionMap(messages, 0, 0),
    thresholdTokens: 0,
    numbered: numberedOf(messages),
  };
}

function injectOpts(messages: HostMessage[]): NudgeInjectOptions {
  return {
    contextLimit: 200000,
    protection: buildProtectionMap(messages, 2, 0),
    thresholdTokens: 0,
    numbered: numberedOf(messages),
  };
}

function lensNudgeMessages(
  inputTokens: number,
  cacheRead = 0,
  cacheWrite = 0,
): HostMessage[] {
  return [
    makeMsg("user", ["hello"]),
    makeMsg("assistant", ["response text"], {
      usage: { input: inputTokens, output: 100, cacheRead, cacheWrite },
    }),
    makeMsg("user", ["again"]),
    makeMsg("assistant", ["done"]),
  ];
}

describe("resolveThresholds growth cap", () => {
  function grown(
    growthContext: number | string,
    growthContextCap: number,
  ): NudgeConfig {
    return { ...NUDGE_CONFIG, growthContext, growthContextCap };
  }

  it("caps a percentage above the growth cap", () => {
    assert.equal(
      resolveThresholds(grown("10%", 8000), 200000)?.growthTokens,
      8000,
    );
  });

  it("keeps a percentage below the growth cap", () => {
    assert.equal(
      resolveThresholds(grown("2%", 10000), 200000)?.growthTokens,
      4000,
    );
  });

  it("disables the subsystem when the capped growth is not positive", () => {
    assert.equal(resolveThresholds(grown("5%", 0), 200000), null);
  });

  it("disables the subsystem for a non-finite growth cap", () => {
    assert.equal(
      resolveThresholds(grown("5%", Number.POSITIVE_INFINITY), 200000),
      null,
    );
  });
});

describe("evaluateNudge gates", () => {
  it("skips when no completed assistant exists — watermark untouched", () => {
    const streaming = [
      makeMsg("user", ["hello"]),
      makeMsg("assistant", ["streaming"], { usage: { output: 0 } }),
    ];
    const state = makeState(140000);
    const text = evaluateNudge(
      state,
      streaming,
      NUDGE_CONFIG,
      parityOpts(streaming),
    );
    assert.equal(text, null, "nudge skipped");
    assert.equal(state.nudges?.lastNudgeTokens, 140000, "watermark untouched");
  });

  it("returns null and leaves the watermark untouched for an absent config", () => {
    const messages = lensNudgeMessages(150000);
    const state = makeState(140000);
    const text = evaluateNudge(state, messages, undefined, {
      ...parityOpts(messages),
    });
    assert.equal(text, null);
    assert.equal(state.nudges?.lastNudgeTokens, 140000, "watermark untouched");
  });

  it("returns null and leaves the watermark untouched for an invalid config", () => {
    const inverted: NudgeConfig = { ...NUDGE_CONFIG, minContext: "90%" };
    const malformed: NudgeConfig = { ...NUDGE_CONFIG, growthContext: "5" };
    for (const config of [inverted, malformed]) {
      const messages = lensNudgeMessages(150000);
      const state = makeState(140000);
      const text = evaluateNudge(state, messages, config, {
        ...parityOpts(messages),
      });
      assert.equal(text, null);
      assert.equal(state.nudges?.lastNudgeTokens, 140000);
    }
  });

  it("uses half of the capped growth as the urgent interval", () => {
    const config: NudgeConfig = {
      ...NUDGE_CONFIG,
      growthContext: "5%",
      growthContextCap: 2000,
    };
    const state = makeState();
    const baseline = lensNudgeMessages(165000);
    evaluateNudge(state, baseline, config, injectOpts(baseline));

    const below = lensNudgeMessages(165999);
    assert.equal(
      evaluateNudge(state, below, config, injectOpts(below))?.text,
      null,
      "999 tokens is below the 1K urgent interval",
    );

    const at = lensNudgeMessages(166000);
    const decision = evaluateNudge(state, at, config, injectOpts(at));
    assert.equal(decision?.level, "urgent");
    assert.ok(decision?.text !== null, "1K past the anchor fires urgent");
  });

  it("persists the anchor but injects nothing when no window is eligible", () => {
    const state = makeState();
    const opts = (messages: HostMessage[]): NudgeInjectOptions => ({
      ...injectOpts(messages),
      protection: buildProtectionMap(messages, 100, 0),
    });
    assert.equal(
      evaluateNudge(
        state,
        lensNudgeMessages(140000),
        NUDGE_CONFIG,
        opts(lensNudgeMessages(140000)),
      )?.text,
      null,
    );
    const grown = lensNudgeMessages(150000);
    const decision = evaluateNudge(state, grown, NUDGE_CONFIG, opts(grown));
    assert.equal(decision?.text, null, "no text without an eligible window");
    assert.equal(
      state.nudges?.lastNudgeTokens,
      150000,
      "anchor still persisted",
    );
  });

  it("persists the anchor but injects nothing when a layer is unconfigured", () => {
    const state = makeState();
    const opts = (messages: HostMessage[]): NudgeInjectOptions => ({
      ...injectOpts(messages),
      protection: undefined,
    });
    evaluateNudge(
      state,
      lensNudgeMessages(140000),
      NUDGE_CONFIG,
      opts(lensNudgeMessages(140000)),
    );
    const grown = lensNudgeMessages(150000);
    assert.equal(
      evaluateNudge(state, grown, NUDGE_CONFIG, opts(grown))?.text,
      null,
      "no window → no injection",
    );
    assert.equal(
      state.nudges?.lastNudgeTokens,
      150000,
      "anchor still persisted",
    );
  });

  it("keeps the text-only assistant gate (no usage at all)", () => {
    const plain = [makeMsg("user", ["hello"]), makeMsg("assistant", ["ok"])];
    const state = makeState(140000);
    const text2 = evaluateNudge(state, plain, NUDGE_CONFIG, {
      ...parityOpts(plain),
    });
    assert.equal(text2, null);
    assert.equal(state.nudges?.lastNudgeTokens, 140000);
  });
});

describe("nudge text assembly", () => {
  it("assembles the gentle reminder from the shared templates", () => {
    const state = makeState();
    const baseline = lensNudgeMessages(140000);
    assert.equal(
      evaluateNudge(state, baseline, NUDGE_CONFIG, injectOpts(baseline))?.text,
      null,
      "baseline injects nothing",
    );
    const grown = lensNudgeMessages(150000);
    const decision = evaluateNudge(
      state,
      grown,
      NUDGE_CONFIG,
      injectOpts(grown),
    );
    const text = decision?.text ?? null;
    assert.ok(text !== null, "gentle fires");
    assert.ok(text.startsWith("<internal-reminder>"), "wrapper opens");
    assert.ok(text.endsWith("</internal-reminder>"), "wrapper closes");
    assert.ok(
      text.includes("**CONTEXT GROWING — 150000 (75% of 200000 window)**"),
      "gentle header with tokens and percent",
    );
    assert.ok(
      text.includes(
        "Compressible window: m2–m2 (~4 tokens), both refs inclusive.",
      ),
      "window refs and reclaim estimate",
    );
    assert.ok(
      text.includes(
        "At your next natural pause, compress a closed range with the `compress` tool. Timing is your call.",
      ),
      "gentle action copy",
    );
    assert.ok(
      text.includes(
        "UNCOMPRESSED HISTORY = GROWING CONTEXT = SHRINKING HEADROOM.",
      ),
      "gentle equation copy",
    );
    assert.ok(text.includes(COMPRESS_USAGE_POINTER), "teaching slot filled");
    assert.ok(!text.includes("{"), "no placeholder leaks");
  });

  it("assembles the urgent reminder from the shared templates", () => {
    const state = makeState();
    const baseline = lensNudgeMessages(140000);
    evaluateNudge(state, baseline, NUDGE_CONFIG, injectOpts(baseline));
    const urgent = lensNudgeMessages(165000);
    const decision = evaluateNudge(
      state,
      urgent,
      NUDGE_CONFIG,
      injectOpts(urgent),
    );
    const text = decision?.text ?? null;
    assert.ok(text !== null, "urgent fires");
    assert.ok(
      text.includes("**CONTEXT LIMIT — 165000 (83% of 200000 window)**"),
      "urgent header",
    );
    assert.ok(
      text.includes(
        "Finish your current atomic step, then call the `compress` tool IMMEDIATELY.",
      ),
      "urgent action copy",
    );
    assert.ok(
      text.includes("FULL CONTEXT = TERMINATED SESSION = LOST WORK."),
      "urgent equation copy",
    );
    assert.ok(!text.includes("{"), "no placeholder leaks");
  });
});

describe("computeEligibility", () => {
  const lensEligMessages: HostMessage[] = [
    makeMsg("user", ["aaaa"]),
    makeMsg("assistant", ["bbbbbbbb"]),
    makeMsg("user", ["cccccccccccc"]),
    makeMsg("assistant", ["dddddddddddddddd"]),
    makeMsg("user", ["eeeeeeeeeeeeeeeeeeee"]),
    makeMsg("assistant", ["ffffffffffffffffffffff"]),
    makeMsg("user", ["gggggggggggggggggggggggggg"]),
    makeMsg("assistant", ["hhhhhhhhhhhhhhhhhhhhhhhhhhhhhh"]),
  ];

  const lensEligNumbered = numberedOf(lensEligMessages);

  const lensEligProtection = buildProtectionMap(lensEligMessages, 2, 0);

  const gate: EligibilityConfig = { thresholdTokens: 0 };

  function bigThenSmall(): HostMessage[] {
    return [
      makeMsg("user", ["instruction"]),
      makeMsg("assistant", ["x".repeat(400)]),
      makeMsg("user", ["middle instruction"]),
      makeMsg("assistant", ["y".repeat(40)]),
      makeMsg("assistant", ["tail one"]),
      makeMsg("assistant", ["tail two"]),
    ];
  }

  it("returns null when the protection map is absent", () => {
    assert.equal(
      computeEligibility(undefined, lensEligMessages, lensEligNumbered, gate),
      null,
      "an absent protection map fails closed",
    );
  });

  it("returns null when the phantom threshold is unconfigured", () => {
    assert.equal(
      computeEligibility(
        lensEligProtection,
        lensEligMessages,
        lensEligNumbered,
        {},
      ),
      null,
      "an unconfigured threshold fails closed",
    );
  });

  it("advertises the highest-reclaim work segment", () => {
    assert.deepEqual(
      computeEligibility(
        lensEligProtection,
        lensEligMessages,
        lensEligNumbered,
        gate,
      ),
      {
        startRef: "m6",
        endRef: "m6",
        reclaimTokens: 6,
      },
    );
  });

  it("advertises the earlier segment when it frees more tokens", () => {
    const history = bigThenSmall();
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(history, 2, 0),
        history,
        numberedOf(history),
        gate,
      ),
      { startRef: "m2", endRef: "m2", reclaimTokens: 100 },
    );
  });

  it("advertises the later segment when both free the same tokens", () => {
    const history = bigThenSmall();
    history[3] = makeMsg("assistant", ["z".repeat(400)]);
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(history, 2, 0),
        history,
        numberedOf(history),
        gate,
      ),
      { startRef: "m4", endRef: "m4", reclaimTokens: 100 },
    );
  });

  it("skips a segment below the phantom threshold", () => {
    const history = bigThenSmall();
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(history, 2, 0),
        history,
        numberedOf(history),
        { thresholdTokens: 50 },
      ),
      { startRef: "m2", endRef: "m2", reclaimTokens: 100 },
    );
  });

  it("returns null when the protected window covers everything", () => {
    assert.equal(
      computeEligibility(
        buildProtectionMap(lensEligMessages, 100, 0),
        lensEligMessages,
        lensEligNumbered,
        gate,
      ),
      null,
    );
  });

  it("returns null when the window is empty after renumbering", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      summaryItem(1, 6),
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ];
    assert.equal(
      computeEligibility(
        buildProtectionMap(lensEligMessages, 100, 0),
        lensEligMessages,
        numberedOf(lensEligMessages, items),
        gate,
      ),
      null,
    );
  });

  it("shrinks the window when token protection is tighter than message count", () => {
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(lensEligMessages, 2, 16),
        lensEligMessages,
        lensEligNumbered,
        gate,
      ),
      { startRef: "m4", endRef: "m4", reclaimTokens: 4 },
    );
  });

  it("does not protect a suffix after the last user instruction", () => {
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(lensEligMessages, 0, 0),
        lensEligMessages,
        lensEligNumbered,
        gate,
      ),
      { startRef: "m8", endRef: "m8", reclaimTokens: 8 },
    );
  });

  it("never advertises a user instruction", () => {
    const result = computeEligibility(
      buildProtectionMap(lensEligMessages, 0, 0),
      lensEligMessages,
      lensEligNumbered,
      gate,
    );
    assert.equal(result?.startRef, "m8", "never an instruction line");
  });

  it("returns null when the window estimate falls below thresholdTokens", () => {
    assert.equal(
      computeEligibility(
        lensEligProtection,
        lensEligMessages,
        lensEligNumbered,
        { thresholdTokens: 100 },
      ),
      null,
    );
  });

  it("gives no line (and no ref) to a hidden message inside the window", () => {
    const dirty = [...lensEligMessages];
    dirty[5] = makeMsg("assistant", ["ffffffffffffffffffffff"], {
      hidden: true,
    });
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(dirty, 0, 0),
        dirty,
        numberedOf(dirty),
        gate,
      ),
      { startRef: "m7", endRef: "m7", reclaimTokens: 8 },
    );
  });

  it("excludes a folded interval from the reclaim estimate", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      summaryItem(1, 6),
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ];
    assert.equal(
      computeEligibility(
        lensEligProtection,
        lensEligMessages,
        numberedOf(lensEligMessages, items),
        gate,
      ),
      null,
    );
  });

  it("addresses only the work segment after the final instruction", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      summaryItem(1, 4),
      { type: "original", start: 4, end: 5 },
      { type: "original", start: 5, end: 6 },
      { type: "original", start: 6, end: 7 },
      { type: "original", start: 7, end: 8 },
    ];
    assert.deepEqual(
      computeEligibility(
        lensEligProtection,
        lensEligMessages,
        numberedOf(lensEligMessages, items),
        gate,
      ),
      { startRef: "m4", endRef: "m4", reclaimTokens: 6 },
    );
  });

  it("keeps a summary straddling the protection boundary out of the window", () => {
    const items: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      summaryItem(1, 7),
    ];
    assert.equal(
      computeEligibility(
        lensEligProtection,
        lensEligMessages,
        numberedOf(lensEligMessages, items),
        gate,
      ),
      null,
    );
  });

  it("numbers the window in the folded view, not in transcript ordinals", () => {
    const many: HostMessage[] = [makeMsg("user", ["aaaa"])];
    for (let i = 1; i < 22; i++) {
      many.push(makeMsg("assistant", ["x".repeat(i * 4)]));
    }
    const unfolded = numberedOf(many);
    const foldedItems: ViewItem[] = [
      { type: "original", start: 0, end: 1 },
      { type: "original", start: 1, end: 2 },
      summaryItem(2, 21),
      { type: "original", start: 21, end: 22 },
    ];
    const folded = numberedOf(many, foldedItems);
    const protection = buildProtectionMap(many, 0, 0);

    const before = computeEligibility(protection, many, unfolded, gate);
    const after = computeEligibility(protection, many, folded, gate);
    assert.ok(before && after, "both windows eligible");
    assert.equal(after.startRef, "m2");
    assert.equal(after.endRef, "m4");
    assert.ok(
      (after?.reclaimTokens ?? 0) < (before?.reclaimTokens ?? 0),
      "folded content is not billed as reclaim again",
    );
  });

  it("returns null when the active tail covers the whole transcript", () => {
    const assistantOnly = [
      makeMsg("assistant", ["bbbbbbbb"]),
      makeMsg("assistant", ["dddddddddddddddd"]),
    ];
    assert.equal(
      computeEligibility(
        buildProtectionMap(assistantOnly, 2, 0),
        assistantOnly,
        numberedOf(assistantOnly),
        gate,
      ),
      null,
    );
  });

  it("advertises work in a transcript without a user message", () => {
    const assistantOnly = [
      makeMsg("assistant", ["bbbbbbbb"]),
      makeMsg("assistant", ["dddddddddddddddd"]),
    ];
    assert.deepEqual(
      computeEligibility(
        buildProtectionMap(assistantOnly, 0, 0),
        assistantOnly,
        numberedOf(assistantOnly),
        gate,
      ),
      { startRef: "m1", endRef: "m2", reclaimTokens: 6 },
    );
  });

  it("keeps 200 steps of work after a single instruction eligible", () => {
    const history: HostMessage[] = [makeMsg("user", ["instruction"])];
    for (let i = 1; i <= 200; i++) {
      history.push(makeMsg("assistant", ["brief step"]));
    }
    const result = computeEligibility(
      buildProtectionMap(history, 10, 0),
      history,
      numberedOf(history),
      gate,
    );
    assert.equal(result?.startRef, "m2");
    assert.equal(result?.endRef, "m191");
    assert.ok((result?.reclaimTokens ?? 0) > 0);
  });

  it("splits work segments at a middle user instruction", () => {
    const history: HostMessage[] = [makeMsg("user", ["instruction"])];
    for (let i = 1; i <= 3; i++) {
      history.push(makeMsg("assistant", ["x".repeat(400)]));
    }
    history.push(makeMsg("user", ["middle instruction"]));
    for (let i = 5; i <= 9; i++) {
      history.push(makeMsg("assistant", ["z".repeat(40)]));
    }
    history.push(makeMsg("assistant", ["tail one"]));
    history.push(makeMsg("assistant", ["tail two"]));
    const result = computeEligibility(
      buildProtectionMap(history, 2, 0),
      history,
      numberedOf(history),
      { thresholdTokens: 100 },
    );
    assert.equal(result?.startRef, "m2");
    assert.equal(result?.endRef, "m4");
    assert.ok(
      (result?.reclaimTokens ?? 0) >= 100,
      "the advertised segment clears the threshold",
    );
  });

  it("returns null for an empty message array", () => {
    assert.equal(
      computeEligibility(buildProtectionMap([], 0, 0), [], [], gate),
      null,
    );
  });
});

describe("reclaim credit (water level)", () => {
  function viewAt(measured: number): HostMessage[] {
    return lensNudgeMessages(measured);
  }

  it("books positive reclaims and accumulates repeated compressions", () => {
    const state = makeState();
    creditReclaim(state, 100);
    creditReclaim(state, 40);
    assert.equal(state.nudges?.pendingReclaimTokens, 140);

    creditReclaim(state, 0);
    creditReclaim(state, -5);
    creditReclaim(state, Number.NaN);
    assert.equal(state.nudges?.pendingReclaimTokens, 140);
  });

  it("drops the water level the moment the reclaim lands", () => {
    const state = makeState(150000);
    creditReclaim(state, 40000);
    assert.equal(readLevel(state, 150000), 110000, "pure read discounts");
    assert.equal(state.nudges?.pendingReclaimTokens, 40000, "read is pure");

    const decision = evaluateNudge(
      state,
      viewAt(150000),
      NUDGE_CONFIG,
      parityOpts(viewAt(150000)),
    );
    assert.equal(
      decision?.text,
      null,
      "no nudge once the level drops below the band",
    );
    assert.equal(
      state.nudges?.lastNudgeTokens,
      110000,
      "watermark follows the level down at once",
    );
  });

  it("keeps the discount while the measurement is the same one", () => {
    const state = makeState(150000);
    creditReclaim(state, 40000);
    evaluateNudge(state, viewAt(150000), NUDGE_CONFIG, {
      ...parityOpts(viewAt(150000)),
    });
    assert.equal(state.nudges?.reclaimMeasurement, 150000, "anchored");

    assert.equal(readLevel(state, 150000), 110000);
    assert.equal(state.nudges?.pendingReclaimTokens, 40000, "still booked");
  });

  it("consumes the credit once a newer measurement reflects the reclaim", () => {
    const state = makeState(150000);
    creditReclaim(state, 40000);
    evaluateNudge(state, viewAt(150000), NUDGE_CONFIG, {
      ...parityOpts(viewAt(150000)),
    });
    assert.equal(state.nudges?.lastNudgeTokens, 110000);

    const later = viewAt(111000);
    evaluateNudge(state, later, NUDGE_CONFIG, parityOpts(later));
    assert.equal(
      state.nudges?.pendingReclaimTokens,
      undefined,
      "credit consumed",
    );
    assert.equal(state.nudges?.reclaimMeasurement, undefined);
    assert.equal(
      state.nudges?.lastNudgeTokens,
      110000,
      "anchor ratchets on the measured value, not measured minus credit",
    );

    const grown = viewAt(130000);
    assert.ok(
      evaluateNudge(state, grown, NUDGE_CONFIG, parityOpts(grown)) !== null,
      "nudge fires on real growth after the credit was consumed",
    );
    assert.equal(state.nudges?.lastNudgeTokens, 130000);
  });

  it("reports the discounted level in the reminder text", () => {
    const state = makeState(140000);
    creditReclaim(state, 10000);
    const same = viewAt(150000);
    assert.equal(
      evaluateNudge(state, same, NUDGE_CONFIG, parityOpts(same))?.text,
      null,
      "discounted level matches the anchor",
    );

    const later = viewAt(155000);
    const decision = evaluateNudge(
      state,
      later,
      NUDGE_CONFIG,
      parityOpts(later),
    );
    const text = decision?.text ?? null;
    assert.ok(text !== null, "gentle fires 15K above the anchor");
    assert.ok(
      text.includes("**CONTEXT GROWING — 155000 (78% of 200000 window)**"),
      "header carries the level with no double subtraction",
    );
  });

  it("never lets the discount report a negative level", () => {
    const state = makeState(150000);
    creditReclaim(state, 400000);
    const messages = viewAt(150000);
    assert.equal(readLevel(state, 150000), 0);
    assert.equal(
      evaluateNudge(state, messages, NUDGE_CONFIG, parityOpts(messages))?.text,
      null,
      "a level of 0 is below every threshold",
    );
    assert.equal(state.nudges?.lastNudgeTokens, 0);
  });
});
