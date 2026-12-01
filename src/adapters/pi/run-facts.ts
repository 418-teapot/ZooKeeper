import { isRecord } from "../../core/records.js";
import type {
  MessageEndFact,
  MessagePart,
  TextPart,
  ToolEndFact,
  ToolStartFact,
  Usage,
  UserMessageFact,
} from "../../core/subagent/run-log.js";

interface PiPartLike {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
  id?: unknown;
  name?: unknown;
  arguments?: unknown;
}

/** Tool call extracted from pi message content. */
export interface ToolCallBlock {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

/** pi tool result fields a tool end fact needs. */
export interface ToolEndInput {
  toolCallId?: string;
  toolName: string;
  content: unknown;
  isError: boolean;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function partsOf(content: unknown): PiPartLike[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content.filter(
    (part): part is PiPartLike => part !== null && typeof part === "object",
  );
}

/** Reads token usage; absent or invalid fields leave it undefined. */
export function projectUsage(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const input = finiteNumber(raw.input);
  const output = finiteNumber(raw.output);
  const cacheRead = finiteNumber(raw.cacheRead);
  const totalTokens = finiteNumber(raw.totalTokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/** Extracts text and thinking parts from pi message content. */
export function projectMessageParts(content: unknown): MessagePart[] {
  const parts: MessagePart[] = [];
  for (const part of partsOf(content)) {
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "thinking" && typeof part.thinking === "string") {
      parts.push({ type: "thinking", thinking: part.thinking });
    }
  }
  return parts;
}

/** Extracts text parts from pi message content. */
export function projectTextParts(content: unknown): TextPart[] {
  const parts: TextPart[] = [];
  for (const part of partsOf(content)) {
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    }
  }
  return parts;
}

/** Joins the text parts of pi message content into one string. */
export function projectMessageText(content: unknown): string {
  const texts: string[] = [];
  for (const part of partsOf(content)) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  return texts.join("");
}

/** Extracts tool call blocks from pi message content. */
export function projectToolCalls(content: unknown): ToolCallBlock[] {
  const blocks: ToolCallBlock[] = [];
  for (const part of partsOf(content)) {
    if (part.type !== "toolCall") continue;
    const name = typeof part.name === "string" ? part.name : "tool";
    blocks.push({
      ...(typeof part.id === "string" ? { id: part.id } : {}),
      name,
      args: isRecord(part.arguments) ? part.arguments : {},
    });
  }
  return blocks;
}

/** Builds a user message fact; blank text yields none. */
export function userMessageFact(
  content: unknown,
  at: number,
): UserMessageFact | undefined {
  const text = projectMessageText(content);
  if (text.trim().length === 0) return undefined;
  return { type: "user_message", at, text };
}

/** Builds a message end fact from content and usage. */
export function messageEndFact(
  content: unknown,
  usage: unknown,
  at: number,
): MessageEndFact {
  const projected = projectUsage(usage);
  return {
    type: "message_end",
    at,
    content: projectMessageParts(content),
    ...(projected !== undefined ? { usage: projected } : {}),
  };
}

/** Builds a tool start fact from a tool call block. */
export function toolStartFact(block: ToolCallBlock, at: number): ToolStartFact {
  return {
    type: "tool_start",
    at,
    ...(block.id !== undefined ? { toolCallId: block.id } : {}),
    toolName: block.name,
    args: block.args,
  };
}

/** Builds a tool end fact from a pi tool result. */
export function toolEndFact(input: ToolEndInput, at: number): ToolEndFact {
  return {
    type: "tool_end",
    at,
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
    toolName: input.toolName,
    content: projectTextParts(input.content),
    isError: input.isError,
  };
}
