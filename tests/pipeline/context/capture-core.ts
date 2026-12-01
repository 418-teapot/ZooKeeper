import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../src/core/context/message-parts.js";
import { LINE_START_REF_PREFIX } from "../../../src/core/context/view-refs.js";
import type { ViewToolPartCapture } from "./types.js";

const TOOL_OUTPUT_PREVIEW = 80;

const PRUNE_PLACEHOLDERS = [
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
];

export function captureToolOutput(
  output: string | undefined,
): ViewToolPartCapture {
  if (typeof output !== "string" || output.length === 0) {
    return { output: "", pruned: false, input: null, inputPruned: false };
  }
  const stripped = output.replace(LINE_START_REF_PREFIX, "");
  if (stripped.startsWith(PRUNED_TOOL_OUTPUT_REPLACEMENT)) {
    return { output, pruned: true, input: null, inputPruned: false };
  }
  return {
    output: output.slice(0, TOOL_OUTPUT_PREVIEW),
    pruned: false,
    input: null,
    inputPruned: false,
  };
}

export function captureToolInput(input: unknown): {
  input: string | null;
  inputPruned: boolean;
} {
  if (input == null) return { input: null, inputPruned: false };
  if (
    typeof input === "string" &&
    input === PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
  ) {
    return { input, inputPruned: true };
  }
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    const values = Object.values(record);
    if (
      values.length > 0 &&
      values.every((v) => PRUNE_PLACEHOLDERS.includes(v as string))
    ) {
      return {
        input: JSON.stringify(record).slice(0, TOOL_OUTPUT_PREVIEW),
        inputPruned: true,
      };
    }
  }
  const preview =
    typeof input === "string"
      ? input.slice(0, TOOL_OUTPUT_PREVIEW)
      : JSON.stringify(input).slice(0, TOOL_OUTPUT_PREVIEW);
  return { input: preview, inputPruned: false };
}
