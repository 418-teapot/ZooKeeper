import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyNudge,
  type NudgeContext,
  type NudgeRule,
} from "../../../src/core/nudge.js";

function makeContext(
  output: { output?: string },
  rules: NudgeRule[],
  overrides: Partial<NudgeContext> = {},
): NudgeContext {
  return {
    hook: "test-hook",
    sessionID: "s1",
    callID: "c1",
    tool: "edit",
    output,
    rules,
    ...overrides,
  };
}

describe("applyNudge — injection", () => {
  it("appends the text after a blank line", async () => {
    const output: { output?: string } = { output: "original" };
    await applyNudge(
      makeContext(output, [
        { matches: () => true, text: () => "NUDGE", event: "injected" },
      ]),
    );
    assert.equal(output.output, "original\n\nNUDGE");
  });

  it("starts from an empty string when output is absent", async () => {
    const output: { output?: string } = {};
    await applyNudge(
      makeContext(output, [
        { matches: () => true, text: () => "NUDGE", event: "injected" },
      ]),
    );
    assert.equal(output.output, "\n\nNUDGE");
  });

  it("runs an async text provider and still injects", async () => {
    const output: { output?: string } = { output: "original" };
    const result = applyNudge(
      makeContext(output, [
        {
          matches: () => true,
          text: async () => {
            await Promise.resolve();
            return "ASYNC";
          },
          event: "injected",
        },
      ]),
    );
    assert.ok(result instanceof Promise, "async text returns a promise");
    await result;
    assert.equal(output.output, "original\n\nASYNC");
  });

  it("mutates synchronously (returns void) for a sync text provider", () => {
    const output: { output?: string } = { output: "original" };
    const result = applyNudge(
      makeContext(output, [
        { matches: () => true, text: () => "SYNC", event: "injected" },
      ]),
    );
    assert.equal(result, undefined);
    assert.equal(output.output, "original\n\nSYNC");
  });
});

describe("applyNudge — tool gate", () => {
  it("lowercases the tool name before matching", async () => {
    const output: { output?: string } = { output: "original" };
    await applyNudge(
      makeContext(
        output,
        [
          {
            matches: (tool) => tool === "subagent",
            text: () => "NUDGE",
            event: "injected",
          },
        ],
        { tool: "SubAgent" },
      ),
    );
    assert.equal(output.output, "original\n\nNUDGE");
  });

  it("leaves output unchanged when no rule matches", async () => {
    const output: { output?: string } = { output: "original" };
    await applyNudge(
      makeContext(output, [
        { matches: () => false, text: () => "NUDGE", event: "injected" },
      ]),
    );
    assert.equal(output.output, "original");
  });

  it("picks the first matching rule", async () => {
    const output: { output?: string } = { output: "original" };
    await applyNudge(
      makeContext(output, [
        {
          matches: (tool) => tool === "edit",
          text: () => "FIRST",
          event: "first",
        },
        {
          matches: () => true,
          text: () => "SECOND",
          event: "second",
        },
      ]),
    );
    assert.equal(output.output, "original\n\nFIRST");
  });
});

describe("applyNudge — guards", () => {
  it("blocks injection when a guard returns a skip", async () => {
    const output: { output?: string } = { output: "original" };
    let textCalled = false;
    await applyNudge(
      makeContext(output, [
        {
          matches: () => true,
          guards: [
            () => ({ event: "thing_skipped", fields: { reason: "no_output" } }),
          ],
          text: () => {
            textCalled = true;
            return "NUDGE";
          },
          event: "injected",
        },
      ]),
    );
    assert.equal(output.output, "original");
    assert.equal(textCalled, false, "text must not run when a guard blocks");
  });

  it("blocks injection when the guard carries no event", async () => {
    const output: { output?: string } = { output: "original" };
    await applyNudge(
      makeContext(output, [
        {
          matches: () => true,
          guards: [() => ({})],
          text: () => "NUDGE",
          event: "injected",
        },
      ]),
    );
    assert.equal(output.output, "original");
  });

  it("runs guards in order and stops at the first blocker", async () => {
    const output: { output?: string } = { output: "original" };
    const order: string[] = [];
    await applyNudge(
      makeContext(output, [
        {
          matches: () => true,
          guards: [
            () => {
              order.push("g1");
              return null;
            },
            () => {
              order.push("g2");
              return { event: "second_skipped" };
            },
            () => {
              order.push("g3");
              return null;
            },
          ],
          text: () => "NUDGE",
          event: "injected",
        },
      ]),
    );
    assert.deepEqual(order, ["g1", "g2"]);
    assert.equal(output.output, "original");
  });

  it("injects when every guard passes", async () => {
    const output: { output?: string } = { output: "original" };
    await applyNudge(
      makeContext(output, [
        {
          matches: () => true,
          guards: [() => null, () => null],
          text: () => "NUDGE",
          event: "injected",
        },
      ]),
    );
    assert.equal(output.output, "original\n\nNUDGE");
  });
});
