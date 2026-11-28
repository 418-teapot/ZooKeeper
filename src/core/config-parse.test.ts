/**
 * Tests for the config parse helpers in `src/core/config-parse.ts`.
 *
 * Covers the six C11-* contracts from the semantic-equivalence
 * checklist audit (2026-08-17):
 *
 *  - C11-01 fail-to-skip: any invalid value in a section invalidates
 *    the whole section (undefined + one `<section>_config_invalid`
 *    warn carrying the offending key); an absent section is
 *    undefined with no warn.
 *  - C11-02 zero values preserved: active_messages:0 /
 *    active_tokens:0 / released_percent:0 /
 *    compress.threshold_tokens:0 are accepted without warns.
 *  - C11-03 released_percent top-level priority: only the top-level
 *    `[zoo.context].released_percent` is read; the legacy
 *    `[zoo.context.dedup].released_percent` is silently ignored.
 *    Bounds 0–100; out-of-range / non-finite / non-numeric invalidate
 *    the core group.
 *  - C11-04 strict section validation: compress requires both of its
 *    keys, max_ranges must be a positive integer; decompress requires
 *    max_fill_percent as integer 1–100; the legacy
 *    `reject_percent` is silently ignored.
 *  - C11-05 nudge strict validation: all six keys required; invalid
 *    thresholds (string for caps, malformed percentage, negative cap)
 *    drop the whole section.
 *  - C11-06 unknown keys are silently ignored (legacy / future
 *    candidates don't trigger warns).
 *
 * The word-limit (`parseLimits`) and logging-section
 * (`initPluginLogger`) helpers follow the same fail-to-skip rule: an
 * invalid value drops the whole section with one warn, so a host never
 * runs with a guessed limit.
 *
 * The test harness reads the in-memory log buffer via
 * `_getBufferForTesting()` and resets it between tests via
 * `_resetForTesting()` — same pattern used by the neighbour
 * `mode-profile.test.ts`.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { _getBufferForTesting, _resetForTesting } from "../utils/logger.js";
import {
  initPluginLogger,
  parseAgentColors,
  parseAgentModes,
  parseAgentPermissions,
  parseAskConfig,
  parseAutoDebugConfig,
  parseContextConfig,
  parseContinuationConfig,
  parseLimits,
  parseSubagentConfig,
} from "./config-parse.js";

afterEach(() => {
  _resetForTesting();
});

/** Filter the log buffer for entries with the given event name. */
function warnsOf(event: string): Array<Record<string, unknown>> {
  return _getBufferForTesting().filter((e) => e.event === event);
}

/** Count entries with the given event name. */
function warnCount(event: string): number {
  return warnsOf(event).length;
}

// =============================================================================
// C11-01 fail-to-skip: any invalid value in a section inverts the whole
// section (undefined + one `<section>_config_invalid` warn carrying the
// offending key); an absent section is undefined with no warn.
// =============================================================================

describe("C11-01 fail-to-skip", () => {
  describe("core group ([zoo.context])", () => {
    it("returns undefined fields and logs context_config_invalid for string active_messages", () => {
      const result = parseContextConfig({
        context: { active_messages: "abc", released_percent: 10 },
      });
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      // The valid sibling key is dropped too — the group fails as a whole.
      assert.equal(result.releasedPercent, undefined);

      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1, "exactly one warn for the section");
      assert.equal(warns[0].key, "active_messages");
      assert.equal(warns[0].value, "abc");
    });

    it("returns undefined fields and logs context_config_invalid for non-finite released_percent", () => {
      const result = parseContextConfig({
        context: { active_messages: 3, released_percent: NaN },
      });
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      assert.equal(result.releasedPercent, undefined);

      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "released_percent");
    });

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

    it("drops the whole core group for negative active_tokens", () => {
      const result = parseContextConfig({
        context: {
          active_messages: 20,
          active_tokens: -1,
          released_percent: 10,
        },
      });
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      assert.equal(result.releasedPercent, undefined);

      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "active_tokens");
    });
  });

  describe("dedup sub-section", () => {
    it("returns undefined dedup and logs dedup_config_invalid for negative threshold_context", () => {
      const result = parseContextConfig({
        context: { dedup: { threshold_context: -1 } },
      });
      assert.equal(result.dedup, undefined);

      const warns = warnsOf("dedup_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "threshold_context");
    });

    it("returns undefined dedup and logs dedup_config_invalid for non-string protected_tools array element", () => {
      const result = parseContextConfig({
        context: { dedup: { protected_tools: ["webfetch", 42] } },
      });
      assert.equal(result.dedup, undefined);

      const warns = warnsOf("dedup_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "protected_tools");
    });

    it("returns undefined dedup and logs dedup_config_invalid for non-positive-integer min_messages", () => {
      for (const value of [0, -1, 1.5]) {
        const result = parseContextConfig({
          context: { dedup: { min_messages: value } },
        });
        assert.equal(result.dedup, undefined);

        const warns = warnsOf("dedup_config_invalid");
        assert.equal(warns[warns.length - 1]?.key, "min_messages");
      }
    });

    it("parses min_messages and keeps it undefined when the key is absent", () => {
      const present = parseContextConfig({
        context: { dedup: { min_messages: 5 } },
      });
      assert.equal(present.dedup?.minMessages, 5);

      const absent = parseContextConfig({
        context: { dedup: { threshold_context: 50 } },
      });
      assert.equal(absent.dedup?.minMessages, undefined);
    });
  });

  describe("purge_errors sub-section", () => {
    it("returns undefined purgeErrors and logs purge_errors_config_invalid for zero threshold_context", () => {
      const result = parseContextConfig({
        context: { purge_errors: { threshold_context: 0 } },
      });
      assert.equal(result.purgeErrors, undefined);

      const warns = warnsOf("purge_errors_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "threshold_context");
    });

    it("returns undefined purgeErrors and logs purge_errors_config_invalid for non-array protected_tools", () => {
      const result = parseContextConfig({
        context: { purge_errors: { protected_tools: "webfetch" } },
      });
      assert.equal(result.purgeErrors, undefined);

      const warns = warnsOf("purge_errors_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "protected_tools");
    });

    it("returns undefined purgeErrors and logs purge_errors_config_invalid for non-positive-integer min_messages", () => {
      const result = parseContextConfig({
        context: { purge_errors: { min_messages: 0 } },
      });
      assert.equal(result.purgeErrors, undefined);

      const warns = warnsOf("purge_errors_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_messages");
    });

    it("parses min_messages and keeps it undefined when the key is absent", () => {
      const present = parseContextConfig({
        context: { purge_errors: { min_messages: 5 } },
      });
      assert.equal(present.purgeErrors?.minMessages, 5);

      const absent = parseContextConfig({
        context: { purge_errors: { threshold_context: 50 } },
      });
      assert.equal(absent.purgeErrors?.minMessages, undefined);
    });
  });

  describe("compress sub-section", () => {
    it("returns undefined compress and logs compress_config_invalid for negative threshold_tokens", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: -5,
            max_ranges: 3,
          },
        },
      });
      assert.equal(result.compress, undefined);

      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "threshold_tokens");
    });
  });

  describe("decompress sub-section", () => {
    it("returns undefined decompress and logs decompress_config_invalid for out-of-range max_fill_percent", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 0 } },
      });
      assert.equal(result.decompress, undefined);

      const warns = warnsOf("decompress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_fill_percent");
    });

    it("returns undefined decompress and logs decompress_config_invalid for non-integer max_fill_percent", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 3.5 } },
      });
      assert.equal(result.decompress, undefined);

      const warns = warnsOf("decompress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_fill_percent");
    });
  });

  describe("nudge sub-section", () => {
    it("returns undefined nudge and logs nudge_config_invalid for malformed percentage min_context", () => {
      const result = parseContextConfig({
        context: {
          nudge: {
            min_context: "-5%",
            min_context_cap: 1000,
            max_context: 10000,
            max_context_cap: 2000,
            growth_context: 500,
            growth_context_cap: 1000,
          },
        },
      });
      assert.equal(result.nudge, undefined);

      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context");
    });

    it("returns undefined nudge and logs nudge_config_invalid for negative min_context_cap", () => {
      const result = parseContextConfig({
        context: {
          nudge: {
            min_context: 1000,
            min_context_cap: -1,
            max_context: 10000,
            max_context_cap: 2000,
            growth_context: 500,
            growth_context_cap: 1000,
          },
        },
      });
      assert.equal(result.nudge, undefined);

      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context_cap");
    });
  });

  describe("absent section → no warn", () => {
    it("does not log any *_config_invalid when [zoo.context] is entirely absent", () => {
      const result = parseContextConfig({});
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      assert.equal(result.releasedPercent, undefined);
      assert.equal(result.dedup, undefined);
      assert.equal(result.purgeErrors, undefined);
      assert.equal(result.nudge, undefined);
      assert.equal(result.compress, undefined);
      assert.equal(result.decompress, undefined);

      const buffer = _getBufferForTesting();
      const sectionWarns = buffer.filter((e) =>
        (e.event as string).endsWith("_config_invalid"),
      );
      assert.equal(
        sectionWarns.length,
        0,
        "absent section must not produce any warn",
      );
    });

    it("does not log any *_config_invalid when [zoo.context] is present but empty", () => {
      const result = parseContextConfig({ context: {} });
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      assert.equal(result.releasedPercent, undefined);
      assert.equal(result.dedup, undefined);
      assert.equal(result.purgeErrors, undefined);
      assert.equal(result.nudge, undefined);
      assert.equal(result.compress, undefined);
      assert.equal(result.decompress, undefined);

      const buffer = _getBufferForTesting();
      const sectionWarns = buffer.filter((e) =>
        (e.event as string).endsWith("_config_invalid"),
      );
      assert.equal(
        sectionWarns.length,
        0,
        "empty section must not produce any warn",
      );
    });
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
          compress: {
            threshold_tokens: 1000,
            max_ranges: 3,
          },
          decompress: { max_fill_percent: 50 },
        },
      });
      // Core group dropped.
      assert.equal(result.activeMessages, undefined);
      assert.equal(result.activeTokens, undefined);
      assert.equal(result.releasedPercent, undefined);
      // Other sub-sections remain valid.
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

      // Only one warn — for the core group, not the other sub-sections.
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
          compress: {
            threshold_tokens: 1000,
            max_ranges: 0,
          },
          decompress: { max_fill_percent: 50 },
        },
      });
      // Core & dedup & decompress remain valid.
      assert.equal(result.activeMessages, 3);
      assert.equal(result.activeTokens, 200);
      assert.equal(result.releasedPercent, 10);
      assert.deepEqual(result.dedup, {
        minMessages: 20,
        thresholdContext: 50,
        protectedTools: ["webfetch"],
      });
      assert.deepEqual(result.decompress, { maxFillPercent: 50 });
      // Compress dropped.
      assert.equal(result.compress, undefined);

      // Only one warn — for compress.
      assert.equal(warnCount("compress_config_invalid"), 1);
      assert.equal(warnCount("context_config_invalid"), 0);
      assert.equal(warnCount("dedup_config_invalid"), 0);
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });
  });
});

// =============================================================================
// C11-02 zero values preserved: active_messages:0 / active_tokens:0 /
// released_percent:0 / compress.threshold_tokens:0 are accepted without
// warns and round-trip as 0.
// =============================================================================

describe("C11-02 zero values preserved", () => {
  it("accepts active_messages: 0 (no warn, returns 0)", () => {
    const result = parseContextConfig({
      context: { active_messages: 0 },
    });
    assert.equal(result.activeMessages, 0);
    assert.equal(warnCount("context_config_invalid"), 0);
  });

  it("accepts released_percent: 0 (no warn, returns 0)", () => {
    const result = parseContextConfig({
      context: { released_percent: 0 },
    });
    assert.equal(result.releasedPercent, 0);
    assert.equal(warnCount("context_config_invalid"), 0);
  });

  it("accepts compress.threshold_tokens: 0 (no warn, returns 0)", () => {
    const result = parseContextConfig({
      context: {
        compress: { threshold_tokens: 0, max_ranges: 3 },
      },
    });
    assert.deepEqual(result.compress, {
      thresholdTokens: 0,
      maxRanges: 3,
    });
    assert.equal(warnCount("compress_config_invalid"), 0);
  });

  it("accepts active_tokens: 0 (no warn, returns 0)", () => {
    const result = parseContextConfig({
      context: { active_tokens: 0 },
    });
    assert.equal(result.activeTokens, 0);
    assert.equal(warnCount("context_config_invalid"), 0);
  });

  it("accepts all-zero core group together (no warn)", () => {
    const result = parseContextConfig({
      context: {
        active_messages: 0,
        active_tokens: 0,
        released_percent: 0,
      },
    });
    assert.equal(result.activeMessages, 0);
    assert.equal(result.activeTokens, 0);
    assert.equal(result.releasedPercent, 0);
    assert.equal(warnCount("context_config_invalid"), 0);
  });
});

// =============================================================================
// C11-03 released_percent top-level priority: only the top-level
// `[zoo.context].released_percent` is read; the legacy
// `[zoo.context.dedup].released_percent` is silently ignored. Bounds 0–100.
// =============================================================================

describe("C11-03 released_percent precedence and bounds", () => {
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
    it("accepts released_percent: 0 (lower bound)", () => {
      const result = parseContextConfig({
        context: { released_percent: 0 },
      });
      assert.equal(result.releasedPercent, 0);
      assert.equal(warnCount("context_config_invalid"), 0);
    });

    it("accepts released_percent: 100 (upper bound)", () => {
      const result = parseContextConfig({
        context: { released_percent: 100 },
      });
      assert.equal(result.releasedPercent, 100);
      assert.equal(warnCount("context_config_invalid"), 0);
    });

    it("accepts released_percent: 50 (typical mid-range)", () => {
      const result = parseContextConfig({
        context: { released_percent: 50 },
      });
      assert.equal(result.releasedPercent, 50);
      assert.equal(warnCount("context_config_invalid"), 0);
    });
  });

  describe("out-of-range / non-finite / non-numeric", () => {
    it("rejects released_percent: -1 (below 0)", () => {
      const result = parseContextConfig({
        context: { released_percent: -1 },
      });
      assert.equal(result.releasedPercent, undefined);
      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "released_percent");
    });

    it("rejects released_percent: 101 (above 100)", () => {
      const result = parseContextConfig({
        context: { released_percent: 101 },
      });
      assert.equal(result.releasedPercent, undefined);
      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "released_percent");
    });

    it("rejects released_percent: NaN", () => {
      const result = parseContextConfig({
        context: { released_percent: NaN },
      });
      assert.equal(result.releasedPercent, undefined);
      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "released_percent");
    });

    it("rejects released_percent: Infinity", () => {
      const result = parseContextConfig({
        context: { released_percent: Infinity },
      });
      assert.equal(result.releasedPercent, undefined);
      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "released_percent");
    });

    it("rejects released_percent: string ('abc')", () => {
      const result = parseContextConfig({
        context: { released_percent: "abc" },
      });
      assert.equal(result.releasedPercent, undefined);
      const warns = warnsOf("context_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "released_percent");
    });
  });
});

// =============================================================================
// C11-04 strict section validation: compress requires both of its keys +
// max_ranges must be a positive integer; decompress requires max_fill_percent
// as integer 1–100; legacy `reject_percent` is silently ignored.
// =============================================================================

describe("C11-04 strict section validation", () => {
  describe("compress — both keys required", () => {
    it("drops compress when threshold_tokens is missing", () => {
      const result = parseContextConfig({
        context: {
          compress: { max_ranges: 3 },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "threshold_tokens");
    });

    it("accepts compress with only threshold_tokens and max_ranges", () => {
      const result = parseContextConfig({
        context: {
          compress: { threshold_tokens: 1000, max_ranges: 3 },
        },
      });
      assert.deepEqual(result.compress, {
        thresholdTokens: 1000,
        maxRanges: 3,
      });
      assert.equal(warnCount("compress_config_invalid"), 0);
    });

    it("ignores active_tokens inside [zoo.context.compress]", () => {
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

    it("drops compress when max_ranges is missing", () => {
      const result = parseContextConfig({
        context: {
          compress: { threshold_tokens: 1000 },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_ranges");
    });

    it("does not log warn when compress section is absent entirely", () => {
      const result = parseContextConfig({ context: { active_messages: 3 } });
      assert.equal(result.compress, undefined);
      assert.equal(warnCount("compress_config_invalid"), 0);
    });
  });

  describe("compress — max_ranges must be a positive integer", () => {
    it("rejects max_ranges: 0 (must be >= 1)", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: 1000,
            max_ranges: 0,
          },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_ranges");
    });

    it("rejects max_ranges: -1 (negative integer)", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: 1000,
            max_ranges: -1,
          },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_ranges");
    });

    it("rejects max_ranges: 'abc' (non-numeric)", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: 1000,
            max_ranges: "abc",
          },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_ranges");
    });

    it("rejects max_ranges: 1.5 (non-integer)", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: 1000,
            max_ranges: 1.5,
          },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_ranges");
    });

    it("rejects max_ranges: Infinity (non-integer)", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: 1000,
            max_ranges: Infinity,
          },
        },
      });
      assert.equal(result.compress, undefined);
      const warns = warnsOf("compress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_ranges");
    });

    it("accepts max_ranges: 1 (minimum positive integer)", () => {
      const result = parseContextConfig({
        context: {
          compress: {
            threshold_tokens: 1000,
            max_ranges: 1,
          },
        },
      });
      assert.deepEqual(result.compress, {
        thresholdTokens: 1000,
        maxRanges: 1,
      });
      assert.equal(warnCount("compress_config_invalid"), 0);
    });
  });

  describe("decompress — max_fill_percent must be integer 1..100", () => {
    it("rejects max_fill_percent: 0 (below 1)", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 0 } },
      });
      assert.equal(result.decompress, undefined);
      const warns = warnsOf("decompress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_fill_percent");
    });

    it("rejects max_fill_percent: 101 (above 100)", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 101 } },
      });
      assert.equal(result.decompress, undefined);
      const warns = warnsOf("decompress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_fill_percent");
    });

    it("rejects max_fill_percent: 3.5 (non-integer)", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 3.5 } },
      });
      assert.equal(result.decompress, undefined);
      const warns = warnsOf("decompress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_fill_percent");
    });

    it("accepts max_fill_percent: 1 (lower bound)", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 1 } },
      });
      assert.deepEqual(result.decompress, { maxFillPercent: 1 });
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });

    it("accepts max_fill_percent: 100 (upper bound)", () => {
      const result = parseContextConfig({
        context: { decompress: { max_fill_percent: 100 } },
      });
      assert.deepEqual(result.decompress, { maxFillPercent: 100 });
      assert.equal(warnCount("decompress_config_invalid"), 0);
    });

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
        context: {
          decompress: { reject_percent: 30 },
        },
      });
      // max_fill_percent is missing → section dropped (as expected).
      assert.equal(result.decompress, undefined);
      const warns = warnsOf("decompress_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_fill_percent");
    });
  });
});

// =============================================================================
// C11-05 nudge strict validation: all six keys required; invalid thresholds
// (string for caps, malformed percentage, negative cap) drop the whole section.
// =============================================================================

describe("C11-05 nudge strict validation", () => {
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
        const warns = warnsOf("nudge_config_invalid");
        assert.equal(warns.length, 1);
        assert.equal(warns[0].key, key);
      });
    }
  });

  describe("invalid threshold values", () => {
    it("rejects min_context: 'abc' (non-numeric, non-percent string)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, min_context: "abc" } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context");
    });

    it("rejects min_context: '-5%' (negative percent — invalid format)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, min_context: "-5%" } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context");
    });

    it("rejects min_context: 0 (valid format but zero not allowed)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, min_context: 0 } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context");
    });

    it("rejects min_context: '0%' (zero percent not allowed)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, min_context: "0%" } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context");
    });

    it("rejects max_context: -100 (negative number)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, max_context: -100 } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_context");
    });

    it("rejects growth_context: null (wrong type)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, growth_context: null } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "growth_context");
    });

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
    it("rejects min_context_cap: 'abc' (string for cap)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, min_context_cap: "abc" } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "min_context_cap");
    });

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

    for (const [label, bad] of [
      ["-1", -1],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
    ] as const) {
      it(`rejects growth_context_cap: ${label} (invalid cap)`, () => {
        const result = parseContextConfig({
          context: { nudge: { ...VALID_NUDGE, growth_context_cap: bad } },
        });
        assert.equal(result.nudge, undefined);
        const warns = warnsOf("nudge_config_invalid");
        assert.equal(warns.length, 1);
        assert.equal(warns[0].key, "growth_context_cap");
      });
    }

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
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "growth_context");
    });

    it("rejects max_context_cap: -1 (negative cap)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, max_context_cap: -1 } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_context_cap");
    });

    it("rejects max_context_cap: NaN (non-finite cap)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, max_context_cap: NaN } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_context_cap");
    });

    it("rejects max_context_cap: Infinity (non-finite cap)", () => {
      const result = parseContextConfig({
        context: { nudge: { ...VALID_NUDGE, max_context_cap: Infinity } },
      });
      assert.equal(result.nudge, undefined);
      const warns = warnsOf("nudge_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "max_context_cap");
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

// =============================================================================
// C11-06 unknown keys are silently ignored (legacy / future candidates don't
// trigger warns).
// =============================================================================

describe("C11-06 unknown keys ignored", () => {
  it("ignores unknown top-level key in [zoo.context]", () => {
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

  it("ignores unknown key in [zoo.context.dedup]", () => {
    const result = parseContextConfig({
      context: {
        dedup: {
          min_messages: 20,
          threshold_context: 50,
          protected_tools: ["webfetch"],
          threshold_tokens_old: 100, // legacy
          future_field: true,
        },
      },
    });
    assert.deepEqual(result.dedup, {
      minMessages: 20,
      thresholdContext: 50,
      protectedTools: ["webfetch"],
    });
    assert.equal(warnCount("dedup_config_invalid"), 0);
  });

  it("ignores unknown key in [zoo.context.purge_errors]", () => {
    const result = parseContextConfig({
      context: {
        purge_errors: {
          min_messages: 20,
          threshold_context: 50,
          protected_tools: ["webfetch"],
          legacy_active_messages: 5,
        },
      },
    });
    assert.deepEqual(result.purgeErrors, {
      minMessages: 20,
      thresholdContext: 50,
      protectedTools: ["webfetch"],
    });
    assert.equal(warnCount("purge_errors_config_invalid"), 0);
  });

  it("ignores unknown key in [zoo.context.compress]", () => {
    const result = parseContextConfig({
      context: {
        compress: {
          threshold_tokens: 1000,
          max_ranges: 3,
          legacy_max_messages: 10,
        },
      },
    });
    assert.deepEqual(result.compress, {
      thresholdTokens: 1000,
      maxRanges: 3,
    });
    assert.equal(warnCount("compress_config_invalid"), 0);
  });

  it("ignores unknown key in [zoo.context.decompress]", () => {
    const result = parseContextConfig({
      context: {
        decompress: {
          max_fill_percent: 50,
          legacy_reject_percent: 30,
        },
      },
    });
    assert.deepEqual(result.decompress, { maxFillPercent: 50 });
    assert.equal(warnCount("decompress_config_invalid"), 0);
  });

  it("ignores unknown key in [zoo.context.nudge]", () => {
    const result = parseContextConfig({
      context: {
        nudge: {
          min_context: 1000,
          min_context_cap: 2000,
          max_context: 8000,
          max_context_cap: 12000,
          growth_context: 500,
          growth_context_cap: 1000,
          legacy_min_messages: 5,
        },
      },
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

    const buffer = _getBufferForTesting();
    const sectionWarns = buffer.filter((e) =>
      (e.event as string).endsWith("_config_invalid"),
    );
    assert.equal(sectionWarns.length, 0);
  });
});

// =============================================================================
// Removed-key migration warns: `[zoo.context].protected_messages` and
// `[zoo.context.compress].protected_tokens` are no longer read. Each
// present removed key logs one structured migration warn naming its
// replacement; no value is restored and no field is mapped.
// =============================================================================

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
    assert.equal(warns[0].from, "[zoo.context].protected_messages");
    assert.equal(warns[0].to, "[zoo.context].active_messages");
    // The removed key never invalidates the core group.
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
    assert.equal(warns[0].from, "[zoo.context.compress].protected_tokens");
    assert.equal(warns[0].to, "[zoo.context].active_tokens");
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
    const keys = warns.map((w) => w.key);
    assert.deepEqual(keys, ["protected_messages", "protected_tokens"]);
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
          "[zoo.context].protected_messages",
          "[zoo.context].active_messages",
        ],
        [
          "protected_tokens",
          "[zoo.context.compress].protected_tokens",
          "[zoo.context].active_tokens",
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
    const invalid = warnsOf("context_config_invalid");
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0].key, "active_messages");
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

// =============================================================================
// Smoke: fully valid config produces all sub-sections with no warns.
// =============================================================================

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

    const buffer = _getBufferForTesting();
    const sectionWarns = buffer.filter((e) =>
      (e.event as string).endsWith("_config_invalid"),
    );
    assert.equal(sectionWarns.length, 0, "valid config must not log any warn");
  });
});

// =============================================================================
// parseAgentModes — `[agent.*].mode` fail-closed parsing.
//
// The top-level `[agent.<name>]` tables of config.toml declare each
// agent's role via a `mode` field whose value is exactly `"primary"` or
// `"subagent"`.  parseAgentModes reads the `agent` table from the whole
// parsed config root (the table is a top-level sibling of `zoo`) and
// maps every agent name whose mode is valid to its mode; a missing or
// invalid `mode` value skips that agent and logs exactly one
// `agent_mode_invalid` warn (fail-closed — never a default mode).  An
// absent `agent` table is an empty map with no warn.
// =============================================================================

describe("parseAgentModes", () => {
  it("parses explicit primary and subagent entries into the mode map", () => {
    const result = parseAgentModes({
      agent: {
        dolphin: { model: "m", color: "#fff", mode: "primary" },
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

  it("skips an agent with a missing mode and logs one warn", () => {
    const result = parseAgentModes({
      agent: {
        dolphin: { model: "m", color: "#fff" }, // no mode
        beaver: { mode: "subagent" },
      },
    });
    assert.deepEqual(result, { beaver: "subagent" });
    const warns = warnsOf("agent_mode_invalid");
    assert.equal(warns.length, 1, "exactly one warn for the skipped agent");
    assert.equal(warns[0].key, "dolphin");
    assert.equal(warns[0].value, undefined);
  });

  it("skips an agent with an invalid mode value (e.g. primar) and logs one warn", () => {
    const result = parseAgentModes({
      agent: {
        dolphin: { mode: "primar" },
        mola: { mode: "primary" },
      },
    });
    assert.deepEqual(result, { mola: "primary" });
    const warns = warnsOf("agent_mode_invalid");
    assert.equal(warns.length, 1, "exactly one warn for the invalid agent");
    assert.equal(warns[0].key, "dolphin");
    assert.equal(warns[0].value, "primar");
  });

  it("skips an agent with a non-string mode value and logs one warn", () => {
    const result = parseAgentModes({
      agent: { dolphin: { mode: 42 } },
    });
    assert.deepEqual(result, {});
    const warns = warnsOf("agent_mode_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "dolphin");
  });

  it("all agents missing mode → empty primary set (empty map, no crash)", () => {
    const result = parseAgentModes({
      agent: {
        dolphin: { model: "m" },
        mola: { model: "m" },
      },
    });
    assert.deepEqual(result, {});
    // No crash, and the resulting primary set is empty (fail-closed).
    assert.equal(Object.keys(result).length, 0);
  });

  it("absent agent table → empty map with no warn", () => {
    const result = parseAgentModes({});
    assert.deepEqual(result, {});
    assert.equal(warnCount("agent_mode_invalid"), 0);
  });

  it("ignores non-object agent entries silently", () => {
    const result = parseAgentModes({
      agent: {
        dolphin: "string-entry",
        beaver: null,
        lynx: { mode: "subagent" },
      },
    });
    assert.deepEqual(result, { lynx: "subagent" });
    // Non-object entries are ignored silently (no default mode invented).
    assert.equal(warnCount("agent_mode_invalid"), 0);
  });
});

// =============================================================================
// parseAgentPermissions — `[agent.<name>].permission` tool-level deny
// extraction.
//
// Reads the top-level `agent` table from the whole parsed config root
// (sibling of `zoo`) and maps every agent with at least one tool-level
// deny (a top-level `permission` key whose value is exactly `"deny"`) to
// its sorted denied tool names.  Fine-grained sub-tables (`permission.bash`
// / `permission.edit` / `permission.skill`) are NOT tool-level denies.
// Fail-closed: an absent `agent` table or a malformed permission value
// yields an empty map / empty list silently.
// =============================================================================

describe("parseAgentPermissions", () => {
  it("maps top-level deny keys into sorted denied tool lists", () => {
    const result = parseAgentPermissions({
      agent: {
        dolphin: {
          permission: { webfetch: "deny", websearch: "deny", bash: {} },
        },
        mola: { permission: {} },
      },
    });
    assert.deepEqual(result, { dolphin: ["webfetch", "websearch"] });
  });

  it("does not treat sub-tables or non-deny scalars as tool-level denies", () => {
    const result = parseAgentPermissions({
      agent: {
        mola: {
          permission: {
            bash: { "git commit *": "deny", "rm *": "deny" },
            edit: { "*": "deny", "**/*.md": "allow" },
            skill: { "*": "deny" },
          },
        },
        lynx: {
          permission: { edit: "deny", task: "deny", bash: { "rm *": "deny" } },
        },
      },
    });
    assert.deepEqual(result, { lynx: ["edit", "task"] });
  });

  it("omits agents with no permission table (empty deny set)", () => {
    const result = parseAgentPermissions({
      agent: { dolphin: { model: "m" }, mola: { permission: {} } },
    });
    assert.deepEqual(result, {});
  });

  it("returns an empty map for an absent or non-object agent table", () => {
    assert.deepEqual(parseAgentPermissions({}), {});
    assert.deepEqual(parseAgentPermissions({ agent: "nope" }), {});
    assert.deepEqual(parseAgentPermissions({ agent: null }), {});
    assert.deepEqual(parseAgentPermissions({ agent: ["dolphin"] }), {});
  });

  it("skips non-object agent entries silently", () => {
    const result = parseAgentPermissions({
      agent: {
        dolphin: "string-entry",
        beaver: null,
        lynx: { permission: { task: "deny" } },
      },
    });
    assert.deepEqual(result, { lynx: ["task"] });
  });
});

// =============================================================================
// parseAgentColors — `[agent.<name>].color` fail-closed parsing.
//
// Reads the top-level `agent` table from the whole parsed config root
// (sibling of `zoo`) and maps every agent whose `color` field is a valid
// `#RRGGBB` / `#RGB` hex to that hex (normalized to `#RRGGBB`).  A
// missing `color` or a malformed one (non-string, `red`, `#12`,
// `123456`, ...) omits that agent from the map and logs exactly one
// `agent_color_invalid` warn.  An absent `agent` table is an empty map
// with no warn.
// =============================================================================

describe("parseAgentColors", () => {
  it("parses explicit #RRGGBB colors into the name→hex map", () => {
    const result = parseAgentColors({
      agent: {
        dolphin: { color: "#66CCFF" },
        mola: { color: "#FFA500" },
        beaver: { color: "#39C5BB" },
        lynx: { color: "#FFE211" },
        eagle: { color: "#961E32" },
        spider: { mode: "subagent" }, // no color → absent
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
      agent: {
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

  it("omits an agent with a missing color silently (no warn)", () => {
    const result = parseAgentColors({
      agent: { dolphin: { mode: "primary" }, mola: { color: "#FFA500" } },
    });
    assert.deepEqual(result, { mola: "#FFA500" });
    assert.equal(warnCount("agent_color_invalid"), 0);
  });

  it("omits an agent with a malformed color and logs one warn", () => {
    const result = parseAgentColors({
      agent: {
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

  it("omits agents with non-string or non-object color entries and logs one warn each", () => {
    const result = parseAgentColors({
      agent: {
        dolphin: { color: 123456 },
        beaver: { color: null },
        lynx: { color: "#66CCFF" },
      },
    });
    assert.deepEqual(result, { lynx: "#66CCFF" });
    const warns = warnsOf("agent_color_invalid");
    assert.equal(warns.length, 2);
    assert.deepEqual(warns.map((w) => w.key).sort(), ["beaver", "dolphin"]);
  });

  it("returns an empty map for an absent or non-object agent table", () => {
    assert.deepEqual(parseAgentColors({}), {});
    assert.deepEqual(parseAgentColors({ agent: "nope" }), {});
    assert.deepEqual(parseAgentColors({ agent: null }), {});
    assert.deepEqual(parseAgentColors({ agent: ["dolphin"] }), {});
    assert.equal(warnCount("agent_color_invalid"), 0);
  });

  it("skips non-object agent entries silently (no warn)", () => {
    const result = parseAgentColors({
      agent: {
        dolphin: "string-entry",
        beaver: null,
        lynx: { color: "#FFE211" },
      },
    });
    assert.deepEqual(result, { lynx: "#FFE211" });
    assert.equal(warnCount("agent_color_invalid"), 0);
  });
});

// =============================================================================
// parseAskConfig — `[zoo.ask]` (ask-tool timeout, zero defaults).
//
// Contract: absent section → undefined silently; malformed section
// (non-object, unknown key, present-but-invalid timeout) → undefined +
// exactly one `ask_config_invalid` warn; valid section → AskConfig with
// `timeoutSeconds` (undefined when the key is absent — never a default).
// =============================================================================

describe("parseAskConfig", () => {
  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseAskConfig({}), undefined);
    assert.equal(parseAskConfig({ ask: null }), undefined);
    assert.equal(warnCount("ask_config_invalid"), 0);
  });

  it("invalidates the whole section for a non-object ask value", () => {
    assert.equal(parseAskConfig({ ask: "300" }), undefined);
    assert.equal(parseAskConfig({ ask: [1, 2] }), undefined);
    const warns = warnsOf("ask_config_invalid");
    assert.equal(warns.length, 2);
    assert.equal(warns[0].key, "ask");
  });

  it("invalidates the section for an unknown key", () => {
    assert.equal(parseAskConfig({ ask: { timeout: 60, typo: 1 } }), undefined);
    const warns = warnsOf("ask_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "typo");
  });

  it("rejects a non-number timeout with one warn", () => {
    assert.equal(parseAskConfig({ ask: { timeout: "60" } }), undefined);
    const warns = warnsOf("ask_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "timeout");
    assert.equal(warns[0].value, "60");
  });

  it("rejects zero and negative timeouts (no default invented)", () => {
    assert.equal(parseAskConfig({ ask: { timeout: 0 } }), undefined);
    assert.equal(parseAskConfig({ ask: { timeout: -5 } }), undefined);
    assert.equal(
      parseAskConfig({ ask: { timeout: Number.POSITIVE_INFINITY } }),
      undefined,
    );
    assert.equal(warnCount("ask_config_invalid"), 3);
  });

  it("yields an undefined timeoutSeconds when the key is absent", () => {
    const result = parseAskConfig({ ask: {} });
    assert.deepEqual(result, { timeoutSeconds: undefined });
    assert.equal(warnCount("ask_config_invalid"), 0);
  });

  it("accepts a positive finite timeout", () => {
    assert.deepEqual(parseAskConfig({ ask: { timeout: 300 } }), {
      timeoutSeconds: 300,
    });
    assert.deepEqual(parseAskConfig({ ask: { timeout: 0.5 } }), {
      timeoutSeconds: 0.5,
    });
    assert.equal(warnCount("ask_config_invalid"), 0);
  });
});

// =============================================================================
// parseSubagentConfig — `[zoo.subagent]` (subagent run timeout, zero
// defaults).
//
// Contract: absent section → undefined silently; malformed section
// (non-object, unknown key, present-but-invalid timeout) → undefined +
// exactly one `subagent_config_invalid` warn; valid section →
// SubagentConfig with `timeoutSeconds` (undefined when the key is absent —
// never a default).
// =============================================================================

describe("parseSubagentConfig", () => {
  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseSubagentConfig({}), undefined);
    assert.equal(parseSubagentConfig({ subagent: null }), undefined);
    assert.equal(warnCount("subagent_config_invalid"), 0);
  });

  it("invalidates the whole section for a non-object subagent value", () => {
    assert.equal(parseSubagentConfig({ subagent: "1800" }), undefined);
    assert.equal(parseSubagentConfig({ subagent: [1800] }), undefined);
    const warns = warnsOf("subagent_config_invalid");
    assert.equal(warns.length, 2);
    assert.equal(warns[0].key, "subagent");
  });

  it("invalidates the section for an unknown key", () => {
    assert.equal(
      parseSubagentConfig({ subagent: { timeout: 1800, typo: 1 } }),
      undefined,
    );
    const warns = warnsOf("subagent_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "typo");
  });

  it("rejects a non-number timeout with one warn", () => {
    assert.equal(
      parseSubagentConfig({ subagent: { timeout: "1800" } }),
      undefined,
    );
    const warns = warnsOf("subagent_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "timeout");
    assert.equal(warns[0].value, "1800");
  });

  it("rejects zero, negative, and non-finite timeouts (no default invented)", () => {
    assert.equal(parseSubagentConfig({ subagent: { timeout: 0 } }), undefined);
    assert.equal(parseSubagentConfig({ subagent: { timeout: -5 } }), undefined);
    assert.equal(
      parseSubagentConfig({ subagent: { timeout: Number.POSITIVE_INFINITY } }),
      undefined,
    );
    assert.equal(warnCount("subagent_config_invalid"), 3);
  });

  it("yields an undefined timeoutSeconds when the key is absent", () => {
    const result = parseSubagentConfig({ subagent: {} });
    assert.deepEqual(result, { timeoutSeconds: undefined });
    assert.equal(warnCount("subagent_config_invalid"), 0);
  });

  it("accepts a positive finite timeout", () => {
    assert.deepEqual(parseSubagentConfig({ subagent: { timeout: 1800 } }), {
      timeoutSeconds: 1800,
    });
    assert.deepEqual(parseSubagentConfig({ subagent: { timeout: 0.5 } }), {
      timeoutSeconds: 0.5,
    });
    assert.equal(warnCount("subagent_config_invalid"), 0);
  });

  // The timer limit is 2147483647 ms, so 2147483.647 s is the largest
  // timeout whose millisecond budget still fits.
  it("accepts the largest timeout the timer limit allows", () => {
    assert.deepEqual(
      parseSubagentConfig({ subagent: { timeout: 2147483.647 } }),
      { timeoutSeconds: 2147483.647 },
    );
    assert.equal(warnCount("subagent_config_invalid"), 0);
  });

  it("rejects a timeout above the timer limit with one warn", () => {
    assert.equal(
      parseSubagentConfig({ subagent: { timeout: 2147483.648 } }),
      undefined,
    );
    const warns = warnsOf("subagent_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "timeout");
    assert.equal(warns[0].value, 2147483.648);
  });
});

// =============================================================================
// parseContinuationConfig — `[zoo.continuation]` (reminder budget).
//
// Contract: absent section → undefined silently; malformed section
// (non-object, unknown key, missing or present-but-invalid max_wakes)
// → undefined + exactly one `continuation_config_invalid` warn; valid
// section → ContinuationConfig with a positive-integer `maxWakes`
// (never a default).
// =============================================================================

describe("parseContinuationConfig", () => {
  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseContinuationConfig({}), undefined);
    assert.equal(parseContinuationConfig({ continuation: null }), undefined);
    assert.equal(warnCount("continuation_config_invalid"), 0);
  });

  it("invalidates the whole section for a non-object value", () => {
    assert.equal(parseContinuationConfig({ continuation: "3" }), undefined);
    assert.equal(parseContinuationConfig({ continuation: [1, 2] }), undefined);
    const warns = warnsOf("continuation_config_invalid");
    assert.equal(warns.length, 2);
    assert.equal(warns[0].key, "continuation");
  });

  it("invalidates the section for an unknown key", () => {
    assert.equal(
      parseContinuationConfig({ continuation: { max_wakes: 3, typo: 1 } }),
      undefined,
    );
    const warns = warnsOf("continuation_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "typo");
  });

  it("rejects non-number, zero, negative, and non-integer values", () => {
    assert.equal(
      parseContinuationConfig({ continuation: { max_wakes: "3" } }),
      undefined,
    );
    assert.equal(
      parseContinuationConfig({ continuation: { max_wakes: 0 } }),
      undefined,
    );
    assert.equal(
      parseContinuationConfig({ continuation: { max_wakes: -5 } }),
      undefined,
    );
    assert.equal(
      parseContinuationConfig({ continuation: { max_wakes: 2.5 } }),
      undefined,
    );
    assert.equal(warnCount("continuation_config_invalid"), 4);
    const warns = warnsOf("continuation_config_invalid");
    assert.equal(warns[0].key, "max_wakes");
    assert.equal(warns[0].value, "3");
  });

  it("rejects a present section whose max_wakes key is absent", () => {
    const result = parseContinuationConfig({ continuation: {} });
    assert.equal(result, undefined);
    assert.equal(warnCount("continuation_config_invalid"), 1);
    assert.equal(warnsOf("continuation_config_invalid")[0].key, "max_wakes");
  });

  it("treats max_reminders as an unknown key", () => {
    assert.equal(
      parseContinuationConfig({
        continuation: { max_wakes: 3, max_reminders: 5 },
      }),
      undefined,
    );
    assert.equal(warnCount("continuation_config_invalid"), 1);
    assert.equal(
      warnsOf("continuation_config_invalid")[0].key,
      "max_reminders",
    );
  });

  it("accepts a positive integer", () => {
    assert.deepEqual(
      parseContinuationConfig({ continuation: { max_wakes: 3 } }),
      { maxWakes: 3 },
    );
    assert.deepEqual(
      parseContinuationConfig({ continuation: { max_wakes: 1 } }),
      { maxWakes: 1 },
    );
    assert.equal(warnCount("continuation_config_invalid"), 0);
  });
});

// =============================================================================
// parseAutoDebugConfig — `[zoo.autodebug]` (debug-loop budget + wake payload).
//
// Contract: absent section → undefined silently; malformed section
// (non-object, unknown key, or a missing/invalid `max_wakes`, which must
// be a positive integer) → undefined + exactly one
// `autodebug_config_invalid` warn; valid section → AutoDebugConfig with
// the positive-integer `max_wakes` (never a default).  Both
// `verify_timeout_ms` and `summary_tail_lines` are unknown and invalidate
// the section.
// =============================================================================

describe("parseAutoDebugConfig", () => {
  /** A fully-specified, valid section used to isolate one bad key. */
  const valid = {
    max_wakes: 3,
  };

  it("returns undefined without a warn when the section is absent", () => {
    assert.equal(parseAutoDebugConfig({}), undefined);
    assert.equal(parseAutoDebugConfig({ autodebug: null }), undefined);
    assert.equal(warnCount("autodebug_config_invalid"), 0);
  });

  it("invalidates the whole section for a non-object value", () => {
    assert.equal(parseAutoDebugConfig({ autodebug: "3" }), undefined);
    assert.equal(parseAutoDebugConfig({ autodebug: [1, 2] }), undefined);
    const warns = warnsOf("autodebug_config_invalid");
    assert.equal(warns.length, 2);
    assert.equal(warns[0].key, "autodebug");
  });

  it("invalidates the section for an unknown key", () => {
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, typo: 1 } }),
      undefined,
    );
    const warns = warnsOf("autodebug_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "typo");
  });

  it("rejects a section whose max_wakes key is absent", () => {
    const result = parseAutoDebugConfig({ autodebug: {} });
    assert.equal(result, undefined);
    assert.equal(warnCount("autodebug_config_invalid"), 1);
    assert.equal(warnsOf("autodebug_config_invalid")[0].key, "max_wakes");
  });

  it("rejects non-number, zero, negative, and non-integer max_wakes", () => {
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, max_wakes: "3" } }),
      undefined,
    );
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, max_wakes: 0 } }),
      undefined,
    );
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, max_wakes: -5 } }),
      undefined,
    );
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, max_wakes: 2.5 } }),
      undefined,
    );
    assert.equal(warnCount("autodebug_config_invalid"), 4);
    const warns = warnsOf("autodebug_config_invalid");
    assert.equal(warns[0].key, "max_wakes");
    assert.equal(warns[0].value, "3");
  });

  it("treats verify_timeout_ms as an unknown key", () => {
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, verify_timeout_ms: 0 } }),
      undefined,
    );
    assert.equal(warnCount("autodebug_config_invalid"), 1);
    assert.equal(
      warnsOf("autodebug_config_invalid")[0].key,
      "verify_timeout_ms",
    );
  });

  it("treats summary_tail_lines as an unknown key", () => {
    assert.equal(
      parseAutoDebugConfig({ autodebug: { ...valid, summary_tail_lines: 40 } }),
      undefined,
    );
    assert.equal(warnCount("autodebug_config_invalid"), 1);
    assert.equal(
      warnsOf("autodebug_config_invalid")[0].key,
      "summary_tail_lines",
    );
  });

  it("accepts a fully-specified section", () => {
    assert.deepEqual(parseAutoDebugConfig({ autodebug: valid }), {
      maxWakes: 3,
    });
    assert.equal(warnCount("autodebug_config_invalid"), 0);
  });
});

// ---------------------------------------------------------------------------
// parseLimits
// ---------------------------------------------------------------------------

describe("parseLimits", () => {
  it("returns undefined fields for empty config", () => {
    const result = parseLimits({});
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);
  });

  it("returns undefined fields when validation section is missing", () => {
    const result = parseLimits({ zoo: {} });
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);
  });

  it("returns valid number values when present", () => {
    const cfg = {
      validation: { context_word_limit: 100, prompt_word_limit: 300 },
    };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, 100);
    assert.equal(result.promptWordLimit, 300);
  });

  it("returns undefined for omitted field (partial — only context_word_limit)", () => {
    const cfg = { validation: { context_word_limit: 150 } };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, 150);
    assert.equal(result.promptWordLimit, undefined);
  });

  it("returns undefined for omitted field (partial — only prompt_word_limit)", () => {
    const cfg = { validation: { prompt_word_limit: 800 } };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, 800);
  });

  it("logs a warning and drops the whole section for string value", () => {
    const cfg = { validation: { context_word_limit: "abc" } };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "validation_config_invalid");
    assert.ok(entry, "must log validation_config_invalid");
    const ee = entry as Record<string, unknown>;
    assert.equal(ee.key, "context_word_limit");
    assert.equal(ee.value, "abc");
  });

  it("logs a warning and drops the whole section for NaN", () => {
    const cfg = { validation: { context_word_limit: NaN } };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "validation_config_invalid");
    assert.ok(entry, "must log validation_config_invalid for NaN");
    assert.equal((entry as Record<string, unknown>).key, "context_word_limit");
  });

  it("logs a warning and drops the whole section for Infinity", () => {
    const cfg = { validation: { prompt_word_limit: Infinity } };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "validation_config_invalid");
    assert.ok(entry, "must log validation_config_invalid for Infinity");
    assert.equal((entry as Record<string, unknown>).key, "prompt_word_limit");
  });

  it("drops the whole section with a single warn for 0 word limits (must be > 0)", () => {
    const cfg = {
      validation: {
        context_word_limit: 0,
        prompt_word_limit: 0,
      },
    };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);

    const buffer = _getBufferForTesting();
    const entries = buffer.filter(
      (e) => e.event === "validation_config_invalid",
    );
    assert.equal(
      entries.length,
      1,
      "whole-section discard logs exactly one warn",
    );
    assert.equal(
      (entries[0] as Record<string, unknown>).key,
      "context_word_limit",
    );
  });

  it("drops the whole section with a single warn for negative word limits", () => {
    const cfg = {
      validation: {
        context_word_limit: -1,
        prompt_word_limit: -300,
      },
    };
    const result = parseLimits(cfg);
    assert.equal(result.contextWordLimit, undefined);
    assert.equal(result.promptWordLimit, undefined);

    const buffer = _getBufferForTesting();
    const entries = buffer.filter(
      (e) => e.event === "validation_config_invalid",
    );
    assert.equal(entries.length, 1, "one warn for the whole section");
  });

  it("does NOT log a warning when validation section is absent", () => {
    parseLimits({});
    const buffer = _getBufferForTesting();
    const entries = buffer.filter(
      (e) => e.event === "validation_config_invalid",
    );
    assert.equal(entries.length, 0);
  });
});

// ---------------------------------------------------------------------------
// initPluginLogger
// ---------------------------------------------------------------------------

describe("initPluginLogger", () => {
  it("passes valid values to initLogger (no warnings)", () => {
    _resetForTesting();
    const cfg = {
      logging: {
        max_file_size_mb: 10,
        max_backups: 5,
        retention_days: 30,
      },
    };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const warns = buffer.filter((e) => e.event === "logging_config_invalid");
    assert.equal(warns.length, 0, "no warnings for valid values");
  });

  it("logs warn and drops the whole section for string max_file_size_mb", () => {
    _resetForTesting();
    const cfg = { logging: { max_file_size_mb: "abc" } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid");
    assert.equal(entry.key, "max_file_size_mb");
    assert.equal(entry.value, "abc");
  });

  it("logs warn and drops the whole section for NaN max_file_size_mb", () => {
    _resetForTesting();
    const cfg = { logging: { max_file_size_mb: NaN } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for NaN");
    assert.equal(entry.key, "max_file_size_mb");
  });

  it("logs warn and drops the whole section for Infinity max_backups", () => {
    _resetForTesting();
    const cfg = { logging: { max_backups: Infinity } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for Infinity");
    assert.equal(entry.key, "max_backups");
    assert.equal(entry.value, Infinity);
  });

  it("logs warn and drops the whole section for string retention_days", () => {
    _resetForTesting();
    const cfg = { logging: { retention_days: "7" } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid");
    assert.equal(entry.key, "retention_days");
    assert.equal(entry.value, "7");
  });

  it("does not log warnings when logging section is absent", () => {
    _resetForTesting();
    initPluginLogger({}, "opencode");

    const buffer = _getBufferForTesting();
    const warns = buffer.filter((e) => e.event === "logging_config_invalid");
    assert.equal(warns.length, 0);
  });

  // -----------------------------------------------------------------------
  // Range validation — values that pass type/finite checks but violate
  // semantic bounds must still produce a warning and undefined.
  // -----------------------------------------------------------------------

  it("logs warn for max_file_size_mb = 0 (must be > 0)", () => {
    _resetForTesting();
    const cfg = { logging: { max_file_size_mb: 0 } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for 0");
    assert.equal(entry.key, "max_file_size_mb");
    assert.equal(entry.value, 0);
  });

  it("logs warn for max_file_size_mb = -5 (negative, must be > 0)", () => {
    _resetForTesting();
    const cfg = { logging: { max_file_size_mb: -5 } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for -5");
    assert.equal(entry.key, "max_file_size_mb");
    assert.equal(entry.value, -5);
  });

  it("logs warn for max_backups = -1 (negative, must be >= 0)", () => {
    _resetForTesting();
    const cfg = { logging: { max_backups: -1 } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for -1");
    assert.equal(entry.key, "max_backups");
    assert.equal(entry.value, -1);
  });

  it("accepts max_backups = 0 as valid (no warn)", () => {
    _resetForTesting();
    const cfg = { logging: { max_backups: 0 } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const warns = buffer.filter((e) =>
      (e.event as string)?.startsWith("invalid_"),
    );
    assert.equal(
      warns.length,
      0,
      "max_backups=0 must be accepted without warn",
    );
  });

  it("logs warn for retention_days = 0 (must be > 0)", () => {
    _resetForTesting();
    const cfg = { logging: { retention_days: 0 } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for 0");
    assert.equal(entry.key, "retention_days");
    assert.equal(entry.value, 0);
  });

  it("logs warn for retention_days = -30 (negative, must be > 0)", () => {
    _resetForTesting();
    const cfg = { logging: { retention_days: -30 } };
    initPluginLogger(cfg, "opencode");

    const buffer = _getBufferForTesting();
    const entry = buffer.find((e) => e.event === "logging_config_invalid") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "must log logging_config_invalid for -30");
    assert.equal(entry.key, "retention_days");
    assert.equal(entry.value, -30);
  });
});
