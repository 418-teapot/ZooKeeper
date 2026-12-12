import type {
  OpenCodeAssistantMessage,
  OpenCodeAssistantPart,
  OpenCodeMessage,
  OpenCodeMessageMetadata,
  OpenCodeMetadataUsage,
  OpenCodeReasoningPart,
  OpenCodeTextPart,
  OpenCodeToolCallPart,
  OpenCodeToolMessage,
  OpenCodeToolResultPart,
  OpenCodeUserMessage,
  OpenCodeUserPart,
} from "../../../../src/adapters/opencode/types.js";

export function textPart(text: string): OpenCodeTextPart {
  return { type: "text", text };
}

export function reasoningPart(text: string): OpenCodeReasoningPart {
  return { type: "reasoning", text };
}

export function toolCallPart(
  id: string,
  name: string,
  input: unknown,
  providerExecuted?: boolean,
): OpenCodeToolCallPart {
  return {
    type: "tool-call",
    id,
    name,
    input,
    ...(providerExecuted !== undefined ? { providerExecuted } : {}),
  };
}

export function toolResultPart(
  id: string,
  name: string,
  value: unknown,
  isError = false,
  providerExecuted?: boolean,
): OpenCodeToolResultPart {
  return {
    type: "tool-result",
    id,
    name,
    result: isError ? { type: "error", value } : { type: "text", value },
    ...(providerExecuted !== undefined ? { providerExecuted } : {}),
  };
}

export function userMsg(
  content: string | OpenCodeUserPart[],
  opts: { id?: string; metadata?: OpenCodeMessageMetadata } = {},
): OpenCodeUserMessage {
  return {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    role: "user",
    content: typeof content === "string" ? [textPart(content)] : [...content],
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  };
}

export function assistantMsg(
  content: OpenCodeAssistantPart[],
  opts: {
    id?: string;
    usage?: OpenCodeMetadataUsage;
    metadata?: OpenCodeMessageMetadata;
  } = {},
): OpenCodeAssistantMessage {
  const metadata: OpenCodeMessageMetadata | undefined =
    opts.metadata || opts.usage
      ? {
          ...(opts.metadata ?? {}),
          ...(opts.usage ? { __zooUsage: { ...opts.usage } } : {}),
        }
      : undefined;
  return {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    role: "assistant",
    content: content.map((part) => ({ ...part })),
    ...(metadata ? { metadata } : {}),
  };
}

export function toolMsg(
  content: OpenCodeToolResultPart[],
  opts: { id?: string; metadata?: OpenCodeMessageMetadata } = {},
): OpenCodeToolMessage {
  return {
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    role: "tool",
    content: content.map((part) => ({ ...part })),
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  };
}

export function compactionSummaryMsg(
  id: string,
  text: string,
): OpenCodeUserMessage {
  return userMsg(text, { id, metadata: { zooCompaction: true } });
}

export function cloneMessages(messages: OpenCodeMessage[]): OpenCodeMessage[] {
  return structuredClone(messages);
}
