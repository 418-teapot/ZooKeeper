import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiContentPart,
  PiTextPart,
  PiThinkingPart,
  PiToolCallPart,
  PiToolResultMessage,
  PiUsage,
  PiUserMessage,
} from "../../../../src/adapters/pi/types.js";

export interface FixtureUserMessage extends PiUserMessage {
  id?: string;
  timestamp?: number;
}

export interface FixtureAssistantMessage extends PiAssistantMessage {
  id?: string;
  api?: string;
  provider?: unknown;
  model?: string;
}

export interface FixtureToolResultMessage extends PiToolResultMessage {
  id?: string;
}

export type FixtureAgentMessage =
  | FixtureUserMessage
  | FixtureAssistantMessage
  | FixtureToolResultMessage;

export function textPart(text: string): PiTextPart {
  return { type: "text", text };
}

export function thinkingPart(thinking: string): PiThinkingPart {
  return { type: "thinking", thinking };
}

export function toolCallPart(
  id: string,
  name: string,
  args: Record<string, unknown>,
): PiToolCallPart {
  return { type: "toolCall", id, name, arguments: args };
}

export interface UserMessageOptions {
  id?: string;
  timestamp?: number;
}

export function userMsg(
  content: string | PiContentPart[],
  opts: UserMessageOptions = {},
): FixtureUserMessage {
  const message: FixtureUserMessage = {
    role: "user",
    content: typeof content === "string" ? content : [...content],
  };
  if (opts.id !== undefined) message.id = opts.id;
  if (opts.timestamp !== undefined) message.timestamp = opts.timestamp;
  return message;
}

export interface AssistantMessageOptions {
  usage?: PiUsage;
  stopReason?: string;
  timestamp?: number;
  id?: string;
  api?: string;
  provider?: unknown;
  model?: string;
}

export function assistantMsg(
  content: PiAssistantMessage["content"],
  opts: AssistantMessageOptions = {},
): FixtureAssistantMessage {
  const message: FixtureAssistantMessage = {
    role: "assistant",
    content: content.map((block) => ({ ...block })),
    ...(opts.usage !== undefined ? { usage: { ...opts.usage } } : {}),
    ...(opts.stopReason !== undefined
      ? { stopReason: opts.stopReason }
      : { stopReason: "stop" }),
  };
  if (opts.timestamp !== undefined) message.timestamp = opts.timestamp;
  if (opts.id !== undefined) message.id = opts.id;
  if (opts.api !== undefined) message.api = opts.api;
  if (opts.provider !== undefined) message.provider = opts.provider;
  if (opts.model !== undefined) message.model = opts.model;
  return message;
}

export interface ToolResultMessageOptions {
  isError?: boolean;
  timestamp?: number;
  id?: string;
}

export function toolResultMsg(
  toolCallId: string,
  toolName: string,
  content: PiContentPart[],
  opts: ToolResultMessageOptions = {},
): FixtureToolResultMessage {
  const message: FixtureToolResultMessage = {
    role: "toolResult",
    toolCallId,
    toolName,
    content: content.map((part) => ({ ...part })),
    isError: opts.isError ?? false,
  };
  if (opts.timestamp !== undefined) message.timestamp = opts.timestamp;
  if (opts.id !== undefined) message.id = opts.id;
  return message;
}

export function cloneMessages(
  messages: FixtureAgentMessage[],
): FixtureAgentMessage[] {
  return JSON.parse(JSON.stringify(messages)) as FixtureAgentMessage[];
}

export type { PiAgentMessage };
