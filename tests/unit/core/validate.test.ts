import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateSubagentPrompt } from "../../../src/core/validate.js";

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
  for (const { section, prompt, excluded } of [
    {
      section: "SUMMARY",
      prompt: "CONTEXT: Some context\nACCEPTANCE: Tests pass",
      excluded: ["CONTEXT", "ACCEPTANCE"],
    },
    {
      section: "CONTEXT",
      prompt: "SUMMARY: Fix stuff\nACCEPTANCE: Tests pass",
      excluded: ["SUMMARY", "ACCEPTANCE"],
    },
    {
      section: "ACCEPTANCE",
      prompt: "SUMMARY: Fix stuff\nCONTEXT: Some context",
      excluded: ["SUMMARY", "CONTEXT"],
    },
  ]) {
    it(`reports missing ${section} only`, () => {
      const result = validateSubagentPrompt(prompt);
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes(section)));
      for (const other of excluded) {
        assert.ok(!result.errors.some((e) => e.includes(other)));
      }
    });
  }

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
      "ACCEPTANCE: Fix bug",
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
  for (const [label, context] of [
    ['English "line N"', "The bug is at src/db.py line 42. Fix it."],
    ['Chinese "行 N"', "问题出现在 src/db.py 行 42 位置"],
    ['Chinese "第 N 行"', "bug 在 handler.go 第 15 行"],
  ] as const) {
    it(`warns on ${label} references`, () => {
      const result = validateSubagentPrompt(validPrompt({ context }));
      assert.ok(result.warnings.some((e) => e.includes("line references")));
    });
  }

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
  for (const [label, prompt, expectedCtxWords] of [
    ["empty prompt string", "", 0],
    ["prompt with only whitespace", "   \n  \n   ", 0],
  ] as const) {
    it(`handles ${label}`, () => {
      const result = validateSubagentPrompt(prompt);
      assert.equal(result.valid, false);
      assert.equal(result.ctx_words, expectedCtxWords);
    });
  }

  it("warns about both code blocks and line refs simultaneously", () => {
    const prompt = validPrompt({
      context:
        "The bug is at src/db.py line 42. Code:\n```\ndef foo()\n```\nFix the issue.",
    });
    const result = validateSubagentPrompt(prompt);
    assert.ok(result.warnings.some((w) => w.includes("code blocks")));
    assert.ok(result.warnings.some((w) => w.includes("line references")));
  });

  describe("accepted header formats", () => {
    const validFormats: Array<{
      name: string;
      lines: string[];
      ctxWords?: number;
      missingContextLines?: string[];
    }> = [
      {
        name: "dash-style headers: - **SUMMARY** - ...",
        lines: [
          "- **SUMMARY** - Fix the flaky auth test",
          "- **CONTEXT** - The auth.login test fails on CI",
          "- **ACCEPTANCE** - All tests pass",
        ],
      },
      {
        name: "lowercase 'acceptance:' bullet line",
        lines: [
          "SUMMARY: Fix the flaky auth test",
          "CONTEXT: The auth.login test fails intermittently on CI",
          "- acceptance: criteria are listed below",
        ],
      },
      {
        name: "dangling dash header with content on following lines",
        lines: [
          "**SUMMARY** - Fix the flaky auth test",
          "**CONTEXT** - The auth.login test fails intermittently on CI",
          "**ACCEPTANCE** -",
          "1. All auth tests pass",
          "2. No new flaky tests",
        ],
        missingContextLines: [
          "**SUMMARY** - fix the flaky auth test",
          "**ACCEPTANCE** -",
          "1. All tests pass",
        ],
      },
      {
        name: "dangling en-dash header",
        lines: [
          "**SUMMARY** – Fix the flaky auth test",
          "**CONTEXT** – The auth.login test fails on CI",
          "**ACCEPTANCE** –",
          "All auth tests pass",
        ],
      },
      {
        name: "dangling dash followed by trailing spaces",
        lines: [
          "SUMMARY - Fix the flaky auth test",
          "CONTEXT - The auth.login test fails on CI",
          "ACCEPTANCE -   ",
          "All auth tests pass",
        ],
      },
      {
        name: "dash glued to the name with same-line content",
        lines: [
          "SUMMARY- Fix the flaky auth test",
          "CONTEXT- three four five words here",
          "ACCEPTANCE- 1. all tests pass",
        ],
        ctxWords: 5,
      },
      {
        name: "glued dash dangling at end of line",
        lines: [
          "SUMMARY- Fix the flaky auth test",
          "CONTEXT-",
          "The auth.login test fails intermittently on CI",
          "ACCEPTANCE- All tests pass",
        ],
      },
      {
        name: "lowercase 'context:' line",
        lines: [
          "SUMMARY: Fix the flaky auth test",
          "context: some background detail on the flaky test",
          "ACCEPTANCE: All tests pass",
        ],
      },
      {
        name: "lowercase 'summary:' line",
        lines: [
          "summary: some heading-looking content",
          "CONTEXT: The auth.login test fails on CI",
          "ACCEPTANCE: All tests pass",
        ],
      },
      {
        name: "bare bold title on its own line",
        lines: [
          "**SUMMARY**",
          "Fix the flaky auth test",
          "**CONTEXT**",
          "The auth.login test fails intermittently on CI",
          "**ACCEPTANCE**",
          "All auth tests pass with no new flaky tests",
        ],
      },
      {
        name: "multi-line content under a decorated bare title",
        lines: [
          "**SUMMARY**",
          "first summary line",
          "second summary line",
          "**CONTEXT**",
          "the context body",
          "**ACCEPTANCE**",
          "the acceptance body",
        ],
        missingContextLines: [
          "**SUMMARY**",
          "first summary line",
          "second summary line",
          "**ACCEPTANCE**",
          "body",
        ],
      },
      {
        name: "undecorated bare titles",
        lines: [
          "SUMMARY",
          "first summary line",
          "CONTEXT",
          "the context body",
          "ACCEPTANCE",
          "the acceptance body",
        ],
      },
      {
        name: "undecorated bare lowercase 'acceptance' line",
        lines: [
          "**SUMMARY:** fix the flaky auth test",
          "**CONTEXT:** the auth.login test fails intermittently on CI",
          "acceptance",
          "some prose that happens to end the prompt",
        ],
      },
      {
        name: "bare 'summary' line re-opening SUMMARY",
        lines: [
          "**SUMMARY:** fix the flaky auth test",
          "**CONTEXT:** the auth.login test fails",
          "summary",
          "of what happened afterwards",
          "**ACCEPTANCE:** all tests pass",
        ],
        ctxWords: 4,
      },
      {
        name: "**SUMMARY:** style headers without leaked asterisks",
        lines: [
          "**SUMMARY:** one two",
          "**CONTEXT：** three four five",
          "**ACCEPTANCE:** six",
        ],
        ctxWords: 3,
      },
      {
        name: "bold headers with fullwidth colon: **CONTEXT：**",
        lines: [
          "**SUMMARY：** 修复间歇性失败的登录测试",
          "**CONTEXT：** auth.login 在 CI 上间歇性失败",
          "**ACCEPTANCE：** 所有测试通过",
        ],
      },
      {
        name: "indented bullet header",
        lines: [
          "  - SUMMARY: Fix the flaky auth test",
          "  - CONTEXT: The auth.login test fails on CI",
          "  - ACCEPTANCE: All tests pass",
        ],
      },
      {
        name: "markdown heading prefixes: ## SUMMARY",
        lines: [
          "## SUMMARY",
          "Fix the flaky auth test",
          "### CONTEXT: The auth.login test fails on CI",
          "#### ACCEPTANCE - All tests pass",
        ],
      },
      {
        name: "fullwidth colon separator: CONTEXT：",
        lines: [
          "SUMMARY： 修复间歇性失败的登录测试",
          "CONTEXT： auth.login 在 CI 上间歇性失败",
          "ACCEPTANCE： 所有测试通过",
        ],
      },
    ];

    for (const tc of validFormats) {
      it(`accepts ${tc.name}`, () => {
        const result = validateSubagentPrompt(tc.lines.join("\n"));
        assert.equal(result.valid, true);
        assert.deepEqual(result.errors, []);
        if (tc.ctxWords !== undefined) {
          assert.equal(result.ctx_words, tc.ctxWords);
        }
        if (tc.missingContextLines !== undefined) {
          const missing = validateSubagentPrompt(
            tc.missingContextLines.join("\n"),
          );
          assert.equal(missing.valid, false);
          assert.ok(missing.errors.some((e) => e.includes("CONTEXT")));
        }
      });
    }
  });

  describe("rejected non-header and missing formats", () => {
    for (const [name, expectedSection, lines] of [
      [
        "hyphenated-compound bullet as fake ACCEPTANCE header",
        "ACCEPTANCE",
        [
          "SUMMARY: Fix the flaky auth test",
          "CONTEXT: The auth.login test fails intermittently on CI",
          "- acceptance-criteria are listed below",
        ],
      ],
      [
        "hyphenated-compound bullet as fake CONTEXT header",
        "CONTEXT",
        [
          "SUMMARY: Fix the flaky auth test",
          "- context-aware caching is used in the auth module",
          "ACCEPTANCE: All tests pass",
        ],
      ],
      [
        "name hyphenated into prose as header",
        "CONTEXT",
        [
          "SUMMARY: Fix the flaky auth test",
          "CONTEXT-dependent behavior is described in the design doc",
          "ACCEPTANCE: All tests pass",
        ],
      ],
      [
        "section name appearing mid-line",
        "SUMMARY",
        [
          "please SUMMARY: fix it somehow",
          "CONTEXT: The auth.login test fails on CI",
          "ACCEPTANCE: All tests pass",
        ],
      ],
      [
        "section name followed by text without separator",
        "SUMMARY",
        [
          "SUMMARY 随便文字",
          "CONTEXT: The auth.login test fails on CI",
          "ACCEPTANCE: All tests pass",
        ],
      ],
      [
        "lowercase name followed by text without separator",
        "SUMMARY",
        [
          "summary of the change is here",
          "CONTEXT: The auth.login test fails on CI",
          "ACCEPTANCE: All tests pass",
        ],
      ],
      [
        "missing section with headers in new formats",
        "ACCEPTANCE",
        ["## SUMMARY", "Fix the flaky auth test", "context： 一些背景"],
      ],
    ] as const) {
      it(`rejects ${name}`, () => {
        const result = validateSubagentPrompt(lines.join("\n"));
        assert.equal(result.valid, false);
        assert.ok(result.errors.some((e) => e.includes(expectedSection)));
      });
    }
  });
});
