import type {
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "./types.js";

const QUESTION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "question",
  "ask",
  "ask_user_question",
  "askuserquestion",
]);

/** Structured error types that mark an aborted assistant or idle message. */
export const ABORT_ERROR_TYPES: ReadonlySet<string> = new Set([
  "aborted",
  "interrupted",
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

function isRealUserMessage(message: SessionMessageInfo): boolean {
  return message.type === "user" && message.metadata?.zooSynthetic !== true;
}

function isUnansweredQuestionPart(part: SessionMessageAssistantTool): boolean {
  if (!QUESTION_TOOL_NAMES.has(part.name.toLowerCase())) return false;
  return part.state.status !== "completed" && part.state.status !== "error";
}

/** Reports whether the current turn leaves an interactive question open. */
export function hasUnansweredQuestion(
  messages: readonly SessionMessageInfo[],
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.type === "synthetic") continue;
    if (message.type === "user") {
      if (message.metadata?.zooSynthetic === true) continue;
      return false;
    }
    if (message.type === "assistant") {
      const parts = Array.isArray(message.content) ? message.content : [];
      for (const part of parts) {
        if (part?.type === "tool" && isUnansweredQuestionPart(part)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Reports whether the latest assistant message ended with an abort error. */
export function lastAssistantAborted(
  messages: readonly SessionMessageInfo[],
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (isRealUserMessage(message)) return false;
    if (message.type !== "assistant") continue;
    const errType = message.error?.type;
    return errType !== undefined && ABORT_ERROR_TYPES.has(errType);
  }
  return false;
}

/** Reports whether the trailing idle marker ended with interruption. */
export function lastIdleInterrupted(
  messages: readonly SessionMessageInfo[],
): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (isRealUserMessage(message)) return false;
    if (message.type !== "idle") continue;
    return (
      message.outcome === "interrupted" ||
      (message.error !== undefined && ABORT_ERROR_TYPES.has(message.error.type))
    );
  }
  return false;
}

/** Counts tool parts in assistant messages after the latest user message. */
export function countTurnToolCalls(
  messages: readonly SessionMessageInfo[],
): number {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message && isRealUserMessage(message)) {
      start = i + 1;
      break;
    }
  }
  let count = 0;
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (message?.type !== "assistant") continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    for (const part of parts) {
      if (part?.type === "tool") count += 1;
    }
  }
  return count;
}
