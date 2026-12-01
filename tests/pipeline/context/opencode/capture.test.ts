import { describe, expect, test } from "bun:test";
import type { ContextMessageEntry } from "../../../../src/adapters/opencode/types.js";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../../src/core/context/message-parts.js";
import { captureMessage } from "./capture.js";

function toolEntry(output: string, input: unknown = "ls"): ContextMessageEntry {
  const parts = [
    { type: "tool", tool: "bash", state: { input, output } },
  ] as unknown as ContextMessageEntry["parts"];
  return { info: { role: "assistant", id: "m-1" }, parts };
}

describe("captureMessage — pruned tool-output classification", () => {
  test("placeholder prefixed by `[mN] ` is classified as pruned", () => {
    const prefixed = `[m4] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`;
    const capture = captureMessage(toolEntry(prefixed));
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].pruned).toBe(true);
    expect(capture.toolParts[0].output).toBe(prefixed);
  });

  test("ordinary tool output (with or without `[mN] ` prefix) is not pruned", () => {
    const plain = "[m2] total 12\ndrwxr-xr-x 2 root root 4096 Aug 17 .";
    const capture = captureMessage(toolEntry(plain));
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].pruned).toBe(false);
    expect(capture.toolParts[0].output).toBe(plain.slice(0, 80));
  });

  test("bare placeholder (no `[mN] ` prefix) is classified as pruned", () => {
    const capture = captureMessage(toolEntry(PRUNED_TOOL_OUTPUT_REPLACEMENT));
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].pruned).toBe(true);
    expect(capture.toolParts[0].output).toBe(PRUNED_TOOL_OUTPUT_REPLACEMENT);
  });

  test("object input wrapping the error placeholder is classified as inputPruned", () => {
    const capture = captureMessage(
      toolEntry("ok", { pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT }),
    );
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].inputPruned).toBe(true);
    expect(capture.toolParts[0].input).toBe(
      JSON.stringify({ pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT }).slice(
        0,
        80,
      ),
    );
  });
});
