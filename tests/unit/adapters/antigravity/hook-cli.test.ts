import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluatePreToolUse,
  isDirectEntrypoint,
} from "../../../../src/adapters/antigravity/hook-cli.js";

const HOOK_CLI_PATH = fileURLToPath(
  new URL("../../../../src/adapters/antigravity/hook-cli.ts", import.meta.url),
);

function makePreToolUsePayload(
  name: string,
  args: Record<string, unknown>,
): string {
  return JSON.stringify({
    hookEventName: "PreToolUse",
    toolCall: {
      id: "call_1",
      name,
      args,
    },
  });
}

describe("evaluatePreToolUse", () => {
  it("denies invoke_subagent when Prompt misses required sections", () => {
    const errors: unknown[] = [];
    const decision = evaluatePreToolUse(
      makePreToolUsePayload("invoke_subagent", {
        TypeName: "lynx",
        Role: "Codebase Researcher",
        Prompt: "**SUMMARY:** Find foo\n**CONTEXT:** Bar",
      }),
      { contextWordLimit: 200, promptWordLimit: 500 },
      (err) => errors.push(err),
    );
    assert.equal(decision.decision, "deny");
    assert.ok("reason" in decision);
    assert.ok(decision.reason.includes("Subagent prompt format error"));
    assert.ok(decision.reason.includes("ACCEPTANCE"));
    assert.deepEqual(errors, []);
  });

  it("denies invoke_subagent when Prompt is an empty string", () => {
    const decision = evaluatePreToolUse(
      makePreToolUsePayload("invoke_subagent", {
        TypeName: "lynx",
        Prompt: "",
      }),
    );
    assert.equal(decision.decision, "deny");
    assert.ok("reason" in decision);
    assert.ok(decision.reason.includes("SUMMARY"));
  });

  it("allows invoke_subagent when Prompt has SUMMARY, CONTEXT, and ACCEPTANCE", () => {
    const errors: unknown[] = [];
    const decision = evaluatePreToolUse(
      makePreToolUsePayload("invoke_subagent", {
        TypeName: "lynx",
        Role: "Codebase Researcher",
        Prompt: [
          "**SUMMARY:** Find auth handlers.",
          "**CONTEXT:** Need locations of login endpoints in src/.",
          "**ACCEPTANCE:** Report file paths and function names.",
        ].join("\n\n"),
      }),
      { contextWordLimit: 200, promptWordLimit: 500 },
      (err) => errors.push(err),
    );
    assert.deepEqual(decision, { decision: "allow" });
    assert.deepEqual(errors, []);
  });

  it("allows non-invoke_subagent tool calls without error", () => {
    const errors: unknown[] = [];
    const decision = evaluatePreToolUse(
      makePreToolUsePayload("run_command", { CommandLine: "ls" }),
      {},
      (err) => errors.push(err),
    );
    assert.deepEqual(decision, { decision: "allow" });
    assert.deepEqual(errors, []);
  });

  it("allows when hookEventName is not PreToolUse or Prompt is omitted", () => {
    assert.deepEqual(
      evaluatePreToolUse(
        JSON.stringify({
          hookEventName: "PostToolUse",
          toolCall: { id: "1", name: "invoke_subagent", args: { Prompt: "" } },
        }),
      ),
      { decision: "allow" },
    );
    assert.deepEqual(
      evaluatePreToolUse(
        makePreToolUsePayload("invoke_subagent", { TypeName: "lynx" }),
      ),
      { decision: "allow" },
    );
  });

  it("fails open and reports error on malformed JSON or invalid payload", () => {
    for (const badInput of ["", "{bad json", "null", "[]", '"str"']) {
      const errors: unknown[] = [];
      const decision = evaluatePreToolUse(badInput, {}, (err) =>
        errors.push(err),
      );
      assert.deepEqual(decision, { decision: "allow" });
      assert.equal(errors.length, 1);
    }
  });

  it("fails open and calls onError when PreToolUse misses toolCall or toolCall is not an object", () => {
    const payloads = [
      { hookEventName: "PreToolUse" },
      { hookEventName: "PreToolUse", toolCall: null },
      { hookEventName: "PreToolUse", toolCall: 123 },
      { hookEventName: "PreToolUse", toolCall: [] },
    ];
    for (const payload of payloads) {
      const errors: unknown[] = [];
      const decision = evaluatePreToolUse(JSON.stringify(payload), {}, (err) =>
        errors.push(err),
      );
      assert.deepEqual(decision, { decision: "allow" });
      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof Error);
      assert.ok(errors[0].message.includes("toolCall"));
    }
  });

  it("allows invoke_subagent without error when args is non-object or Prompt is non-string", () => {
    const payloads = [
      {
        hookEventName: "PreToolUse",
        toolCall: { id: "1", name: "invoke_subagent", args: null },
      },
      {
        hookEventName: "PreToolUse",
        toolCall: { id: "1", name: "invoke_subagent", args: "bad" },
      },
      {
        hookEventName: "PreToolUse",
        toolCall: { id: "1", name: "invoke_subagent", args: [] },
      },
      {
        hookEventName: "PreToolUse",
        toolCall: { id: "1", name: "invoke_subagent", args: { Prompt: 123 } },
      },
      {
        hookEventName: "PreToolUse",
        toolCall: { id: "1", name: "invoke_subagent", args: { Prompt: null } },
      },
    ];
    for (const payload of payloads) {
      const errors: unknown[] = [];
      const decision = evaluatePreToolUse(JSON.stringify(payload), {}, (err) =>
        errors.push(err),
      );
      assert.deepEqual(decision, { decision: "allow" });
      assert.deepEqual(errors, []);
    }
  });
});

describe("hook-cli direct entrypoint", () => {
  it("detects direct execution only when argv1 matches module path", () => {
    assert.equal(isDirectEntrypoint(import.meta.url, undefined), false);
    assert.equal(isDirectEntrypoint(import.meta.url, ""), false);
  });

  it("exits 0 with allow JSON and writes to stderr on malformed stdin", () => {
    const res = spawnSync("bun", ["run", HOOK_CLI_PATH], {
      input: "{not-json",
      encoding: "utf-8",
    });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout), { decision: "allow" });
    assert.ok(res.stderr.length > 0);
  });

  it("exits 0 with deny JSON and empty stderr on invalid invoke_subagent Prompt", () => {
    const res = spawnSync("bun", ["run", HOOK_CLI_PATH], {
      input: makePreToolUsePayload("invoke_subagent", {
        Prompt: "just some text",
      }),
      encoding: "utf-8",
    });
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    const parsed = JSON.parse(res.stdout) as {
      decision: string;
      reason?: string;
    };
    assert.equal(parsed.decision, "deny");
    assert.ok(parsed.reason?.includes("Subagent prompt format error"));
  });
});
