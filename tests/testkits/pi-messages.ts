import type {
  PiAssistantMessage,
  PiToolCallPart,
  PiToolResultMessage,
  PiUserMessage,
} from "../../src/adapters/pi/types.js";

export function textPart(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

export function imagePart(
  data = "base64",
  mimeType = "image/png",
): { type: "image"; data: string; mimeType: string } {
  return { type: "image", data, mimeType };
}

export function thinkingPart(thinking: string): {
  type: "thinking";
  thinking: string;
} {
  return { type: "thinking", thinking };
}

export function toolCallPart(
  id: string,
  name: string,
  args: Record<string, unknown>,
): PiToolCallPart {
  return { type: "toolCall", id, name, arguments: args };
}

export function userMessage(content: PiUserMessage["content"]): PiUserMessage {
  return { role: "user", content };
}

export function assistantMessage(
  content: PiAssistantMessage["content"],
  usage?: PiAssistantMessage["usage"],
): PiAssistantMessage {
  return usage === undefined
    ? { role: "assistant", content }
    : { role: "assistant", content, usage };
}

export function toolResultMessage(
  toolCallId: string,
  toolName: string,
  content: PiToolResultMessage["content"],
  isError = false,
): PiToolResultMessage {
  return { role: "toolResult", toolCallId, toolName, content, isError };
}
