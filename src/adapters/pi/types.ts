import type {
  BoundaryResult,
  CustomMessageEntryDraft,
  CustomToolCallEvent,
  ToolCallEventResult,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";

export type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Text content part of a pi message. */
export interface PiTextPart {
  type: "text";
  text: string;
}

/** Image part; `data` holds base64 bytes, not a file path. */
export interface PiImagePart {
  type: "image";
  data: string;
  mimeType: string;
}

/** Content part a message body can carry. */
export type PiContentPart = PiTextPart | PiImagePart;

/** Token counts of one assistant message; `reasoning` is inside `output`. */
export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

/** Reasoning part; pi keeps it inside the assistant content. */
export interface PiThinkingPart {
  type: "thinking";
  thinking: string;
}

/** Tool call part; `arguments` are already parsed. */
export interface PiToolCallPart {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** User turn; `content` is text or image parts. */
export interface PiUserMessage {
  role: "user";
  content: string | PiContentPart[];
}

/** Assistant turn; pi streams it with a pending stop reason. */
export interface PiAssistantMessage {
  role: "assistant";
  content: (PiTextPart | PiThinkingPart | PiToolCallPart)[];
  usage?: PiUsage;
  stopReason?: string;
  timestamp?: number;
}

/** Tool result turn; it answers the `toolCallId` it names. */
export interface PiToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: PiContentPart[];
  isError: boolean;
  timestamp?: number;
}

/** Shell run pi recorded; it is not a tool result. */
export interface PiBashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  timestamp: number;
  excludeFromContext?: boolean;
}

/** Extension turn; `display` only affects terminal rendering. */
export interface PiCustomMessage {
  role: "custom";
  customType: string;
  content: string | PiContentPart[];
  display: boolean;
  details?: unknown;
  timestamp: number;
}

/** Context turn pi builds from a branch summary entry. */
export interface PiBranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string;
  timestamp: number;
}

/** Context turn pi builds from a compaction entry. */
export interface PiCompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}

/** Every turn a pi session history holds. */
export type PiAgentMessage =
  | PiUserMessage
  | PiAssistantMessage
  | PiToolResultMessage
  | PiBashExecutionMessage
  | PiCustomMessage
  | PiBranchSummaryMessage
  | PiCompactionSummaryMessage;

/** `tool_result` event pi sends after a tool ran. */
export interface PiToolResultEvent {
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  input?: Record<string, unknown>;
  content: PiContentPart[];
  isError: boolean;
}

/** Context of `tool_result`; the host reads only the session id. */
export interface PiToolResultContext {
  sessionManager?: { getSessionId(): string };
}

/** Fields a `tool_result` handler replaces; omitted fields stay. */
export type PiToolResultResult = ToolResultEventResult;

/** `tool_call` event pi sends before a tool runs. */
export type PiToolCallEvent = CustomToolCallEvent;

/** Context of `tool_call`; the host reads only the session id. */
export interface PiToolCallContext {
  sessionManager?: { getSessionId(): string };
}

/** Verdict on one call; `block` skips it, `terminate` stops after it. */
export type PiToolCallResult = ToolCallEventResult;

/** `context` event carrying the turn list pi is about to send. */
export interface PiContextEvent {
  type: "context";
  messages: PiAgentMessage[];
}

/** Context of `context`; it also exposes the active model. */
export interface PiContextHandlerContext {
  sessionManager?: { getSessionId(): string };
  model?: { id?: string; contextWindow?: number };
}

/** Turn list that replaces the request; omit it to send the original. */
export interface PiContextResult {
  messages?: PiAgentMessage[];
}

/** `message_end` event pi sends when a turn finished. */
export interface PiMessageEndEvent {
  type: "message_end";
  message: PiAgentMessage;
}

/** Replacement turn; it must keep the role of the original. */
export interface PiMessageEndResult {
  message?: PiAgentMessage;
}

/** Context of `message_end`; the host reads only the session id. */
export interface PiMessageEndContext {
  sessionManager?: { getSessionId(): string };
}

/** Context of one command run; it can read the live projection. */
export interface PiCommandContext {
  sessionManager?: {
    getSessionId(): string;
    buildSessionProjection?(): { messages: unknown[] };
  };
}

/** Entry pi appends for a custom context message. */
export type PiCustomMessageEntryDraft = CustomMessageEntryDraft;

/** Result of `beforeSettle`; the entries extend the settled turn. */
export type PiBoundaryResult = BoundaryResult;

/** Handlers the extension registers with pi at load time. */
export interface PiEventHandlers {
  beforeAgentStart(
    evt: { systemPrompt: string; messageType: "user" | "custom" },
    ctx?: unknown,
  ): Promise<{ systemPrompt: string } | undefined>;
  resourcesDiscover(
    evt?: unknown,
    ctx?: unknown,
  ): Promise<{ skillPaths: string[] } | undefined>;
  toolResult(
    event: PiToolResultEvent,
    ctx: PiToolResultContext,
  ): Promise<PiToolResultResult | undefined>;
  contextHandler(
    event: PiContextEvent,
    ctx: PiContextHandlerContext,
  ): Promise<PiContextResult | undefined>;
  messageEnd(
    event: PiMessageEndEvent,
    ctx: PiMessageEndContext,
  ): Promise<PiMessageEndResult | undefined>;
  toolCall(
    event: PiToolCallEvent,
    ctx?: PiToolCallContext,
  ): Promise<PiToolCallResult | undefined>;
  sessionStart(evt?: unknown, ctx?: unknown): Promise<void>;
  sessionShutdown(evt?: unknown, ctx?: unknown): Promise<void>;
  sessionTree(evt?: unknown, ctx?: unknown): Promise<void>;
  hasSettledHandlers: boolean;
  hasGateHandlers: boolean;
  agentEnd(evt?: unknown, ctx?: unknown): Promise<void>;
  beforeSettle(evt?: unknown, ctx?: unknown): Promise<PiBoundaryResult>;
  agentSettled(evt?: unknown, ctx?: unknown): Promise<void>;
  uiPromptStart(evt?: unknown, ctx?: unknown): Promise<void>;
  uiPromptEnd(evt?: unknown, ctx?: unknown): Promise<void>;
}
