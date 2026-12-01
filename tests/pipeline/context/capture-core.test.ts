import { describe, expect, test } from "bun:test";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../src/core/context/message-parts.js";
import { captureToolInput, captureToolOutput } from "./capture-core.js";

describe("captureToolOutput — pruned tool-output classification", () => {
  test("placeholder prefixed by `[mN] ` is classified as pruned", () => {
    const prefixed = `[m4] ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`;
    const capture = captureToolOutput(prefixed);
    expect(capture.pruned).toBe(true);
    expect(capture.output).toBe(prefixed);
  });

  test("ordinary tool output (with or without `[mN] ` prefix) is not pruned", () => {
    const plain = "[m2] total 12\ndrwxr-xr-x 2 root root 4096 Aug 17 .";
    const capture = captureToolOutput(plain);
    expect(capture.pruned).toBe(false);
    expect(capture.output).toBe(plain.slice(0, 80));
  });

  test("bare placeholder (no `[mN] ` prefix) is classified as pruned", () => {
    const capture = captureToolOutput(PRUNED_TOOL_OUTPUT_REPLACEMENT);
    expect(capture.pruned).toBe(true);
    expect(capture.output).toBe(PRUNED_TOOL_OUTPUT_REPLACEMENT);
  });

  test("empty / undefined output yields an empty non-pruned capture", () => {
    expect(captureToolOutput(undefined)).toEqual({
      output: "",
      pruned: false,
      input: null,
      inputPruned: false,
    });
    expect(captureToolOutput("")).toEqual({
      output: "",
      pruned: false,
      input: null,
      inputPruned: false,
    });
  });
});

describe("captureToolInput — input prune classification", () => {
  test("object input wrapping the error placeholder is classified as inputPruned", () => {
    const capture = captureToolInput({
      pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    });
    expect(capture.inputPruned).toBe(true);
    expect(capture.input).toBe(
      JSON.stringify({ pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT }).slice(
        0,
        80,
      ),
    );
  });

  test("null / undefined input yields a null preview", () => {
    expect(captureToolInput(null)).toEqual({ input: null, inputPruned: false });
    expect(captureToolInput(undefined)).toEqual({
      input: null,
      inputPruned: false,
    });
  });

  test("plain string input is previewed, not pruned", () => {
    const capture = captureToolInput("ls -la");
    expect(capture.inputPruned).toBe(false);
    expect(capture.input).toBe("ls -la");
  });
});
