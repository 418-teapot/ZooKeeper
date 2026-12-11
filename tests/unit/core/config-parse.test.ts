import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  initPluginLogger,
  parseAgentColors,
  parseAgentModes,
  parseAgentPermissions,
  parseAskConfig,
  parseAutoDebugConfig,
  parseCommonConfig,
  parseContextConfig,
  parseContinuationConfig,
  parseFetchConfig,
  parseLimits,
  parseSubagentConfig,
} from "../../../src/core/config-parse.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  log,
} from "../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

function warnsOf(event: string): Array<Record<string, unknown>> {
  return _getBufferForTesting().filter((e) => e.event === event);
}

function warnCount(event: string): number {
  return warnsOf(event).length;
}

function sectionWarnCount(): number {
  return _getBufferForTesting().filter((e) =>
    (e.event as string).endsWith("_config_invalid"),
  ).length;
}

function assertSingleInvalidWarn(
  event: string,
  expectedKey: string,
  expectedValue?: unknown,
): void {
  const warns = warnsOf(event);
  assert.equal(warns.length, 1, `expected one ${event} warn`);
  assert.equal(warns[0].key, expectedKey);
  if (expectedValue !== undefined) {
    assert.equal(warns[0].value, expectedValue);
  }
}

describe("fail-to-skip", () => {
  describe("core group ([runtime.context])", () => {
    for (const [label, context, expectedKey, expectedValue] of [
      [
        "string active_messages",
        { active_messages: "abc", released_percent: 10 },
        "active_messages",
        "abc",
      ],
      [
        "non-finite released_percent",
        { active_messages: 3, released_percent: Number.NaN },
        "released_percent",
        undefined,
      ],
      [
        "negative active_tokens",
        { active_messages: 20, active_tokens: -1, released_percent: 10 },
        "active_tokens",
        undefined,
      ],
    ] as const) {
      it(`drops core group and logs context_config_invalid for ${label}`, () => {
        const result = parseContextConfig({ context });
        assert.equal(result.activeMessages, undefined);
        assert.equal(result.activeTokens, undefined);
        assert.equal(result.releasedPercent, undefined);
        assertSingleInvalidWarn(
          "context_config_invalid",
          expectedKey,
          expectedValue,
        );
      });
    }

    it("reads active_tokens from the core group", () => {
      const result = parseContextConfig({
        context: { active_messages: 20, active_tokens: 20000 },
      });
      assert.equal(result.activeMessages, 20);
      assert.equal(result.activeTokens, 20000);
      assert.equal(warnCount("context_config_invalid"), 0);
    });

    it("leaves active_tokens undefined when the key is absent", () => {
      const result = parseContextConfig({
        context: { active_messages: 20, released_percent: 10 },
      });
      assert.equal(result.activeMessages, 20);
      assert.equal(result.activeTokens, undefined);
      assert.equal(warnCount("context_config_invalid"), 0);
    });
  });

  describe("dedup and purge_errors sub-sections", () => {
    for (const [section, field, expectedEvent, expectedKey, payload] of [
      [
        "dedup",
        "dedup",
        "dedup_config_invalid",
        "threshold_context",
        { threshold_context: -1 },
      ],
      [
        "dedup",
        "dedup",
        "dedup_config_invalid",
        "protected_tools",
        { protected_tools: ["webfetch", 42] },
      ],
      [
        "dedup",
        "dedup",
        "dedup_config_invalid",
        "min_messages (0)",
        { min_messages: 0 },
      ],
      [
        "dedup",
        "dedup",
        "dedup_config_invalid",
        "min_messages (-1)",
        { min_messages: -1 },
      ],
      [
        "dedup",
        "dedup",
        "dedup_config_invalid",
        "min_messages (1.5)",
        { min_messages: 1.5 },
      ],
      [
        "purge_errors",
        "purgeErrors",
        "purge_errors_config_invalid",
        "threshold_context",
        { threshold_context: 0 },
      ],
      [
        "purge_errors",
        "purgeErrors",
        "purge_errors_config_invalid",
        "protected_tools",
        { protected_tools: "webfetch" },
      ],
      [
        "purge_errors",
        "purgeErrors",
        "purge_errors_config_invalid",
        "min_messages",
        { min_messages: 0 },
      ],
    ] as const) {
      it(`drops ${section} and logs ${expectedEvent} for invalid ${expectedKey}`, () => {
        const result = parseContextConfig({ context: { [section]: payload } });
        assert.equal(result[field], undefined);
        assertSingleInvalidWarn(
          expectedEvent,
          expectedKey.replace(/ \(.*\)$/, ""),
        );
      });
    }

    for (const [section, field] of [
      ["dedup", "dedup"],
      ["purge_errors", "purgeErrors"],
    ] as const) {
      it(`parses ${section}.min_messages and keeps it undefined when absent`, () => {
        const present = parseContextConfig({
          context: { [section]: { min_messages: 5 } },
        });
        assert.equal(present[field]?.minMessages, 5);

        const absent = parseContextConfig({
          context: { [section]: { threshold_context: 50 } },
        });
        assert.equal(absent[field]?.minMessages, undefined);
      });
    }
  });

  describe("compress and nudge sub-sections", () => {
    it("drops compress and logs compress_config_invalid for negative threshold_tokens", () => {
      const result = parseContextConfig({
        context: { compress: { threshold_tokens: -5, max_ranges: 3 } },
      });
      assert.equal(result.compress, undefined);
      assertSingleInvalidWarn("compress_config_invalid", "threshold_tokens");
    });

    for (const [label, expectedKey, override] of [
      [
        "malformed percentage min_context",
        "min_context",
        { min_context: "-5%" },
      ],
      ["negative min_context_cap", "min_context_cap", { min_context_cap: -1 }],
    ] as const) {
      it(`drops nudge and logs nudge_config_invalid for ${label}`, () => {
        const result = parseContextConfig({
          context: {
            nudge: {
              min_context: 1000,
              min_context_cap: 2000,
              max_context: 10000,
              max_context_cap: 2000,
              growth_context: 500,
              growth_context_cap: 1000,
              ...override,
            },
          },
        });
        assert.equal(result.nudge, undefined);
        assertSingleInvalidWarn("nudge_config_invalid", expectedKey);
      });
    }
  });

  describe("absent section → no warn", () => {
    for (const [label, raw] of [
      ["[runtime.context] is entirely absent", {}],
      ["[runtime.context] is present but empty", { context: {} }],
    ] as const) {
      it(`does not log any *_config_invalid when ${label}`, () => {
        const result = parseContextConfig(raw);
        assert.equal(result.activeMessages, undefined);
        assert.equal(result.activeTokens, undefined);
        assert.equal(result.releasedPercent, undefined);
        assert.equal(result.dedup, undefined);
        assert.equal(result.purgeErrors, undefined);
        assert.equal(result.nudge, undefined);
        assert.equal(result.compress, undefined);
        assert.equal(result.decompress, undefined);
        assert.equal(sectionWarnCount(), 0);
      });
    }
  });

  describe("per-section warn isolation", () => {
    it("invalid core group does not affect dedup / compress / decompress", () => {
      const result = parseContextConfig({
        context: {
          active_messages: "abc",
          dedup: {
            min_messages: 20,
            threshold_context: 100,
            protected_tools: ["webfetch"],
          },
          compress: { threshold_tokens: 1000, max_ranges: 3 },
          decompress: { max_fill_percent: 50 },
        },
      });
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      assert.equal(result.releasedPercent, undefined);
      assert.deepEqual(result.dedup, {
        minMessages: 20,
        thresholdContext: 100,
        protectedTools: ["webfetch"],
      });
      assert.deepEqual(result.compress, {
        thresholdTokens: 1000,
        maxRanges: 3,
      });
      assert.deepEqual(result.decompress, { maxFillPercent: 50 });
      assert.equal(warnCount("context_config_invalid"), 1);
      assert.equal(warnCount("dedup_config_invalid"), 0);
      assert.equal(warnCount("compress_config_invalid"), 0);
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });

    it("invalid compress does not affect core / dedup / decompress", () => {
      const result = parseContextConfig({
        context: {
          active_messages: 3,
          active_tokens: 200,
          released_percent: 10,
          dedup: {
            min_messages: 20,
            threshold_context: 50,
            protected_tools: ["webfetch"],
          },
          compress: { threshold_tokens: 1000, max_ranges: 0 },
          decompress: { max_fill_percent: 50 },
        },
      });
      assert.equal(result.activeMessages, 3);
      assert.equal(result.activeTokens, 200);
      assert.equal(result.releasedPercent, 10);
      assert.deepEqual(result.dedup, {
        minMessages: 20,
        thresholdContext: 50,
        protectedTools: ["webfetch"],
      });
      assert.deepEqual(result.decompress, { maxFillPercent: 50 });
      assert.equal(result.compress, undefined);
      assert.equal(warnCount("compress_config_invalid"), 1);
      assert.equal(warnCount("context_config_invalid"), 0);
      assert.equal(warnCount("dedup_config_invalid"), 0);
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });
  });

  describe("non-object context and sub-sections", () => {
    for (const [label, context] of [
      ["string", "bad"],
      ["number", 123],
      ["boolean", true],
      ["array", [1, 2]],
    ] as const) {
      it(`drops [runtime.context] and warns context_config_invalid for ${label}`, () => {
        const result = parseContextConfig({ context });
        assert.equal(result.activeMessages, undefined);
        assert.equal(result.activeTokens, undefined);
        assert.equal(result.releasedPercent, undefined);
        assert.equal(result.dedup, undefined);
        assert.equal(result.purgeErrors, undefined);
        assert.equal(result.nudge, undefined);
        assert.equal(result.compress, undefined);
        assert.equal(result.decompress, undefined);
        assertSingleInvalidWarn("context_config_invalid", "context", context);
      });
    }

    for (const [section, field, expectedEvent] of [
      ["dedup", "dedup", "dedup_config_invalid"],
      ["purge_errors", "purgeErrors", "purge_errors_config_invalid"],
      ["nudge", "nudge", "nudge_config_invalid"],
      ["compress", "compress", "compress_config_invalid"],
      ["decompress", "decompress", "decompress_config_invalid"],
    ] as const) {
      for (const [label, value] of [
        ["string", "bad"],
        ["number", 123],
        ["boolean", true],
        ["array", []],
      ] as const) {
        it(`drops ${section} and warns ${expectedEvent} for ${label}`, () => {
          const result = parseContextConfig({
            context: { active_messages: 5, [section]: value },
          });
          assert.equal(result.activeMessages, 5);
          assert.equal(result[field], undefined);
          assertSingleInvalidWarn(expectedEvent, section, value);
        });
      }

      it(`treats null ${section} as absent without crashing or warning`, () => {
        const result = parseContextConfig({ context: { [section]: null } });
        assert.equal(result[field], undefined);
        assert.equal(sectionWarnCount(), 0);
      });
    }

    it("treats null [runtime.context] as absent without crashing or warning", () => {
      const result = parseContextConfig({ context: null });
      assert.equal(result.activeMessages, undefined);
      assert.equal(sectionWarnCount(), 0);
    });
  });
});

describe("zero values preserved", () => {
  for (const [label, context, expected] of [
    ["active_messages: 0", { active_messages: 0 }, { activeMessages: 0 }],
    [
      "compress.threshold_tokens: 0",
      { compress: { threshold_tokens: 0, max_ranges: 3 } },
      { compress: { thresholdTokens: 0, maxRanges: 3 } },
    ],
    ["active_tokens: 0", { active_tokens: 0 }, { activeTokens: 0 }],
    [
      "all-zero core group together",
      { active_messages: 0, active_tokens: 0, released_percent: 0 },
      { activeMessages: 0, activeTokens: 0, releasedPercent: 0 },
    ],
  ] as const) {
    it(`accepts ${label} without warn`, () => {
      const result = parseContextConfig({ context });
      for (const [k, v] of Object.entries(expected)) {
        assert.deepEqual(result[k as keyof typeof result], v);
      }
      assert.equal(sectionWarnCount(), 0);
    });
  }
});

describe("released_percent precedence and bounds", () => {
  describe("top-level priority", () => {
    it("returns top-level value when both top-level and [dedup] are present", () => {
      const result = parseContextConfig({
        context: {
          released_percent: 10,
          dedup: { threshold_context: 50, released_percent: 20 },
        },
      });
      assert.equal(result.releasedPercent, 10);
    });

    it("returns undefined when only [dedup].released_percent is present (legacy ignored)", () => {
      const result = parseContextConfig({
        context: {
          dedup: { threshold_context: 50, released_percent: 20 },
        },
      });
      assert.equal(result.releasedPercent, undefined);
    });

    it("returns undefined when only [dedup].released_percent is present and [dedup] is otherwise invalid", () => {
      const result = parseContextConfig({
        context: {
          dedup: { threshold_context: -1, released_percent: 20 },
        },
      });
      assert.equal(result.releasedPercent, undefined);
      assert.equal(result.dedup, undefined);
    });

    it("does not log any warn when only [dedup].released_percent is present (legacy silently ignored)", () => {
      parseContextConfig({
        context: {
          dedup: { threshold_context: 50, released_percent: 20 },
        },
      });
      assert.equal(warnCount("context_config_invalid"), 0);
      assert.equal(warnCount("dedup_config_invalid"), 0);
    });
  });

  describe("bounds: 0..100 inclusive", () => {
    for (const [label, value] of [
      ["lower bound", 0],
      ["upper bound", 100],
      ["typical mid-range", 50],
    ] as const) {
      it(`accepts released_percent: ${value} (${label})`, () => {
        const result = parseContextConfig({
          context: { released_percent: value },
        });
        assert.equal(result.releasedPercent, value);
        assert.equal(warnCount("context_config_invalid"), 0);
      });
    }
  });

  describe("out-of-range / non-finite / non-numeric", () => {
    for (const [label, value] of [
      ["-1 (below 0)", -1],
      ["101 (above 100)", 101],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["string ('abc')", "abc"],
    ] as const) {
      it(`rejects released_percent: ${label}`, () => {
        const result = parseContextConfig({
          context: { released_percent: value },
        });
        assert.equal(result.releasedPercent, undefined);
        assertSingleInvalidWarn("context_config_invalid", "released_percent");
      });
    }
  });
});

describe("strict section validation", () => {
  describe("compress — both keys required", () => {
    for (const [missingKey, compress] of [
      ["threshold_tokens", { max_ranges: 3 }],
      ["max_ranges", { threshold_tokens: 1000 }],
    ] as const) {
      it(`drops compress when ${missingKey} is missing`, () => {
        const result = parseContextConfig({ context: { compress } });
        assert.equal(result.compress, undefined);
        assertSingleInvalidWarn("compress_config_invalid", missingKey);
      });
    }

    it("accepts compress with only threshold_tokens and max_ranges", () => {
      const result = parseContextConfig({
        context: { compress: { threshold_tokens: 1000, max_ranges: 3 } },
      });
      assert.deepEqual(result.compress, {
        thresholdTokens: 1000,
        maxRanges: 3,
      });
      assert.equal(warnCount("compress_config_invalid"), 0);
    });

    it("ignores active_tokens inside [runtime.context.compress]", () => {
      const result = parseContextConfig({
        context: {
          compress: { threshold_tokens: 1000, max_ranges: 3, active_tokens: 5 },
        },
      });
      assert.equal(result.activeTokens, undefined);
      assert.deepEqual(result.compress, {
        thresholdTokens: 1000,
        maxRanges: 3,
      });
      assert.equal(warnCount("context_config_invalid"), 0);
    });

    it("does not log warn when compress section is absent entirely", () => {
      const result = parseContextConfig({ context: { active_messages: 3 } });
      assert.equal(result.compress, undefined);
      assert.equal(warnCount("compress_config_invalid"), 0);
    });
  });

  describe("compress — max_ranges must be a positive integer", () => {
    for (const [label, maxRanges] of [
      ["0 (must be >= 1)", 0],
      ["-1 (negative integer)", -1],
      ["'abc' (non-numeric)", "abc"],
      ["1.5 (non-integer)", 1.5],
      ["Infinity (non-integer)", Number.POSITIVE_INFINITY],
    ] as const) {
      it(`rejects max_ranges: ${label}`, () => {
        const result = parseContextConfig({
          context: {
            compress: { threshold_tokens: 1000, max_ranges: maxRanges },
          },
        });
        assert.equal(result.compress, undefined);
        assertSingleInvalidWarn("compress_config_invalid", "max_ranges");
      });
    }

    it("accepts max_ranges: 1 (minimum positive integer)", () => {
      const result = parseContextConfig({
        context: { compress: { threshold_tokens: 1000, max_ranges: 1 } },
      });
      assert.deepEqual(result.compress, {
        thresholdTokens: 1000,
        maxRanges: 1,
      });
      assert.equal(warnCount("compress_config_invalid"), 0);
    });
  });

  describe("decompress — max_fill_percent must be integer 1..100", () => {
    for (const [label, value] of [
      ["0 (below 1)", 0],
      ["101 (above 100)", 101],
      ["3.5 (non-integer)", 3.5],
    ] as const) {
      it(`rejects max_fill_percent: ${label}`, () => {
        const result = parseContextConfig({
          context: { decompress: { max_fill_percent: value } },
        });
        assert.equal(result.decompress, undefined);
        assertSingleInvalidWarn(
          "decompress_config_invalid",
          "max_fill_percent",
        );
      });
    }

    for (const [label, value] of [
      ["lower bound", 1],
      ["upper bound", 100],
    ] as const) {
      it(`accepts max_fill_percent: ${value} (${label})`, () => {
        const result = parseContextConfig({
          context: { decompress: { max_fill_percent: value } },
        });
        assert.deepEqual(result.decompress, { maxFillPercent: value });
        assert.equal(warnCount("decompress_config_invalid"), 0);
      });
    }

    it("does not log warn when decompress section is absent entirely", () => {
      const result = parseContextConfig({ context: { active_messages: 3 } });
      assert.equal(result.decompress, undefined);
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });
  });

  describe("decompress — legacy reject_percent silently ignored", () => {
    it("returns valid decompress and ignores reject_percent (no warn)", () => {
      const result = parseContextConfig({
        context: {
          decompress: { max_fill_percent: 50, reject_percent: 30 },
        },
      });
      assert.deepEqual(result.decompress, { maxFillPercent: 50 });
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });

    it("ignores reject_percent when it is the only extra key (no warn)", () => {
      const result = parseContextConfig({
        context: { decompress: { reject_percent: 30 } },
      });
      assert.equal(result.decompress, undefined);
      assertSingleInvalidWarn("decompress_config_invalid", "max_fill_percent");
    });
  });
});

describe("nudge strict validation", () => {
  const VALID_NUDGE = {
    min_context: 1000,
    min_context_cap: 2000,
    max_context: 8000,
    max_context_cap: 12000,
    growth_context: 500,
    growth_context_cap: 1000,
  };

  it("accepts a fully valid nudge (no warn)", () => {
    const result = parseContextConfig({
      context: { nudge: VALID_NUDGE },
    });
    assert.deepEqual(result.nudge, {
      minContext: 1000,
      minContextCap: 2000,
      maxContext: 8000,
      maxContextCap: 12000,
      growthContext: 500,
      growthContextCap: 1000,
    });
    assert.equal(warnCount("nudge_config_invalid"), 0);
  });

  describe("each missing key invalidates the whole section", () => {
    for (const key of [
      "min_context",
      "min_context_cap",
      "max_context",
      "max_context_cap",
      "growth_context",
      "growth_context_cap",
    ]) {
      it(`drops nudge when ${key} is missing`, () => {
        const partial: Record<string, unknown> = { ...VALID_NUDGE };
        delete partial[key];
        const result = parseContextConfig({
          context: { nudge: partial },
        });
        assert.equal(result.nudge, undefined);
        assertSingleInvalidWarn("nudge_config_invalid", key);
      });
    }
  });

  describe("invalid threshold values", () => {
    for (const [key, value, reason] of [
      ["min_context", "abc", "non-numeric, non-percent string"],
      ["min_context", "-5%", "negative percent — invalid format"],
      ["min_context", 0, "valid format but zero not allowed"],
      ["min_context", "0%", "zero percent not allowed"],
      ["max_context", -100, "negative number"],
      ["growth_context", null, "wrong type"],
    ] as const) {
      it(`rejects ${key}: ${String(value)} (${reason})`, () => {
        const result = parseContextConfig({
          context: { nudge: { ...VALID_NUDGE, [key]: value } },
        });
        assert.equal(result.nudge, undefined);
        assertSingleInvalidWarn("nudge_config_invalid", key);
      });
    }

    it("accepts nudge thresholds as positive percentage strings", () => {
      const result = parseContextConfig({
        context: {
          nudge: {
            min_context: "10%",
            min_context_cap: 2000,
            max_context: "80%",
            max_context_cap: 12000,
            growth_context: "5%",
            growth_context_cap: 10000,
          },
        },
      });
      assert.deepEqual(result.nudge, {
        minContext: "10%",
        minContextCap: 2000,
        maxContext: "80%",
        maxContextCap: 12000,
        growthContext: "5%",
        growthContextCap: 10000,
      });
      assert.equal(warnCount("nudge_config_invalid"), 0);
    });
  });

  describe("invalid cap values", () => {
    for (const [key, label, bad] of [
      ["min_context_cap", "'abc' (string for cap)", "abc"],
      ["growth_context_cap", "-1 (invalid cap)", -1],
      ["growth_context_cap", "NaN (invalid cap)", Number.NaN],
      [
        "growth_context_cap",
        "Infinity (invalid cap)",
        Number.POSITIVE_INFINITY,
      ],
      ["max_context_cap", "-1 (negative cap)", -1],
      ["max_context_cap", "NaN (non-finite cap)", Number.NaN],
      [
        "max_context_cap",
        "Infinity (non-finite cap)",
        Number.POSITIVE_INFINITY,
      ],
    ] as const) {
      it(`rejects ${key}: ${label}`, () => {
        const result = parseContextConfig({
          context: { nudge: { ...VALID_NUDGE, [key]: bad } },
        });
        assert.equal(result.nudge, undefined);
        assertSingleInvalidWarn("nudge_config_invalid", key);
      });
    }

    it("accepts min_context_cap: 0 (zero is allowed for caps)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, min_context_cap: 0 } },
      });
      assert.deepEqual(result.nudge, {
        minContext: 1000,
        minContextCap: 0,
        maxContext: 8000,
        maxContextCap: 12000,
        growthContext: 500,
        growthContextCap: 1000,
      });
      assert.equal(warnCount("nudge_config_invalid"), 0);
    });

    it("accepts growth_context_cap: 0 (zero is allowed for caps)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, growth_context_cap: 0 } },
      });
      assert.equal(result.nudge?.growthContextCap, 0);
      assert.equal(warnCount("nudge_config_invalid"), 0);
    });

    it("does not fall back to the removed growth_tokens key", () => {
      const { growth_context: _removed, ...withoutGrowth } = VALID_NUDGE;
      const result = parseContextConfig({
        context: { nudge: { ...withoutGrowth, growth_tokens: 500 } },
      });
      assert.equal(result.nudge, undefined, "the old key drives nothing");
      assertSingleInvalidWarn("nudge_config_invalid", "growth_context");
    });
  });

  it("does not log warn when nudge section is absent entirely", () => {
    const result = parseContextConfig({
      context: { active_messages: 3 },
    });
    assert.equal(result.nudge, undefined);
    assert.equal(warnCount("nudge_config_invalid"), 0);
  });
});

describe("unknown keys ignored", () => {
  it("ignores unknown top-level key in [runtime.context]", () => {
    const result = parseContextConfig({
      context: {
        active_messages: 3,
        future_field: "ignored",
        legacy_key: 42,
      },
    });
    assert.equal(result.activeMessages, 3);
    assert.equal(warnCount("context_config_invalid"), 0);
  });

  it("never maps an unknown budget key to the active fields", () => {
    const result = parseContextConfig({
      context: {
        active_messages: 3,
        legacy_token_budget: 20000,
        compress: { threshold_tokens: 1000, max_ranges: 3, legacy_budget: 5 },
      },
    });
    assert.equal(result.activeMessages, 3);
    assert.equal(result.activeTokens, undefined);
    assert.deepEqual(result.compress, {
      thresholdTokens: 1000,
      maxRanges: 3,
    });
    assert.equal(warnCount("context_config_invalid"), 0);
    assert.equal(warnCount("compress_config_invalid"), 0);
  });

  for (const [section, field, warnEvent, input, expected] of [
    [
      "dedup",
      "dedup",
      "dedup_config_invalid",
      {
        min_messages: 20,
        threshold_context: 50,
        protected_tools: ["webfetch"],
        threshold_tokens_old: 100,
        future_field: true,
      },
      { minMessages: 20, thresholdContext: 50, protectedTools: ["webfetch"] },
    ],
    [
      "purge_errors",
      "purgeErrors",
      "purge_errors_config_invalid",
      {
        min_messages: 20,
        threshold_context: 50,
        protected_tools: ["webfetch"],
        legacy_active_messages: 5,
      },
      { minMessages: 20, thresholdContext: 50, protectedTools: ["webfetch"] },
    ],
    [
      "compress",
      "compress",
      "compress_config_invalid",
      {
        threshold_tokens: 1000,
        max_ranges: 3,
        legacy_max_messages: 10,
      },
      { thresholdTokens: 1000, maxRanges: 3 },
    ],
    [
      "decompress",
      "decompress",
      "decompress_config_invalid",
      {
        max_fill_percent: 50,
        legacy_reject_percent: 30,
      },
      { maxFillPercent: 50 },
    ],
    [
      "nudge",
      "nudge",
      "nudge_config_invalid",
      {
        min_context: 1000,
        min_context_cap: 2000,
        max_context: 8000,
        max_context_cap: 12000,
        growth_context: 500,
        growth_context_cap: 1000,
        legacy_min_messages: 5,
      },
      {
        minContext: 1000,
        minContextCap: 2000,
        maxContext: 8000,
        maxContextCap: 12000,
        growthContext: 500,
        growthContextCap: 1000,
      },
    ],
  ] as const) {
    it(`ignores unknown key in [runtime.context.${section}]`, () => {
      const result = parseContextConfig({ context: { [section]: input } });
      assert.deepEqual(result[field], expected);
      assert.equal(warnCount(warnEvent), 0);
    });
  }

  it("does not log any warn for a fully-unknown config tree", () => {
    const result = parseContextConfig({
      context: {
        future_field: "ignored",
        some_other_field: 42,
      },
    });
    assert.equal(result.activeMessages, undefined);
    assert.equal(result.releasedPercent, undefined);
    assert.equal(result.dedup, undefined);
    assert.equal(result.purgeErrors, undefined);
    assert.equal(result.nudge, undefined);
    assert.equal(result.compress, undefined);
    assert.equal(result.decompress, undefined);
    assert.equal(sectionWarnCount(), 0);
  });
});

describe("removed key migration warns", () => {
  it("warns for the root old key and leaves activeMessages undefined", () => {
    const result = parseContextConfig({
      context: { protected_messages: 20 },
    });
    assert.equal(result.activeMessages, undefined);
    assert.equal(result.activeTokens, undefined);

    const warns = warnsOf("context_config_key_removed");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "protected_messages");
    assert.equal(warns[0].from, "[runtime.context].protected_messages");
    assert.equal(warns[0].to, "[runtime.context].active_messages");
    assert.equal(warnCount("context_config_invalid"), 0);
  });

  it("warns for the compress old key and leaves activeTokens undefined", () => {
    const result = parseContextConfig({
      context: {
        compress: {
          threshold_tokens: 1000,
          max_ranges: 3,
          protected_tokens: 20000,
        },
      },
    });
    assert.deepEqual(result.compress, {
      thresholdTokens: 1000,
      maxRanges: 3,
    });
    assert.equal(result.activeTokens, undefined);

    const warns = warnsOf("context_config_key_removed");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "protected_tokens");
    assert.equal(warns[0].from, "[runtime.context.compress].protected_tokens");
    assert.equal(warns[0].to, "[runtime.context].active_tokens");
    assert.equal(warnCount("compress_config_invalid"), 0);
  });

  it("uses the new keys when old and new are both present", () => {
    const result = parseContextConfig({
      context: {
        protected_messages: 5,
        active_messages: 20,
        active_tokens: 20000,
        compress: {
          threshold_tokens: 1000,
          max_ranges: 3,
          protected_tokens: 1,
        },
      },
    });
    assert.equal(result.activeMessages, 20);
    assert.equal(result.activeTokens, 20000);

    const warns = warnsOf("context_config_key_removed");
    assert.equal(warns.length, 2);
    assert.deepEqual(
      warns.map((w) => w.key),
      ["protected_messages", "protected_tokens"],
    );
    assert.equal(warnCount("context_config_invalid"), 0);
    assert.equal(warnCount("compress_config_invalid"), 0);
  });

  it("reports both removed keys with a complete guidance pair", () => {
    const result = parseContextConfig({
      context: {
        protected_messages: 20,
        compress: {
          threshold_tokens: 1000,
          max_ranges: 3,
          protected_tokens: 20000,
        },
      },
    });
    assert.equal(result.activeMessages, undefined);
    assert.equal(result.activeTokens, undefined);

    const warns = warnsOf("context_config_key_removed");
    assert.equal(warns.length, 2);
    assert.deepEqual(
      warns.map((w) => [w.key, w.from, w.to]),
      [
        [
          "protected_messages",
          "[runtime.context].protected_messages",
          "[runtime.context].active_messages",
        ],
        [
          "protected_tokens",
          "[runtime.context.compress].protected_tokens",
          "[runtime.context].active_tokens",
        ],
      ],
    );
  });

  it("keeps the new key fail-closed while the old key still warns", () => {
    const result = parseContextConfig({
      context: { protected_messages: 5, active_messages: "abc" },
    });
    assert.equal(result.activeMessages, undefined);
    assert.equal(result.activeTokens, undefined);
    assert.equal(result.releasedPercent, undefined);

    assert.equal(warnCount("context_config_key_removed"), 1);
    assertSingleInvalidWarn("context_config_invalid", "active_messages");
  });

  it("logs no migration warn when only the new keys are present", () => {
    const result = parseContextConfig({
      context: {
        active_messages: 20,
        active_tokens: 20000,
        compress: { threshold_tokens: 1000, max_ranges: 3 },
      },
    });
    assert.equal(result.activeMessages, 20);
    assert.equal(result.activeTokens, 20000);
    assert.equal(warnCount("context_config_key_removed"), 0);
  });
});

describe("parseContextConfig — fully valid config", () => {
  it("returns all sub-sections and no warns for a complete config", () => {
    const result = parseContextConfig({
      context: {
        active_messages: 3,
        released_percent: 10,
        dedup: {
          min_messages: 20,
          threshold_context: 50,
          protected_tools: ["webfetch"],
        },
        purge_errors: {
          min_messages: 20,
          threshold_context: 60,
          protected_tools: ["tool1"],
        },
        nudge: {
          min_context: 1000,
          min_context_cap: 2000,
          max_context: 8000,
          max_context_cap: 12000,
          growth_context: 500,
          growth_context_cap: 1000,
        },
        compress: {
          threshold_tokens: 1000,
          max_ranges: 3,
        },
        decompress: { max_fill_percent: 50 },
      },
    });
    assert.equal(result.activeMessages, 3);
    assert.equal(result.releasedPercent, 10);
    assert.deepEqual(result.dedup, {
      minMessages: 20,
      thresholdContext: 50,
      protectedTools: ["webfetch"],
    });
    assert.deepEqual(result.purgeErrors, {
      minMessages: 20,
      thresholdContext: 60,
      protectedTools: ["tool1"],
    });
    assert.deepEqual(result.nudge, {
      minContext: 1000,
      minContextCap: 2000,
      maxContext: 8000,
      maxContextCap: 12000,
      growthContext: 500,
      growthContextCap: 1000,
    });
    assert.deepEqual(result.compress, {
      thresholdTokens: 1000,
      maxRanges: 3,
    });
    assert.deepEqual(result.decompress, { maxFillPercent: 50 });
    assert.equal(sectionWarnCount(), 0, "valid config must not log any warn");
  });
});

describe("parseAgentModes", () => {
  it("parses explicit primary and subagent entries into the mode map", () => {
    const result = parseAgentModes({
      agents: {
        dolphin: { tier: "whale", color: "#fff", mode: "primary" },
        mola: { mode: "primary" },
        beaver: { mode: "subagent" },
        lynx: { mode: "subagent" },
      },
    });
    assert.deepEqual(result, {
      dolphin: "primary",
      mola: "primary",
      beaver: "subagent",
      lynx: "subagent",
    });
    assert.equal(warnCount("agent_mode_invalid"), 0);
  });

  for (const [label, entry, expectedValue] of [
    ["a missing mode", { tier: "whale", color: "#fff" }, undefined],
    ["an invalid mode value (e.g. primar)", { mode: "primar" }, "primar"],
    ["a non-string mode value", { mode: 42 }, 42],
  ] as const) {
    it(`skips an agent with ${label} and logs one warn`, () => {
      const result = parseAgentModes({
        agents: {
          dolphin: entry,
          beaver: { mode: "subagent" },
        },
      });
      assert.deepEqual(result, { beaver: "subagent" });
      assertSingleInvalidWarn("agent_mode_invalid", "dolphin", expectedValue);
    });
  }

  it("all agents missing mode → empty primary set (empty map, no crash)", () => {
    const result = parseAgentModes({
      agents: {
        dolphin: { tier: "whale" },
        mola: { tier: "whale" },
      },
    });
    assert.deepEqual(result, {});
    assert.equal(Object.keys(result).length, 0);
  });

  it("absent or null rawConfig / agents table → empty map with no warn", () => {
    assert.deepEqual(parseAgentModes(null), {});
    assert.deepEqual(parseAgentModes({}), {});
    assert.equal(warnCount("agent_mode_invalid"), 0);
  });

  it("ignores non-object agent entries silently", () => {
    const result = parseAgentModes({
      agents: {
        dolphin: "string-entry",
        beaver: null,
        lynx: { mode: "subagent" },
      },
    });
    assert.deepEqual(result, { lynx: "subagent" });
    assert.equal(warnCount("agent_mode_invalid"), 0);
  });
});

describe("parseAgentPermissions", () => {
  it("maps permissions.deny verbs into sorted denied tool lists", () => {
    const result = parseAgentPermissions({
      agents: {
        dolphin: {
          permissions: {
            deny: ["websearch", "fetch"],
            skills: { "beaver-*": "deny" },
          },
        },
        mola: { permissions: {} },
      },
    });
    assert.deepEqual(result, { dolphin: ["fetch", "websearch"] });
  });

  it("does not treat skills or rules as tool-level denies", () => {
    const result = parseAgentPermissions({
      agents: {
        mola: {
          permissions: {
            skills: { "*": "deny" },
            rules: [
              { action: "shell", resource: "rm *", effect: "deny" },
              { action: "edit", resource: "*", effect: "deny" },
            ],
          },
        },
        lynx: {
          permissions: {
            deny: ["edit", "subagent"],
            rules: [{ action: "shell", resource: "rm *", effect: "deny" }],
          },
        },
      },
    });
    assert.deepEqual(result, { lynx: ["edit", "subagent"] });
  });

  it("omits agents with no permissions table (empty deny set)", () => {
    const result = parseAgentPermissions({
      agents: { dolphin: { tier: "whale" }, mola: { permissions: {} } },
    });
    assert.deepEqual(result, {});
  });

  it("returns an empty map for a null, absent, or non-object agents table", () => {
    assert.deepEqual(parseAgentPermissions(null), {});
    assert.deepEqual(parseAgentPermissions({}), {});
    assert.deepEqual(parseAgentPermissions({ agents: "nope" }), {});
    assert.deepEqual(parseAgentPermissions({ agents: null }), {});
    assert.deepEqual(parseAgentPermissions({ agents: ["dolphin"] }), {});
  });

  it("skips non-object agent entries silently", () => {
    const result = parseAgentPermissions({
      agents: {
        dolphin: "string-entry",
        beaver: null,
        lynx: { permissions: { deny: ["subagent"] } },
      },
    });
    assert.deepEqual(result, { lynx: ["subagent"] });
  });
});

describe("parseAgentColors", () => {
  it("parses explicit #RRGGBB colors into the name→hex map", () => {
    const result = parseAgentColors({
      agents: {
        dolphin: { color: "#66CCFF" },
        mola: { color: "#FFA500" },
        beaver: { color: "#39C5BB" },
        lynx: { color: "#FFE211" },
        eagle: { color: "#961E32" },
        spider: { mode: "subagent" },
      },
    });
    assert.deepEqual(result, {
      dolphin: "#66CCFF",
      mola: "#FFA500",
      beaver: "#39C5BB",
      lynx: "#FFE211",
      eagle: "#961E32",
    });
    assert.equal(warnCount("agent_color_invalid"), 0);
  });

  it("accepts and normalizes lowercase and #RGB shorthand hex", () => {
    const result = parseAgentColors({
      agents: {
        dolphin: { color: "#66ccff" },
        mola: { color: "#fA5" },
      },
    });
    assert.deepEqual(result, {
      dolphin: "#66CCFF",
      mola: "#FFAA55",
    });
    assert.equal(warnCount("agent_color_invalid"), 0);
  });

  it("omits an agent with a missing or null color silently (no warn)", () => {
    const result = parseAgentColors({
      agents: {
        dolphin: { mode: "primary" },
        spider: { color: null },
        mola: { color: "#FFA500" },
      },
    });
    assert.deepEqual(result, { mola: "#FFA500" });
    assert.equal(warnCount("agent_color_invalid"), 0);
  });

  it("omits an agent with a malformed color and logs one warn", () => {
    const result = parseAgentColors({
      agents: {
        dolphin: { color: "red" },
        mola: { color: "#12" },
        beaver: { color: "123456" },
        lynx: { color: "#66CCFF" },
      },
    });
    assert.deepEqual(result, { lynx: "#66CCFF" });
    const warns = warnsOf("agent_color_invalid");
    assert.equal(warns.length, 3, "one warn per malformed agent");
    assert.deepEqual(warns.map((w) => w.key).sort(), [
      "beaver",
      "dolphin",
      "mola",
    ]);
  });

  it("omits agents with non-string or object color entries and logs one warn each", () => {
    const result = parseAgentColors({
      agents: {
        dolphin: { color: 123456 },
        beaver: { color: {} },
        lynx: { color: "#66CCFF" },
      },
    });
    assert.deepEqual(result, { lynx: "#66CCFF" });
    const warns = warnsOf("agent_color_invalid");
    assert.equal(warns.length, 2);
    assert.deepEqual(warns.map((w) => w.key).sort(), ["beaver", "dolphin"]);
  });

  it("returns an empty map for a null, absent, or non-object agents table", () => {
    assert.deepEqual(parseAgentColors(null), {});
    assert.deepEqual(parseAgentColors({}), {});
    assert.deepEqual(parseAgentColors({ agents: "nope" }), {});
    assert.deepEqual(parseAgentColors({ agents: null }), {});
    assert.deepEqual(parseAgentColors({ agents: ["dolphin"] }), {});
    assert.equal(warnCount("agent_color_invalid"), 0);
  });

  it("skips non-object agent entries silently (no warn)", () => {
    const result = parseAgentColors({
      agents: {
        dolphin: "string-entry",
        beaver: null,
        lynx: { color: "#FFE211" },
      },
    });
    assert.deepEqual(result, { lynx: "#FFE211" });
    assert.equal(warnCount("agent_color_invalid"), 0);
  });
});

describe("parseAskConfig", () => {
  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseAskConfig({}), undefined);
    assert.equal(parseAskConfig({ ask: null }), undefined);
    assert.equal(warnCount("ask_config_invalid"), 0);
  });

  for (const [label, ask] of [
    ["string", "300"],
    ["array", [1, 2]],
  ] as const) {
    it(`invalidates the whole section for a non-object ask value (${label})`, () => {
      assert.equal(parseAskConfig({ ask }), undefined);
      assertSingleInvalidWarn("ask_config_invalid", "ask");
    });
  }

  it("invalidates the section for an unknown key", () => {
    assert.equal(parseAskConfig({ ask: { timeout: 60, typo: 1 } }), undefined);
    assertSingleInvalidWarn("ask_config_invalid", "typo");
  });

  for (const [label, timeout] of [
    ["string ('60')", "60"],
    ["zero", 0],
    ["negative", -5],
    ["Infinity", Number.POSITIVE_INFINITY],
  ] as const) {
    it(`rejects invalid timeout: ${label}`, () => {
      assert.equal(parseAskConfig({ ask: { timeout } }), undefined);
      assertSingleInvalidWarn("ask_config_invalid", "timeout", timeout);
    });
  }

  it("yields an undefined timeoutSeconds when the key is absent", () => {
    const result = parseAskConfig({ ask: {} });
    assert.deepEqual(result, { timeoutSeconds: undefined });
    assert.equal(warnCount("ask_config_invalid"), 0);
  });

  for (const timeout of [300, 0.5] as const) {
    it(`accepts a positive finite timeout (${timeout})`, () => {
      assert.deepEqual(parseAskConfig({ ask: { timeout } }), {
        timeoutSeconds: timeout,
      });
      assert.equal(warnCount("ask_config_invalid"), 0);
    });
  }
});

describe("parseSubagentConfig", () => {
  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseSubagentConfig({}), undefined);
    assert.equal(parseSubagentConfig({ subagent: null }), undefined);
    assert.equal(warnCount("subagent_config_invalid"), 0);
  });

  for (const [label, subagent] of [
    ["string", "1800"],
    ["array", [1800]],
  ] as const) {
    it(`invalidates the whole section for a non-object subagent value (${label})`, () => {
      assert.equal(parseSubagentConfig({ subagent }), undefined);
      assertSingleInvalidWarn("subagent_config_invalid", "subagent");
    });
  }

  it("invalidates the section for an unknown key", () => {
    assert.equal(
      parseSubagentConfig({ subagent: { timeout: 1800, typo: 1 } }),
      undefined,
    );
    assertSingleInvalidWarn("subagent_config_invalid", "typo");
  });

  for (const [label, timeout] of [
    ["string ('1800')", "1800"],
    ["zero", 0],
    ["negative", -5],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["above timer limit (2147483.648)", 2147483.648],
  ] as const) {
    it(`rejects invalid timeout: ${label}`, () => {
      assert.equal(parseSubagentConfig({ subagent: { timeout } }), undefined);
      assertSingleInvalidWarn("subagent_config_invalid", "timeout", timeout);
    });
  }

  it("yields an undefined timeoutSeconds when the key is absent", () => {
    const result = parseSubagentConfig({ subagent: {} });
    assert.deepEqual(result, { timeoutSeconds: undefined });
    assert.equal(warnCount("subagent_config_invalid"), 0);
  });

  for (const [label, timeout] of [
    ["positive integer", 1800],
    ["fractional seconds", 0.5],
    ["largest timer-safe timeout", 2147483.647],
  ] as const) {
    it(`accepts timeout ${timeout} (${label})`, () => {
      assert.deepEqual(parseSubagentConfig({ subagent: { timeout } }), {
        timeoutSeconds: timeout,
      });
      assert.equal(warnCount("subagent_config_invalid"), 0);
    });
  }
});

describe("parseContinuationConfig", () => {
  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseContinuationConfig({}), undefined);
    assert.equal(parseContinuationConfig({ continuation: null }), undefined);
    assert.equal(warnCount("continuation_config_invalid"), 0);
  });

  for (const [label, continuation] of [
    ["string", "3"],
    ["array", [1, 2]],
  ] as const) {
    it(`invalidates the whole section for a non-object value (${label})`, () => {
      assert.equal(parseContinuationConfig({ continuation }), undefined);
      assertSingleInvalidWarn("continuation_config_invalid", "continuation");
    });
  }

  for (const [key, value] of [
    ["typo", 1],
    ["max_reminders", 5],
  ] as const) {
    it(`invalidates the section for unknown key ${key}`, () => {
      assert.equal(
        parseContinuationConfig({
          continuation: { max_wakes: 3, [key]: value },
        }),
        undefined,
      );
      assertSingleInvalidWarn("continuation_config_invalid", key);
    });
  }

  for (const [label, maxWakes] of [
    ["string ('3')", "3"],
    ["zero", 0],
    ["negative", -5],
    ["non-integer (2.5)", 2.5],
  ] as const) {
    it(`rejects invalid max_wakes: ${label}`, () => {
      assert.equal(
        parseContinuationConfig({ continuation: { max_wakes: maxWakes } }),
        undefined,
      );
      assertSingleInvalidWarn(
        "continuation_config_invalid",
        "max_wakes",
        maxWakes,
      );
    });
  }

  it("rejects a present section whose max_wakes key is absent", () => {
    assert.equal(parseContinuationConfig({ continuation: {} }), undefined);
    assertSingleInvalidWarn("continuation_config_invalid", "max_wakes");
  });

  for (const maxWakes of [3, 1] as const) {
    it(`accepts positive integer max_wakes: ${maxWakes}`, () => {
      assert.deepEqual(
        parseContinuationConfig({ continuation: { max_wakes: maxWakes } }),
        { maxWakes },
      );
      assert.equal(warnCount("continuation_config_invalid"), 0);
    });
  }
});

describe("parseAutoDebugConfig", () => {
  const valid = { max_wakes: 3 };

  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseAutoDebugConfig({}), undefined);
    assert.equal(parseAutoDebugConfig({ autodebug: null }), undefined);
    assert.equal(warnCount("autodebug_config_invalid"), 0);
  });

  for (const [label, autodebug] of [
    ["string", "3"],
    ["array", [1, 2]],
  ] as const) {
    it(`invalidates the whole section for a non-object value (${label})`, () => {
      assert.equal(parseAutoDebugConfig({ autodebug }), undefined);
      assertSingleInvalidWarn("autodebug_config_invalid", "autodebug");
    });
  }

  for (const [key, value] of [
    ["typo", 1],
    ["verify_timeout_ms", 0],
    ["summary_tail_lines", 40],
  ] as const) {
    it(`invalidates the section for unknown key ${key}`, () => {
      assert.equal(
        parseAutoDebugConfig({ autodebug: { ...valid, [key]: value } }),
        undefined,
      );
      assertSingleInvalidWarn("autodebug_config_invalid", key);
    });
  }

  it("rejects a section whose max_wakes key is absent", () => {
    assert.equal(parseAutoDebugConfig({ autodebug: {} }), undefined);
    assertSingleInvalidWarn("autodebug_config_invalid", "max_wakes");
  });

  for (const [label, maxWakes] of [
    ["string ('3')", "3"],
    ["zero", 0],
    ["negative", -5],
    ["non-integer (2.5)", 2.5],
  ] as const) {
    it(`rejects invalid max_wakes: ${label}`, () => {
      assert.equal(
        parseAutoDebugConfig({ autodebug: { ...valid, max_wakes: maxWakes } }),
        undefined,
      );
      assertSingleInvalidWarn(
        "autodebug_config_invalid",
        "max_wakes",
        maxWakes,
      );
    });
  }

  it("accepts a fully-specified section", () => {
    assert.deepEqual(parseAutoDebugConfig({ autodebug: valid }), {
      maxWakes: 3,
    });
    assert.equal(warnCount("autodebug_config_invalid"), 0);
  });
});

describe("parseLimits", () => {
  for (const [label, cfg] of [
    ["empty config", {}],
    ["missing validation section", { runtime: {} }],
  ] as const) {
    it(`returns undefined fields for ${label}`, () => {
      const result = parseLimits(cfg);
      assert.equal(result.contextWordLimit, undefined);
      assert.equal(result.promptWordLimit, undefined);
    });
  }

  it("returns valid number values when present", () => {
    const result = parseLimits({
      validation: { context_word_limit: 100, prompt_word_limit: 300 },
    });
    assert.equal(result.contextWordLimit, 100);
    assert.equal(result.promptWordLimit, 300);
  });

  for (const [label, validation, expected] of [
    [
      "only context_word_limit",
      { context_word_limit: 150 },
      { contextWordLimit: 150, promptWordLimit: undefined },
    ],
    [
      "only prompt_word_limit",
      { prompt_word_limit: 800 },
      { contextWordLimit: undefined, promptWordLimit: 800 },
    ],
  ] as const) {
    it(`returns undefined for omitted field (partial — ${label})`, () => {
      const result = parseLimits({ validation });
      assert.equal(result.contextWordLimit, expected.contextWordLimit);
      assert.equal(result.promptWordLimit, expected.promptWordLimit);
    });
  }

  for (const [label, validation, expectedKey, expectedValue] of [
    [
      "string value",
      { context_word_limit: "abc" },
      "context_word_limit",
      "abc",
    ],
    [
      "NaN",
      { context_word_limit: Number.NaN },
      "context_word_limit",
      undefined,
    ],
    [
      "Infinity",
      { prompt_word_limit: Number.POSITIVE_INFINITY },
      "prompt_word_limit",
      undefined,
    ],
    [
      "0 word limits (must be > 0)",
      { context_word_limit: 0, prompt_word_limit: 0 },
      "context_word_limit",
      0,
    ],
    [
      "negative word limits",
      { context_word_limit: -1, prompt_word_limit: -300 },
      "context_word_limit",
      -1,
    ],
  ] as const) {
    it(`drops the whole section with one warn for ${label}`, () => {
      const result = parseLimits({ validation });
      assert.equal(result.contextWordLimit, undefined);
      assert.equal(result.promptWordLimit, undefined);
      assertSingleInvalidWarn(
        "validation_config_invalid",
        expectedKey,
        expectedValue,
      );
    });
  }

  it("does NOT log a warning when validation section is absent", () => {
    parseLimits({});
    assert.equal(warnCount("validation_config_invalid"), 0);
  });

  it("invokes custom onInvalid without touching logger when provided", () => {
    _resetForTesting();
    const invalid: Array<[string, unknown]> = [];
    const result = parseLimits(
      { validation: { context_word_limit: -1 } },
      (key, value) => invalid.push([key, value]),
    );
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);
    assert.deepEqual(invalid, [["context_word_limit", -1]]);
    assert.equal(warnCount("validation_config_invalid"), 0);
  });

  for (const [label, validation] of [
    ["string", "bad"],
    ["number", 123],
    ["boolean", true],
    ["array", [100, 200]],
  ] as const) {
    it(`drops section and warns for non-object validation (${label})`, () => {
      const result = parseLimits({ validation });
      assert.equal(result.contextWordLimit, undefined);
      assert.equal(result.promptWordLimit, undefined);
      assertSingleInvalidWarn(
        "validation_config_invalid",
        "validation",
        validation,
      );
    });

    it(`invokes custom onInvalid for non-object validation (${label})`, () => {
      const invalid: Array<[string, unknown]> = [];
      const result = parseLimits({ validation }, (key, value) =>
        invalid.push([key, value]),
      );
      assert.equal(result.contextWordLimit, undefined);
      assert.equal(result.promptWordLimit, undefined);
      assert.deepEqual(invalid, [["validation", validation]]);
      assert.equal(warnCount("validation_config_invalid"), 0);
    });
  }
});

describe("initPluginLogger", () => {
  it("passes valid values to initLogger (no warnings)", () => {
    _resetForTesting();
    initPluginLogger(
      {
        logging: {
          max_file_size_mb: 10,
          max_backups: 5,
          retention_days: 30,
        },
      },
      "opencode",
    );
    assert.equal(warnCount("logging_config_invalid"), 0);
  });

  for (const [key, label, value] of [
    ["max_file_size_mb", "string", "abc"],
    ["max_file_size_mb", "NaN", Number.NaN],
    ["max_file_size_mb", "0 (must be > 0)", 0],
    ["max_file_size_mb", "-5 (negative, must be > 0)", -5],
    ["max_backups", "Infinity", Number.POSITIVE_INFINITY],
    ["max_backups", "-1 (negative, must be >= 0)", -1],
    ["retention_days", "string", "7"],
    ["retention_days", "0 (must be > 0)", 0],
    ["retention_days", "-30 (negative, must be > 0)", -30],
  ] as const) {
    it(`logs warn and drops section for ${key} = ${label}`, () => {
      _resetForTesting();
      initPluginLogger({ logging: { [key]: value } }, "opencode");
      const warns = warnsOf("logging_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, key);
      if (Number.isNaN(value)) {
        assert.ok(Number.isNaN(warns[0].value));
      } else {
        assert.equal(warns[0].value, value);
      }
    });
  }

  it("does not log warnings when logging section is absent", () => {
    _resetForTesting();
    initPluginLogger({}, "opencode");
    assert.equal(warnCount("logging_config_invalid"), 0);
  });

  it("accepts max_backups = 0 as valid (no warn)", () => {
    _resetForTesting();
    initPluginLogger({ logging: { max_backups: 0 } }, "opencode");
    assert.equal(warnCount("logging_config_invalid"), 0);
  });

  for (const [label, logging] of [
    ["string", "bad"],
    ["number", 123],
    ["boolean", true],
    ["array", [10, 5]],
  ] as const) {
    it(`warns logging_config_invalid and falls back to initLogger(host) for non-object logging (${label})`, () => {
      _resetForTesting();
      initPluginLogger({ logging }, "opencode");
      assertSingleInvalidWarn("logging_config_invalid", "logging", logging);
      log.info({ hook: "test", event: "after_fallback" });
      const infoEntries = _getBufferForTesting().filter(
        (entry) => entry.event === "after_fallback",
      );
      assert.equal(infoEntries.length, 1);
      assert.equal(infoEntries[0].host, "opencode");
    });
  }
});

describe("parseFetchConfig", () => {
  const valid = {
    timeout: 30,
    max_timeout: 300,
    max_response_mb: 5,
    max_redirects: 10,
  };

  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseFetchConfig({}), undefined);
    assert.equal(parseFetchConfig({ fetch: null }), undefined);
    assert.equal(warnCount("fetch_config_invalid"), 0);
  });

  for (const [label, fetch] of [
    ["string", "30"],
    ["number", 30],
    ["boolean", true],
    ["array", [30, 300]],
  ] as const) {
    it(`invalidates the whole section for a non-object fetch value (${label})`, () => {
      assert.equal(parseFetchConfig({ fetch }), undefined);
      assertSingleInvalidWarn("fetch_config_invalid", "fetch", fetch);
    });
  }

  for (const key of [
    "timeout",
    "max_timeout",
    "max_response_mb",
    "max_redirects",
  ] as const) {
    it(`rejects a section missing required key ${key}`, () => {
      const partial = { ...valid };
      delete partial[key];
      assert.equal(parseFetchConfig({ fetch: partial }), undefined);
      assertSingleInvalidWarn("fetch_config_invalid", key);
    });
  }

  for (const [key, value] of [
    ["typo", 1],
    ["user_agent", "custom"],
  ] as const) {
    it(`invalidates the section for unknown key ${key}`, () => {
      assert.equal(
        parseFetchConfig({ fetch: { ...valid, [key]: value } }),
        undefined,
      );
      assertSingleInvalidWarn("fetch_config_invalid", key);
    });
  }

  for (const [key, label, value] of [
    ["timeout", "string ('30')", "30"],
    ["timeout", "zero", 0],
    ["timeout", "negative", -1],
    ["timeout", "NaN", Number.NaN],
    ["timeout", "Infinity", Number.POSITIVE_INFINITY],
    ["max_timeout", "string ('300')", "300"],
    ["max_timeout", "zero", 0],
    ["max_timeout", "negative", -10],
    ["max_timeout", "Infinity", Number.POSITIVE_INFINITY],
    ["max_response_mb", "string ('5')", "5"],
    ["max_response_mb", "zero", 0],
    ["max_response_mb", "negative", -2],
    ["max_response_mb", "Infinity", Number.POSITIVE_INFINITY],
    ["max_redirects", "string ('10')", "10"],
    ["max_redirects", "negative", -1],
    ["max_redirects", "non-integer (2.5)", 2.5],
    ["max_redirects", "Infinity", Number.POSITIVE_INFINITY],
  ] as const) {
    it(`rejects invalid ${key}: ${label}`, () => {
      assert.equal(
        parseFetchConfig({ fetch: { ...valid, [key]: value } }),
        undefined,
      );
      const warns = warnsOf("fetch_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, key);
    });
  }

  it("rejects timeout greater than max_timeout", () => {
    assert.equal(
      parseFetchConfig({ fetch: { ...valid, timeout: 301, max_timeout: 300 } }),
      undefined,
    );
    assertSingleInvalidWarn("fetch_config_invalid", "timeout", 301);
  });

  it("rejects timeout above 32-bit timer limit even when timeout <= max_timeout", () => {
    assert.equal(
      parseFetchConfig({
        fetch: { ...valid, timeout: 2147483.648, max_timeout: 2147483.648 },
      }),
      undefined,
    );
    assertSingleInvalidWarn("fetch_config_invalid", "timeout", 2147483.648);
  });

  it("rejects max_timeout above 32-bit timer limit and attributes it to max_timeout", () => {
    assert.equal(
      parseFetchConfig({
        fetch: { ...valid, max_timeout: 2147483.648 },
      }),
      undefined,
    );
    assertSingleInvalidWarn("fetch_config_invalid", "max_timeout", 2147483.648);
  });

  it("accepts largest timer-safe timeout and max_timeout (2147483.647)", () => {
    assert.deepEqual(
      parseFetchConfig({
        fetch: { ...valid, timeout: 2147483.647, max_timeout: 2147483.647 },
      }),
      {
        timeoutSeconds: 2147483.647,
        maxTimeoutSeconds: 2147483.647,
        maxResponseBytes: 5_242_880,
        maxRedirects: 10,
      },
    );
    assert.equal(warnCount("fetch_config_invalid"), 0);
  });

  it("accepts a valid fetch section and converts max_response_mb to bytes", () => {
    assert.deepEqual(parseFetchConfig({ fetch: valid }), {
      timeoutSeconds: 30,
      maxTimeoutSeconds: 300,
      maxResponseBytes: 5_242_880,
      maxRedirects: 10,
    });
    assert.equal(warnCount("fetch_config_invalid"), 0);
  });

  it("accepts boundary values (timeout === max_timeout, fractional values, max_redirects = 0)", () => {
    assert.deepEqual(
      parseFetchConfig({
        fetch: {
          timeout: 1.5,
          max_timeout: 1.5,
          max_response_mb: 0.5,
          max_redirects: 0,
        },
      }),
      {
        timeoutSeconds: 1.5,
        maxTimeoutSeconds: 1.5,
        maxResponseBytes: 524_288,
        maxRedirects: 0,
      },
    );
    assert.equal(warnCount("fetch_config_invalid"), 0);
  });

  it("carries fetchConfig through parseCommonConfig", () => {
    const common = parseCommonConfig({ fetch: valid }, {});
    assert.deepEqual(common.fetchConfig, {
      timeoutSeconds: 30,
      maxTimeoutSeconds: 300,
      maxResponseBytes: 5_242_880,
      maxRedirects: 10,
    });
    assert.equal(parseCommonConfig({}, {}).fetchConfig, undefined);
  });
});
