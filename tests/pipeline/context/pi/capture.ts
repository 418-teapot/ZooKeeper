import { projectMessageText } from "../../../../src/adapters/pi/run-facts.js";
import type { PiAgentMessage } from "../../../../src/adapters/pi/types.js";
import { captureToolInput, captureToolOutput } from "../capture-core.js";
import type { ViewMessageCapture } from "../types.js";

export function captureMessage(message: PiAgentMessage): ViewMessageCapture {
  const capture: ViewMessageCapture = { role: message.role, toolParts: [] };
  const record = message as unknown as Record<string, unknown>;

  if (message.role === "toolResult" && message.isError === true) {
    (capture as unknown as Record<string, unknown>).isError = true;
  }
  if (record.summary === true) capture.boundary = true;

  const textParts: string[] = [];
  if (message.role === "user") {
    const content = message.content;
    if (typeof content === "string") {
      if (content.length > 0) textParts.push(content);
    } else {
      for (const part of content) {
        if (part.type === "text") textParts.push(part.text);
      }
    }
  } else if (message.role === "assistant") {
    for (const block of message.content) {
      if (block.type === "text") {
        textParts.push(block.text);
      } else if (block.type === "toolCall") {
        capture.toolParts.push({
          tool: block.name,
          output: "",
          pruned: false,
          ...captureToolInput(block.arguments),
        });
      }
    }
  } else if (message.role === "toolResult") {
    capture.toolParts.push({
      tool: message.toolName,
      ...captureToolOutput(projectMessageText(message.content)),
    });
  }

  if (textParts.length > 0) capture.text = textParts.join("\n");
  return capture;
}

export function captureView(messages: PiAgentMessage[]): ViewMessageCapture[] {
  return messages.map(captureMessage);
}
