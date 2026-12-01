import type { SubagentResult } from "./driver.js";

/** Message excerpt used to pick the child's final answer. */
export interface AgentMessage {
  role: "user" | "assistant" | "toolResult";
  text: string;
  stopReason?: string;
  errored: boolean;
}

/** Return the last successful assistant text, or "" when none exists. */
export function reduceMessages(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "assistant" && !message.errored) {
      return message.text;
    }
  }
  return "";
}

/** Map a stop reason and messages to a result variant. */
export function classifyOutcome({
  stopReason,
  errorMessage,
  messages,
}: {
  stopReason?: string;
  errorMessage?: string;
  messages: AgentMessage[];
}): SubagentResult {
  const text = reduceMessages(messages);

  if (errorMessage !== undefined) {
    return { kind: "error", text, errorMessage };
  }
  if (stopReason === "aborted") {
    return { kind: "aborted", text };
  }
  if (stopReason === "error") {
    return { kind: "error", text, errorMessage: "subagent stopped with error" };
  }
  if (stopReason === "stop" && messages.length > 0) {
    return { kind: "ok", text };
  }
  return {
    kind: "error",
    text,
    errorMessage: "no usable assistant message in subagent output",
  };
}
