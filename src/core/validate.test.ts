import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateSubagentPrompt } from "./validate.js";

function validPrompt(overrides?: {
  summary?: string;
  context?: string;
  acceptance?: string;
}): string {
  const s = overrides?.summary ?? "Fix the flaky auth test";
  const c =
    overrides?.context ??
    "The auth.login test fails intermittently on CI due to a token refresh race condition. Target file: tests/auth_test.py";
  const a =
    overrides?.acceptance ?? "All auth tests pass with no new flaky tests";
  return `SUMMARY: ${s}\nCONTEXT: ${c}\nACCEPTANCE: ${a}`;
}

describe("validateSubagentPrompt return structure", () => {
  it("returns valid=true with empty errors/warnings for a well-formed prompt", () => {
    const result = validateSubagentPrompt(validPrompt());
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(typeof result.ctx_words, "number");
    assert.equal(typeof result.total_words, "number");
  });

  it("returns valid=false when a section is missing", () => {
    const prompt = "SUMMARY: Fix stuff\nCONTEXT: Some context";
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.length > 0);
  });
});

describe("missing sections", () => {
  it("reports missing SUMMARY only", () => {
    const prompt = "CONTEXT: Some context\nACCEPTANCE: Tests pass";
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("SUMMARY")));
    assert.ok(!result.errors.some((e) => e.includes("CONTEXT")));
    assert.ok(!result.errors.some((e) => e.includes("ACCEPTANCE")));
  });

  it("reports missing CONTEXT only", () => {
    const prompt = "SUMMARY: Fix stuff\nACCEPTANCE: Tests pass";
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("CONTEXT")));
  });

  it("reports missing ACCEPTANCE only", () => {
    const prompt = "SUMMARY: Fix stuff\nCONTEXT: Some context";
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("ACCEPTANCE")));
  });

  it("returns zero ctx_words when CONTEXT is missing", () => {
    const prompt = "SUMMARY: Fix stuff\nACCEPTANCE: Tests pass";
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.ctx_words, 0);
  });
});

describe("word-count limits (explicit)", () => {
  it("contextWordLimit=100 warns at 101 words", () => {
    const words = Array.from({ length: 101 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, { contextWordLimit: 100 });
    assert.ok(result.warnings.some((e) => e.includes("CONTEXT is")));
  });

  it("promptWordLimit=250 warns above threshold", () => {
    const contextWords = Array.from({ length: 50 }, (_, i) => `w${i + 1}`);
    const summaryWords = Array.from({ length: 100 }, (_, i) => `w${i + 1}`);
    const acceptanceWords = Array.from({ length: 100 }, (_, i) => `w${i + 1}`);
    const prompt = [
      `SUMMARY: ${summaryWords.join(" ")}`,
      `CONTEXT: ${contextWords.join(" ")}`,
      `ACCEPTANCE: ${acceptanceWords.join(" ")}`,
    ].join("\n");
    const result = validateSubagentPrompt(prompt, { promptWordLimit: 250 });
    assert.ok(result.warnings.some((e) => e.includes("concise")));
  });

  it("returns correct total_words count", () => {
    const prompt = "SUMMARY: Fix bug\nCONTEXT: Short context\nACCEPTANCE: Pass";
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.total_words, 8);
  });
});

describe("custom limits via Partial<ValidationLimits>", () => {
  it("uses custom contextWordLimit over default", () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, { contextWordLimit: 50 });
    assert.ok(result.warnings.some((e) => e.includes("CONTEXT is")));
  });

  it("uses custom promptWordLimit over default", () => {
    const contextWords = Array.from({ length: 50 }, (_, i) => `w${i + 1}`);
    const extra = Array.from({ length: 60 }, (_, i) => `w${i + 1}`);
    const prompt = [
      `SUMMARY: ${extra.join(" ")}`,
      `CONTEXT: ${contextWords.join(" ")}`,
      `ACCEPTANCE: Fix bug`,
    ].join("\n");
    const result = validateSubagentPrompt(prompt, { promptWordLimit: 100 });
    assert.ok(result.warnings.some((e) => e.includes("concise")));
  });

  it("skips total word check when promptWordLimit is omitted", () => {
    const words = Array.from({ length: 101 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, { contextWordLimit: 200 });
    assert.equal(
      result.warnings.filter((w) => w.includes("CONTEXT is")).length,
      0,
    );
    assert.equal(
      result.warnings.filter((w) => w.includes("concise")).length,
      0,
    );
  });

  it("skips all soft checks when limits object is empty", () => {
    const words = Array.from({ length: 101 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, {});
    assert.equal(result.warnings.length, 0);
  });
});

describe("CONTEXT word count warnings", () => {
  it("warns when CONTEXT equals limit + 1 (boundary)", () => {
    const words = Array.from({ length: 101 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, { contextWordLimit: 100 });
    assert.ok(result.warnings.some((e) => e.includes("101 words")));
  });

  it("does not warn when CONTEXT is exactly at limit", () => {
    const words = Array.from({ length: 100 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, { contextWordLimit: 100 });
    assert.equal(
      result.warnings.filter((w) => w.includes("CONTEXT is")).length,
      0,
    );
  });

  it("reports ctx_words in return value", () => {
    const words = Array.from({ length: 42 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.ctx_words, 42);
  });
});

describe("total prompt word count warnings", () => {
  it("warns when total exceeds promptWordLimit=250", () => {
    const longSummary = Array.from({ length: 250 }, (_, i) => `w${i + 1}`);
    const prompt = [
      `SUMMARY: ${longSummary.join(" ")}`,
      "CONTEXT: Short context",
      "ACCEPTANCE: Pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt, { promptWordLimit: 250 });
    assert.ok(result.warnings.some((e) => e.includes("concise")));
  });

  it("does not warn when total is under the limit", () => {
    const prompt = validPrompt();
    const result = validateSubagentPrompt(prompt, { promptWordLimit: 250 });
    assert.equal(
      result.warnings.filter((w) => w.includes("concise")).length,
      0,
    );
  });
});

describe("skip behavior when limits are undefined", () => {
  it("skips CONTENT word count check when contextWordLimit is undefined", () => {
    const words = Array.from({ length: 999 }, (_, i) => `w${i + 1}`);
    const prompt = validPrompt({ context: words.join(" ") });
    const result = validateSubagentPrompt(prompt, {
      contextWordLimit: undefined,
      promptWordLimit: 5000,
    });
    const ctxWarnings = result.warnings.filter((w) => w.includes("CONTEXT is"));
    assert.equal(ctxWarnings.length, 0);
  });

  it("skips total word count check when promptWordLimit is undefined", () => {
    const longSummary = Array.from({ length: 999 }, (_, i) => `w${i + 1}`);
    const prompt = [
      `SUMMARY: ${longSummary.join(" ")}`,
      "CONTEXT: Short context",
      "ACCEPTANCE: Pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt, {
      contextWordLimit: 5000,
      promptWordLimit: undefined,
    });
    const totalWarnings = result.warnings.filter((w) => w.includes("concise"));
    assert.equal(totalWarnings.length, 0);
  });

  it("pattern nudges still fire when both limits are undefined", () => {
    const prompt = validPrompt({
      context:
        "The bug is at src/db.py line 42. Code:\n```\ndef foo()\n```\nFix the issue.",
    });
    const result = validateSubagentPrompt(prompt, {});
    assert.equal(result.valid, true);
    assert.ok(result.warnings.some((w) => w.includes("code blocks")));
    assert.ok(result.warnings.some((w) => w.includes("line references")));
  });

  it("hard section checks still fire when both limits are undefined", () => {
    const prompt = "CONTEXT: Some context\nACCEPTANCE: Tests pass";
    const result = validateSubagentPrompt(prompt, {});
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("SUMMARY")));
  });
});

describe("code block detection in CONTEXT", () => {
  it("warns when CONTEXT contains triple backticks", () => {
    const prompt = validPrompt({
      context: "Signature:\n```\ndef foo(x: int) -> str:\n```\nDo not modify.",
    });
    const result = validateSubagentPrompt(prompt);
    assert.ok(result.warnings.some((e) => e.includes("code blocks")));
    assert.equal(result.valid, true);
  });

  it("does not warn when CONTEXT has no backticks", () => {
    const prompt = validPrompt();
    const result = validateSubagentPrompt(prompt);
    assert.equal(
      result.warnings.filter((w) => w.includes("code blocks")).length,
      0,
    );
  });
});

describe("line reference detection in CONTEXT", () => {
  it('warns on English "line N" references', () => {
    const prompt = validPrompt({
      context: "The bug is at src/db.py line 42. Fix it.",
    });
    const result = validateSubagentPrompt(prompt);
    assert.ok(result.warnings.some((e) => e.includes("line references")));
  });

  it('warns on Chinese "行 N" references', () => {
    const prompt = validPrompt({
      context: "问题出现在 src/db.py 行 42 位置",
    });
    const result = validateSubagentPrompt(prompt);
    assert.ok(result.warnings.some((e) => e.includes("line references")));
  });

  it('warns on Chinese "第 N 行" references', () => {
    const prompt = validPrompt({
      context: "bug 在 handler.go 第 15 行",
    });
    const result = validateSubagentPrompt(prompt);
    assert.ok(result.warnings.some((e) => e.includes("line references")));
  });

  it("does not warn on CONTEXT without line references", () => {
    const prompt = validPrompt();
    const result = validateSubagentPrompt(prompt);
    assert.equal(
      result.warnings.filter((w) => w.includes("line references")).length,
      0,
    );
  });
});

describe("edge cases", () => {
  it("handles empty prompt string", () => {
    const result = validateSubagentPrompt("");
    assert.equal(result.valid, false);
    assert.equal(result.ctx_words, 0);
  });

  it("handles prompt with only whitespace", () => {
    const result = validateSubagentPrompt("   \n  \n   ");
    assert.equal(result.valid, false);
  });

  it("warns about both code blocks and line refs simultaneously", () => {
    const prompt = validPrompt({
      context:
        "The bug is at src/db.py line 42. Code:\n```\ndef foo()\n```\nFix the issue.",
    });
    const result = validateSubagentPrompt(prompt);
    const codeWarnings = result.warnings.filter((w) =>
      w.includes("code blocks"),
    );
    const lineWarnings = result.warnings.filter((w) =>
      w.includes("line references"),
    );
    assert.ok(codeWarnings.length >= 1);
    assert.ok(lineWarnings.length >= 1);
  });

  it("accepts dash-style headers: - **SUMMARY** - ...", () => {
    const prompt = [
      "- **SUMMARY** - Fix the flaky auth test",
      "- **CONTEXT** - The auth.login test fails on CI",
      "- **ACCEPTANCE** - All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("rejects a hyphenated-compound bullet as a fake ACCEPTANCE header", () => {
    const prompt = [
      "SUMMARY: Fix the flaky auth test",
      "CONTEXT: The auth.login test fails intermittently on CI",
      "- acceptance-criteria are listed below",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("ACCEPTANCE")));
  });

  it("rejects a hyphenated-compound bullet as a fake CONTEXT header", () => {
    const prompt = [
      "SUMMARY: Fix the flaky auth test",
      "- context-aware caching is used in the auth module",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("CONTEXT")));
  });

  it("recognizes a lowercase 'acceptance:' content line as a header", () => {
    const prompt = [
      "SUMMARY: Fix the flaky auth test",
      "CONTEXT: The auth.login test fails intermittently on CI",
      "- acceptance: criteria are listed below",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts a dangling dash header with content on the following lines", () => {
    const prompt = [
      "**SUMMARY** - Fix the flaky auth test",
      "**CONTEXT** - The auth.login test fails intermittently on CI",
      "**ACCEPTANCE** -",
      "1. All auth tests pass",
      "2. No new flaky tests",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    const missing = validateSubagentPrompt(
      [
        "**SUMMARY** - fix the flaky auth test",
        "**ACCEPTANCE** -",
        "1. All tests pass",
      ].join("\n"),
    );
    assert.equal(missing.valid, false);
    assert.ok(missing.errors.some((e) => e.includes("CONTEXT")));
  });

  it("accepts a dangling en-dash header", () => {
    const prompt = [
      "**SUMMARY** – Fix the flaky auth test",
      "**CONTEXT** – The auth.login test fails on CI",
      "**ACCEPTANCE** –",
      "All auth tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts a dangling dash followed by trailing spaces", () => {
    const prompt = [
      "SUMMARY - Fix the flaky auth test",
      "CONTEXT - The auth.login test fails on CI",
      "ACCEPTANCE -   ",
      "All auth tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts a dash glued to the name with same-line content", () => {
    const prompt = [
      "SUMMARY- Fix the flaky auth test",
      "CONTEXT- three four five words here",
      "ACCEPTANCE- 1. all tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.equal(result.ctx_words, 5);
  });

  it("accepts a glued dash dangling at end of line", () => {
    const prompt = [
      "SUMMARY- Fix the flaky auth test",
      "CONTEXT-",
      "The auth.login test fails intermittently on CI",
      "ACCEPTANCE- All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("rejects a name hyphenated into prose as a header", () => {
    const prompt = [
      "SUMMARY: Fix the flaky auth test",
      "CONTEXT-dependent behavior is described in the design doc",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("CONTEXT")));
  });

  it("recognizes a lowercase 'context:' line as a CONTEXT header", () => {
    const prompt = [
      "SUMMARY: Fix the flaky auth test",
      "context: some background detail on the flaky test",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("recognizes a lowercase 'summary:' line as a SUMMARY header", () => {
    const prompt = [
      "summary: some heading-looking content",
      "CONTEXT: The auth.login test fails on CI",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts a bare title on its own line with content below", () => {
    const prompt = [
      "**SUMMARY**",
      "Fix the flaky auth test",
      "**CONTEXT**",
      "The auth.login test fails intermittently on CI",
      "**ACCEPTANCE**",
      "All auth tests pass with no new flaky tests",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("collects content under a decorated bare title until the next header", () => {
    const prompt = [
      "**SUMMARY**",
      "first summary line",
      "second summary line",
      "**CONTEXT**",
      "the context body",
      "**ACCEPTANCE**",
      "the acceptance body",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    const missing = validateSubagentPrompt(
      "**SUMMARY**\nfirst summary line\nsecond summary line\n**ACCEPTANCE**\nbody",
    );
    assert.equal(missing.valid, false);
    assert.ok(missing.errors.some((e) => e.includes("CONTEXT")));
  });

  it("accepts undecorated bare titles as section headers", () => {
    const prompt = [
      "SUMMARY",
      "first summary line",
      "CONTEXT",
      "the context body",
      "ACCEPTANCE",
      "the acceptance body",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts an undecorated bare 'acceptance' line as a section header", () => {
    const prompt = [
      "**SUMMARY:** fix the flaky auth test",
      "**CONTEXT:** the auth.login test fails intermittently on CI",
      "acceptance",
      "some prose that happens to end the prompt",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("lets a bare 'summary' line re-open the SUMMARY section", () => {
    const prompt = [
      "**SUMMARY:** fix the flaky auth test",
      "**CONTEXT:** the auth.login test fails",
      "summary",
      "of what happened afterwards",
      "**ACCEPTANCE:** all tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.equal(result.ctx_words, 4);
  });

  it("captures no leaked asterisks for **SUMMARY:** style headers", () => {
    const prompt = [
      "**SUMMARY:** one two",
      "**CONTEXT：** three four five",
      "**ACCEPTANCE:** six",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.equal(result.ctx_words, 3);
  });

  it("accepts bold headers with fullwidth colon: **CONTEXT：**", () => {
    const prompt = [
      "**SUMMARY：** 修复间歇性失败的登录测试",
      "**CONTEXT：** auth.login 在 CI 上间歇性失败",
      "**ACCEPTANCE：** 所有测试通过",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("rejects a section name appearing mid-line", () => {
    const prompt = [
      "please SUMMARY: fix it somehow",
      "CONTEXT: The auth.login test fails on CI",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("SUMMARY")));
  });

  it("accepts an indented bullet header", () => {
    const prompt = [
      "  - SUMMARY: Fix the flaky auth test",
      "  - CONTEXT: The auth.login test fails on CI",
      "  - ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts markdown heading prefixes: ## SUMMARY", () => {
    const prompt = [
      "## SUMMARY",
      "Fix the flaky auth test",
      "### CONTEXT: The auth.login test fails on CI",
      "#### ACCEPTANCE - All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("accepts a fullwidth colon separator: CONTEXT：", () => {
    const prompt = [
      "SUMMARY： 修复间歇性失败的登录测试",
      "CONTEXT： auth.login 在 CI 上间歇性失败",
      "ACCEPTANCE： 所有测试通过",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
  });

  it("rejects a section name followed by text without any separator", () => {
    const prompt = [
      "SUMMARY 随便文字",
      "CONTEXT: The auth.login test fails on CI",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("SUMMARY")));
  });

  it("rejects a lowercase name followed by text without separator", () => {
    const prompt = [
      "summary of the change is here",
      "CONTEXT: The auth.login test fails on CI",
      "ACCEPTANCE: All tests pass",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("SUMMARY")));
  });

  it("still rejects a missing section with headers in new formats", () => {
    const prompt = [
      "## SUMMARY",
      "Fix the flaky auth test",
      "context： 一些背景",
    ].join("\n");
    const result = validateSubagentPrompt(prompt);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("ACCEPTANCE")));
  });
});
