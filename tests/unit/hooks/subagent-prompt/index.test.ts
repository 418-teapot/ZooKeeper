import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  enhanceSubagentDefinition,
  judgeSubagentPrompt,
  nudgeSubagentOutput,
  SUBAGENT_PROMPT_HINT,
  unit,
  type ValidationLimits,
  validateSubagentPrompt,
} from "../../../../src/hooks/subagent-prompt/index.js";
import { facts } from "../../../testkits/compose.js";

const LIMITS: ValidationLimits = {
  contextWordLimit: 200,
  promptWordLimit: 500,
};

function validPrompt(overrides?: {
  summary?: string;
  context?: string;
  acceptance?: string;
}): string {
  const s = overrides?.summary ?? "Fix the flaky auth test";
  const c =
    overrides?.context ??
    "The auth.login test fails intermittently on CI due to a token refresh race condition.";
  const a =
    overrides?.acceptance ?? "All auth tests pass with no new flaky tests";
  return `SUMMARY: ${s}\nCONTEXT: ${c}\nACCEPTANCE: ${a}`;
}

describe("validateSubagentPrompt format variants and word precision", () => {
  const formatCases: ReadonlyArray<{
    label: string;
    prompt: string;
    valid: boolean;
    expectedErrors?: string[];
  }> = [
    {
      label: "dash-prefixed headers (- SUMMARY:)",
      prompt: [
        "- SUMMARY: Fix the flaky auth test",
        "- CONTEXT: The auth.login test fails on CI",
        "- ACCEPTANCE: All tests pass",
      ].join("\n"),
      valid: true,
    },
    {
      label: "dash + bold headers (- **SUMMARY:**)",
      prompt: [
        "- **SUMMARY:** Fix the flaky auth test",
        "- **CONTEXT:** The auth.login test fails on CI",
        "- **ACCEPTANCE:** All tests pass",
      ].join("\n"),
      valid: true,
    },
    {
      label: "sections out of order",
      prompt: [
        "CONTEXT: The auth.login test fails on CI",
        "SUMMARY: Fix the flaky auth test",
        "ACCEPTANCE: All tests pass",
      ].join("\n"),
      valid: true,
    },
    {
      label: "all missing sections reported at once",
      prompt: "Some random text without any sections",
      valid: false,
      expectedErrors: ["SUMMARY", "CONTEXT", "ACCEPTANCE"],
    },
  ];

  for (const { label, prompt, valid, expectedErrors } of formatCases) {
    it(`${label} -> valid=${valid}`, () => {
      const result = validateSubagentPrompt(prompt);
      assert.equal(result.valid, valid);
      for (const err of expectedErrors ?? []) {
        assert.ok(result.errors.some((e) => e.includes(err)));
      }
    });
  }

  for (const [label, context, expectedWords] of [
    ["hyphenated words as single tokens", "well-known edge-case tdd", 3],
    ["multiple spaces", "word1    word2    word3", 3],
    ["newlines", "\nword1\nword2\nword3", 3],
    ["line substring inside larger word", "The outline of the plan", 5],
  ] as const) {
    it(`counts ${label} cleanly`, () => {
      const result = validateSubagentPrompt(validPrompt({ context }));
      assert.equal(result.valid, true);
      assert.equal(result.ctx_words, expectedWords);
      assert.deepEqual(result.warnings, []);
    });
  }
});

describe("enhanceSubagentDefinition", () => {
  it("appends hint to existing prompt description", () => {
    const view = {
      name: "subagent",
      description: "Run a task",
      args: { prompt: { description: "The subagent prompt", type: "string" } },
    };
    enhanceSubagentDefinition(view);
    assert.equal(
      view.args.prompt.description,
      `The subagent prompt\n\n${SUBAGENT_PROMPT_HINT}`,
    );
  });

  it("sets hint directly when prompt description is empty", () => {
    const view = {
      name: "subagent",
      description: "Run a task",
      args: { prompt: { description: "", type: "string" } },
    };
    enhanceSubagentDefinition(view);
    assert.equal(view.args.prompt.description, SUBAGENT_PROMPT_HINT);
  });

  const skipCases = [
    {
      label: "non-subagent tool",
      view: {
        name: "grep",
        description: "Search",
        args: { pattern: { description: "Search pattern", type: "string" } },
      },
      check: (v: { args?: { pattern?: { description?: string } } }) =>
        assert.equal(v.args?.pattern?.description, "Search pattern"),
    },
    {
      label: "view without args",
      view: { name: "subagent", description: "Run a task" },
      check: (v: { description?: string }) =>
        assert.equal(v.description, "Run a task"),
    },
    {
      label: "missing prompt arg",
      view: {
        name: "subagent",
        description: "Run a task",
        args: { pattern: { description: "Other", type: "string" } },
      },
      check: (v: { description?: string }) =>
        assert.equal(v.description, "Run a task"),
    },
  ];

  for (const { label, view, check } of skipCases) {
    it(`skips ${label}`, () => {
      enhanceSubagentDefinition(view);
      check(view);
    });
  }
});

describe("judgeSubagentPrompt", () => {
  for (const [label, prompt] of [
    ["valid prompt", validPrompt()],
    ["undefined prompt (skip)", undefined],
    [
      "CONTEXT too long (soft warning)",
      validPrompt({ context: "word ".repeat(201).trim() }),
    ],
    [
      "line reference (soft warning)",
      validPrompt({ context: "Bug at src/db.py line 42." }),
    ],
  ] as const) {
    it(`allows ${label}`, () => {
      const refusal = judgeSubagentPrompt(
        { caller: "dolphin", target: "beaver", prompt },
        LIMITS,
      );
      assert.equal(refusal, null);
    });
  }

  for (const [label, prompt, expected] of [
    [
      "missing sections",
      "Some random text without any sections",
      [
        "Subagent prompt format error",
        "SUMMARY",
        "CONTEXT",
        "ACCEPTANCE",
        "Required format",
      ],
    ],
    [
      "hyphenated fake header",
      "SUMMARY: Fix\nCONTEXT: Fails on CI\n- acceptance-criteria are below",
      ["ACCEPTANCE"],
    ],
    ["empty string", "", ["Subagent prompt format error"]],
  ] as const) {
    it(`refuses ${label}`, () => {
      const refusal = judgeSubagentPrompt(
        { caller: "dolphin", target: "beaver", prompt },
        LIMITS,
      );
      assert.ok(refusal !== null);
      for (const token of expected) {
        assert.ok(refusal.reason.includes(token));
      }
    });
  }
});

describe("nudgeSubagentOutput and unit.create wiring", () => {
  for (const [label, context, needle] of [
    ["CONTEXT word limit exceeded", "word ".repeat(201).trim(), "201 words"],
    ["line reference", "The bug is at src/db.py line 42.", "line references"],
  ] as const) {
    it(`appends nudge for ${label}`, () => {
      const prompt = validPrompt({ context });
      const output: { output?: string } = { output: "Task result" };
      nudgeSubagentOutput(
        { tool: "subagent", sessionID: "s1", callID: "c1", args: { prompt } },
        output,
        LIMITS,
      );
      assert.ok(output.output?.startsWith("Task result"));
      assert.ok(output.output?.includes("Guidance for next time"));
      assert.ok(output.output?.includes(needle));
    });
  }

  for (const [tool, prompt, expectedChanged] of [
    ["subagent", validPrompt(), false],
    ["subagent", undefined, false],
    ["grep", validPrompt({ context: "line 42 bug" }), false],
    ["Subagent", validPrompt({ context: "line 42 bug" }), true],
    ["SUBAGENT", validPrompt({ context: "line 42 bug" }), true],
    ["SubAgent", validPrompt({ context: "line 42 bug" }), true],
  ] as const) {
    it(`tool="${tool}" prompt=${prompt === undefined ? "missing" : "present"} -> nudge=${expectedChanged}`, () => {
      const output: { output?: string } = { output: "Initial output" };
      nudgeSubagentOutput(
        {
          tool,
          sessionID: "s1",
          callID: "c1",
          args: prompt === undefined ? {} : { prompt },
        },
        output,
        LIMITS,
      );
      assert.equal(
        output.output?.includes("Guidance for next time") ?? false,
        expectedChanged,
      );
    });
  }

  it("unit.create wires toolDefinition, delegation, and afterExec with caps.limits", () => {
    const composed = unit.create(
      { limits: { contextWordLimit: 5, promptWordLimit: 20 } },
      facts(),
    );
    assert.equal(unit.name, "subagent-prompt");
    assert.equal(composed.toolDefinition[0].name, "enhanceSubagentDefinition");
    assert.equal(composed.delegation[0].name, "judgeSubagentPrompt");
    assert.equal(composed.afterExec[0].name, "nudgeSubagentOutput");

    const prompt = validPrompt({ context: "one two three four five six" });
    const refusal = composed.delegation[0].judge({
      caller: "dolphin",
      target: "beaver",
      prompt,
    });
    assert.equal(refusal, null);

    const output: { output?: string } = { output: "Done" };
    composed.afterExec[0].handle(
      { tool: "subagent", sessionID: "s1", callID: "c1", args: { prompt } },
      output,
    );
    assert.ok(output.output?.includes("6 words"));
  });
});
