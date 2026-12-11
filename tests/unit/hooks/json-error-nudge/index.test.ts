import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  JSON_ERROR_PATTERNS,
  JSON_ERROR_REMINDER,
  JSON_ERROR_REMINDER_MARKER,
  JSON_ERROR_TOOL_EXCLUDE_LIST,
  recoverJsonError,
  unit,
} from "../../../../src/hooks/json-error-nudge/index.js";
import {
  nudgeSubagentOutput,
  type ValidationLimits,
} from "../../../../src/hooks/subagent-prompt/index.js";
import { facts } from "../../../testkits/compose.js";

const LIMITS: ValidationLimits = {
  contextWordLimit: 200,
  promptWordLimit: 500,
};

function applyRecovery(tool: string, output: string): { output?: string } {
  const result: { output?: string } = { output };
  recoverJsonError({ tool, sessionID: "s1", callID: "c1" }, result);
  return result;
}

describe("JSON error pattern matching", () => {
  const cases: ReadonlyArray<{
    label: string;
    text: string;
    expected: boolean;
    pattern?: RegExp;
  }> = [
    {
      label: "json parse error",
      text: "json parse error: unexpected token",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[0],
    },
    {
      label: "failed to parse json",
      text: "failed to parse json",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[1],
    },
    {
      label: "invalid json",
      text: "invalid json at position 5",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[2],
    },
    {
      label: "malformed json",
      text: "malformed json input",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[3],
    },
    {
      label: "unexpected end of json input",
      text: "unexpected end of json input",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[4],
    },
    {
      label: "SyntaxError unexpected token JSON",
      text: "SyntaxError: unexpected token in JSON at position 42",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[5],
    },
    {
      label: "json expected }",
      text: "JSON parse: expected '}' at line 1",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[6],
    },
    {
      label: "json unexpected eof",
      text: "JSON unexpected EOF",
      expected: true,
      pattern: JSON_ERROR_PATTERNS[7],
    },
    {
      label: "normal output",
      text: "Task completed successfully",
      expected: false,
    },
    {
      label: "empty output",
      text: "",
      expected: false,
    },
    {
      label: "template expected } without json prefix",
      text: "Template failed: expected '}' before newline",
      expected: false,
    },
  ];

  for (const { label, text, expected, pattern } of cases) {
    it(`${label} -> match=${expected}`, () => {
      if (pattern) {
        assert.equal(pattern.test(text), true);
      }
      const res = applyRecovery("write", text);
      if (expected) {
        assert.ok(res.output?.includes(JSON_ERROR_REMINDER_MARKER));
      } else {
        assert.equal(res.output, text);
      }
    });
  }
});

describe("excluded tools", () => {
  const cases = [
    ...JSON_ERROR_TOOL_EXCLUDE_LIST.map((tool) => ({
      tool,
      text: "json parse error in output",
    })),
    ...JSON_ERROR_TOOL_EXCLUDE_LIST.map((tool) => ({
      tool,
      text: "I see a json parse error in the response",
    })),
    { tool: "BASH", text: "json parse error in output" },
  ];

  for (const { tool, text } of cases) {
    it(`skips ${tool} for "${text}"`, () => {
      const res = applyRecovery(tool, text);
      assert.equal(res.output, text);
    });
  }
});

describe("missing output and deduplication", () => {
  const missingCases: ReadonlyArray<{
    label: string;
    input: { output?: string };
  }> = [
    { label: "absent property", input: {} },
    { label: "undefined output", input: { output: undefined } },
  ];

  for (const { label, input } of missingCases) {
    it(`does not modify when ${label}`, () => {
      const obj = { ...input };
      recoverJsonError({ tool: "write" }, obj);
      assert.equal(obj.output, undefined);
    });
  }

  it("does not append reminder a second time", () => {
    const output: { output?: string } = {
      output: "json parse error: unexpected token",
    };
    recoverJsonError({ tool: "write" }, output);
    recoverJsonError({ tool: "write" }, output);
    const count =
      (output.output as string).split(JSON_ERROR_REMINDER_MARKER).length - 1;
    assert.equal(count, 1);
  });
});

describe("reminder formatting and hook wiring", () => {
  it("JSON_ERROR_REMINDER starts with marker and is separated by a blank line", () => {
    assert.ok(JSON_ERROR_REMINDER.startsWith(JSON_ERROR_REMINDER_MARKER));
    const res = applyRecovery("write", "json parse error: token");
    assert.equal(
      res.output,
      `json parse error: token\n\n${JSON_ERROR_REMINDER}`,
    );
  });

  it("subagent tool gets prompt nudge without JSON reminder", () => {
    const prompt = [
      "SUMMARY: Fix the flaky auth test",
      "CONTEXT: The bug is at src/db.py line 42. Fix it.",
      "ACCEPTANCE: All auth tests pass",
    ].join("\n");
    const output: { output?: string } = {
      output: "Task finished with a json parse error in subagent output",
    };
    nudgeSubagentOutput(
      { tool: "subagent", sessionID: "s1", callID: "c1", args: { prompt } },
      output,
      LIMITS,
    );
    recoverJsonError(
      { tool: "subagent", sessionID: "s1", callID: "c1" },
      output,
    );
    assert.equal(output.output?.includes(JSON_ERROR_REMINDER_MARKER), false);
    assert.ok(output.output?.includes("Guidance for next time"));
  });

  it("unit.create wires recoverJsonError onto afterExec", () => {
    const composed = unit.create({}, facts());
    assert.equal(unit.name, "json-error-nudge");
    assert.equal(composed.afterExec.length, 1);
    assert.equal(composed.afterExec[0].name, "recoverJsonError");
    const output: { output?: string } = {
      output: "json parse error: unexpected token",
    };
    composed.afterExec[0].handle(
      { tool: "write", sessionID: "s1", callID: "c1" },
      output,
    );
    assert.ok(output.output?.includes(JSON_ERROR_REMINDER_MARKER));
  });
});
