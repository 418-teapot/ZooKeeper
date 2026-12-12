import type {
  OpenCodeMessage,
  OpenCodeToolResultPart,
} from "../../../../src/adapters/opencode/types.js";
import {
  isCompactionMessage,
  isSyntheticMessage,
} from "../../../../src/adapters/opencode/types.js";
import { serializeMeasuredValue } from "../../../../src/core/context/measure.js";
import { captureToolInput, captureToolOutput } from "../capture-core.js";
import type { ViewMessageCapture } from "../types.js";

const SENTINEL_PREFIXES = ["zoo-fold-b", "zoo-nudge"];

function toolResultText(part: OpenCodeToolResultPart): string {
  const result = part.result;
  if (!result || typeof result !== "object") return "";
  if (result.type === "content") {
    return result.value
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
  }
  return serializeMeasuredValue(result.value);
}

export function captureMessage(message: OpenCodeMessage): ViewMessageCapture {
  const capture: ViewMessageCapture = {
    role: message.role,
    toolParts: [],
  };

  if (isSyntheticMessage(message)) capture.synthetic = true;
  if (isCompactionMessage(message)) capture.boundary = true;

  if (message.id !== undefined) {
    const sentinel = SENTINEL_PREFIXES.find((p) => message.id?.startsWith(p));
    if (sentinel) {
      (capture as unknown as Record<string, unknown>).sentinelId = message.id;
    }
  }

  const textParts: string[] = [];
  if (message.role === "user" || message.role === "system") {
    for (const part of message.content) {
      if (part.type === "text") textParts.push(part.text);
    }
  } else if (message.role === "assistant") {
    for (const part of message.content) {
      if (part.type === "text") {
        textParts.push(part.text);
      } else if (part.type === "tool-call") {
        capture.toolParts.push({
          tool: part.name,
          output: "",
          pruned: false,
          ...captureToolInput(part.input),
        });
      } else if (part.type === "tool-result") {
        capture.toolParts.push({
          tool: part.name,
          ...captureToolOutput(toolResultText(part)),
        });
      }
    }
  } else if (message.role === "tool") {
    for (const part of message.content) {
      if (part.type === "tool-result") {
        capture.toolParts.push({
          tool: part.name,
          ...captureToolOutput(toolResultText(part)),
        });
      }
    }
  }

  if (textParts.length > 0) capture.text = textParts.join("\n");
  return capture;
}

export function captureView(messages: OpenCodeMessage[]): ViewMessageCapture[] {
  return messages.map(captureMessage);
}
