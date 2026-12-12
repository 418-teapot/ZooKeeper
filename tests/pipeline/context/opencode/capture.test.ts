import { describe, expect, test } from "bun:test";
import type {
  OpenCodeAssistantMessage,
  OpenCodeToolMessage,
} from "../../../../src/adapters/opencode/types.js";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../../src/core/context/message-parts.js";
import { captureMessage } from "./capture.js";

function toolResultEntry(value: string): OpenCodeToolMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        id: "c1",
        name: "bash",
        result: { type: "text", value },
      },
    ],
  };
}

function toolCallEntry(input: unknown): OpenCodeAssistantMessage {
  return {
    id: "a1",
    role: "assistant",
    content: [{ type: "tool-call", id: "c1", name: "bash", input }],
  };
}

describe("captureMessage — pruned tool classification (V2)", () => {
  test("placeholder prefixed by `[mN] ` is classified as pruned", () => {
    const prefixed = `[m4] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`;
    const capture = captureMessage(toolResultEntry(prefixed));
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].pruned).toBe(true);
    expect(capture.toolParts[0].output).toBe(prefixed);
  });

  test("ordinary tool output (with or without `[mN] ` prefix) is not pruned", () => {
    const plain = "[m2] total 12\ndrwxr-xr-x 2 root root 4096 Aug 17 .";
    const capture = captureMessage(toolResultEntry(plain));
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].pruned).toBe(false);
    expect(capture.toolParts[0].output).toBe(plain.slice(0, 80));
  });

  test("bare placeholder (no `[mN] ` prefix) is classified as pruned", () => {
    const capture = captureMessage(
      toolResultEntry(PRUNED_TOOL_OUTPUT_REPLACEMENT),
    );
    expect(capture.toolParts.length).toBe(1);
    expect(capture.toolParts[0].pruned).toBe(true);
    expect(capture.toolParts[0].output).toBe(PRUNED_TOOL_OUTPUT_REPLACEMENT);
  });

  test("object input wrapping the error placeholder is classified as inputPruned", () => {
    const capture = captureMessage(
      toolCallEntry({ pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT }),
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
