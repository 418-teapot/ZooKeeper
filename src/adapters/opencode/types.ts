import type {
  SessionMessageAgentSelected,
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
  SessionMessageAssistantTool,
  SessionMessageCompaction,
  SessionMessageCompactionCompleted,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageLocationSwitched,
  SessionMessageModelSelected,
  SessionMessageShell,
  SessionMessageSkill,
  SessionMessageSynthetic,
  SessionMessageSystem,
  SessionMessageUser,
  SessionStructuredError,
  TokenUsageInfo,
} from "@opencode/client";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import type { TokenUsage } from "../../core/context/lens.js";

export type {
  SessionMessageAgentSelected,
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
  SessionMessageAssistantTool,
  SessionMessageCompaction,
  SessionMessageCompactionCompleted,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageLocationSwitched,
  SessionMessageModelSelected,
  SessionMessageShell,
  SessionMessageSkill,
  SessionMessageSynthetic,
  SessionMessageSystem,
  SessionMessageUser,
  SessionRequestMessage,
  SessionStructuredError,
  TokenUsageInfo,
};

/** Provider-specific replay metadata keyed by provider id. */
export type OpenCodeNativeMetadata = Record<string, Record<string, unknown>>;

/** Cache control hint attached to a model request part. */
export interface OpenCodeCacheHint {
  type: "ephemeral" | "persistent";
  ttl?:
    | `${number}d`
    | `${number}h`
    | `${number}m`
    | `${number}ms`
    | `${number}s`;
}

/** Reasoning effort levels recognized by OpenCode 2 system effort parts. */
export type OpenCodeReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

/** Text content part in a request-state message. */
export interface OpenCodeTextPart {
  type: "text";
  text: string;
  cache?: OpenCodeCacheHint;
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
}

/** Reasoning effort change marker inside a system message. */
export interface OpenCodeEffortPart {
  type: "effort";
  effort?: OpenCodeReasoningEffort;
  previous?: OpenCodeReasoningEffort;
}

/** Model reasoning part inside an assistant message. */
export interface OpenCodeReasoningPart {
  type: "reasoning";
  text: string;
  encrypted?: string;
  cache?: OpenCodeCacheHint;
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
}

/** Tool call invocation part inside an assistant message. */
export interface OpenCodeToolCallPart {
  type: "tool-call";
  id: string;
  name: string;
  namespace?: string;
  input: unknown;
  providerExecuted?: boolean;
  cache?: OpenCodeCacheHint;
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
}

/** Text entry inside a structured tool-result content payload. */
export interface OpenCodeToolResultTextItem {
  type: "text";
  text: string;
}

/** File entry inside a structured tool-result content payload. */
export interface OpenCodeToolResultFileItem {
  type: "file";
  uri: string;
  mime: string;
  name?: string;
}

/** Structured result payload of a tool-result part. */
export type OpenCodeToolResultValue =
  | { type: "json"; value: unknown }
  | { type: "text"; value: unknown }
  | { type: "error"; value: unknown }
  | {
      type: "content";
      value: Array<OpenCodeToolResultTextItem | OpenCodeToolResultFileItem>;
    };

/** Tool result part inside a tool message or provider-executed assistant. */
export interface OpenCodeToolResultPart {
  type: "tool-result";
  id: string;
  name: string;
  namespace?: string;
  result: OpenCodeToolResultValue;
  providerExecuted?: boolean;
  cache?: OpenCodeCacheHint;
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
}

/** Media source payload in a request-state media part. */
export type OpenCodeMediaSource =
  | { type: "bytes"; data: Uint8Array; mediaType: string }
  | { type: "base64"; data: string; mediaType: string }
  | {
      type: "url";
      url: string;
      mediaType?: string;
      expiresAt?: number;
    }
  | { type: "ref"; provider: string; id: string; mediaType?: string };

/** Media attachment part inside a user or assistant message. */
export interface OpenCodeMediaPart {
  type: "media";
  media: {
    source: OpenCodeMediaSource;
    info?: {
      width?: number;
      height?: number;
      durationSeconds?: number;
      sampleRate?: number;
      channels?: number;
      encoding?: string;
      format?: string;
    };
    native?: OpenCodeNativeMetadata;
  };
  filename?: string;
  cache?: OpenCodeCacheHint;
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
}

/** Provider-native compaction checkpoint part inside an assistant message. */
export interface OpenCodeCompactionPart {
  type: "compaction";
  provider: string;
  id?: string;
  encrypted?: string;
  text?: string | null;
}

/** Allowed part types inside a system message. */
export type OpenCodeSystemPart = OpenCodeTextPart | OpenCodeEffortPart;

/** Allowed part types inside a user message. */
export type OpenCodeUserPart = OpenCodeTextPart | OpenCodeMediaPart;

/** Allowed part types inside an assistant message. */
export type OpenCodeAssistantPart =
  | OpenCodeTextPart
  | OpenCodeReasoningPart
  | OpenCodeToolCallPart
  | OpenCodeToolResultPart
  | OpenCodeMediaPart
  | OpenCodeCompactionPart;

/** Optional usage shape accepted inside request metadata. */
export interface OpenCodeMetadataUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: {
    read?: number;
    write?: number;
  };
  cacheRead?: number;
  cacheWrite?: number;
}

/** Request message metadata, including optional ZooKeeper annotations. */
export type OpenCodeMessageMetadata = Record<string, unknown> & {
  zooSynthetic?: boolean;
  zooCompaction?: boolean;
  __zooUsage?: OpenCodeMetadataUsage;
};

/** System request message. */
export interface OpenCodeSystemMessage {
  id?: string;
  role: "system";
  content: OpenCodeSystemPart[];
  metadata?: OpenCodeMessageMetadata;
}

/** User request message. */
export interface OpenCodeUserMessage {
  id?: string;
  role: "user";
  content: OpenCodeUserPart[];
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
  metadata?: OpenCodeMessageMetadata;
}

/** Assistant request message. */
export interface OpenCodeAssistantMessage {
  id?: string;
  role: "assistant";
  content: OpenCodeAssistantPart[];
  native?: OpenCodeNativeMetadata;
  providerMetadata?: OpenCodeNativeMetadata;
  metadata?: OpenCodeMessageMetadata;
}

/** Tool result request message. */
export interface OpenCodeToolMessage {
  id?: string;
  role: "tool";
  content: OpenCodeToolResultPart[];
  metadata?: OpenCodeMessageMetadata;
}

/** Union of all OpenCode 2 model request-state messages. */
export type OpenCodeMessage =
  | OpenCodeSystemMessage
  | OpenCodeUserMessage
  | OpenCodeAssistantMessage
  | OpenCodeToolMessage;

/** V2 session client surface used to read persisted context messages. */
export interface OpenCodeSessionClient {
  session?: {
    context?: (input: {
      sessionID: string;
    }) => Promise<SessionMessageInfo[] | { data?: SessionMessageInfo[] }>;
  };
}

/** Reports whether the message was synthesized by ZooKeeper (fold/nudge). */
export function isSyntheticMessage(
  msg: OpenCodeMessage | SessionRequestMessage | null | undefined,
): boolean {
  return msg?.metadata?.zooSynthetic === true;
}

/** Reports whether the message marks a host compaction boundary. */
export function isCompactionMessage(
  msg: OpenCodeMessage | SessionRequestMessage | null | undefined,
): boolean {
  if (!msg) return false;
  if (
    msg.metadata?.zooCompaction === true ||
    msg.metadata?.compaction === true
  ) {
    return true;
  }
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    return msg.content.some((part) => part?.type === "compaction");
  }
  return false;
}

/** Reads normalized TokenUsage from request metadata if present. */
export function readMessageUsage(
  msg: OpenCodeMessage | SessionRequestMessage | null | undefined,
): TokenUsage | undefined {
  const raw = msg?.metadata?.__zooUsage ?? msg?.metadata?.tokens;
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as OpenCodeMetadataUsage;
  return {
    input: usage.input,
    output: usage.output,
    reasoning: usage.reasoning,
    cacheRead: usage.cacheRead ?? usage.cache?.read,
    cacheWrite: usage.cacheWrite ?? usage.cache?.write,
  };
}
