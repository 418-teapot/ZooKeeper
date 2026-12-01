const QUESTION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "question",
  "ask_user_question",
  "askuserquestion",
]);

/** Host error names that mark an aborted assistant message. */
export const ABORT_ERROR_NAMES: ReadonlySet<string> = new Set([
  "MessageAbortedError",
  "AbortError",
]);

/** Creates a host message ID for injected prompts so echoes can be matched. */
export function newInjectedMessageID(): string {
  const alphabet =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const time = (BigInt(Date.now()) * 4096n) & ((1n << 48n) - 1n);
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let suffix = "";
  for (const b of bytes) suffix += alphabet[b % 62];
  return `msg_${time.toString(16).padStart(12, "0")}${suffix}`;
}

/** Message fields the idle checks read from host session messages. */
export interface IdleMessageEntry {
  info?: {
    role?: string;
    error?: { name?: string };
    synthetic?: boolean;
  };
  parts?: Array<Record<string, unknown>>;
}

function getPartToolName(part: Record<string, unknown>): string | undefined {
  const name = part.tool ?? part.name ?? part.toolName;
  return typeof name === "string" ? name : undefined;
}

function isToolPart(part: Record<string, unknown>): boolean {
  const type = part.type;
  return type === "tool" || type === "tool_use" || type === "tool-invocation";
}

function isUnansweredQuestionPart(part: Record<string, unknown>): boolean {
  if (!isToolPart(part)) return false;
  const name = getPartToolName(part)?.toLowerCase();
  if (name === undefined || !QUESTION_TOOL_NAMES.has(name)) return false;
  const state = part.state as { status?: unknown } | undefined;
  return state?.status !== "completed";
}

/** Reports whether the latest assistant message leaves a question open. */
export function hasUnansweredQuestion(
  messages: readonly IdleMessageEntry[],
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const role = message?.info?.role;
    if (role === "user") {
      if (message.info?.synthetic === true) continue;
      return false;
    }
    if (role === "assistant") {
      const parts = Array.isArray(message.parts) ? message.parts : [];
      return parts.some(isUnansweredQuestionPart);
    }
  }
  return false;
}

/** Reports whether the latest assistant message ended with an abort error. */
export function lastAssistantAborted(
  messages: readonly IdleMessageEntry[],
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info;
    if (info?.role !== "assistant") continue;
    const name = info.error?.name;
    return name !== undefined && ABORT_ERROR_NAMES.has(name);
  }
  return false;
}

/** Counts named tool calls made since the latest user message. */
export function countTurnToolCalls(
  messages: readonly IdleMessageEntry[],
): number {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.info?.role === "user") {
      start = i + 1;
      break;
    }
  }
  let count = 0;
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (message?.info?.role !== "assistant") continue;
    const parts = Array.isArray(message.parts) ? message.parts : [];
    for (const part of parts) {
      if (!isToolPart(part)) continue;
      if (getPartToolName(part) !== undefined) count++;
    }
  }
  return count;
}
