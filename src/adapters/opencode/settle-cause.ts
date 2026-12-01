import type { StopCause } from "../../core/loop/index.js";
import { log } from "../../utils/logger.js";
import {
  countTurnToolCalls,
  hasUnansweredQuestion,
  type IdleMessageEntry,
  lastAssistantAborted,
} from "./message-shape.js";

interface MessagesClient {
  session?: {
    messages?: (input: { path: { id: string } }) => Promise<unknown>;
  };
}

/** Stop cause and activity flag the loop reads after a session turns idle. */
export interface IdleOutcome {
  cause: StopCause;
  hadActivity: boolean;
}

/** Source of the abort flag the classifier consumes once per idle event. */
export interface AbortRecord {
  takeAborted(): boolean;
}

/** Classifies an idle stop from host messages; unknown causes yield null. */
export async function classifyStopCause(
  client: MessagesClient | undefined,
  abortRecord: AbortRecord,
  sessionID: string,
): Promise<IdleOutcome | null> {
  if (abortRecord.takeAborted()) {
    return { cause: "aborted", hadActivity: false };
  }
  const fetchMessages = client?.session?.messages;
  if (typeof fetchMessages !== "function") {
    log.warn({
      hook: "loop",
      event: "cause_unobservable",
      sessionId: sessionID,
      reason: "session.messages unavailable",
    });
    return null;
  }
  let messages: IdleMessageEntry[];
  try {
    const res = await fetchMessages({ path: { id: sessionID } });
    const data = Array.isArray(res)
      ? res
      : (res as { data?: unknown } | undefined)?.data;
    if (!Array.isArray(data)) {
      log.warn({
        hook: "loop",
        event: "cause_unobservable",
        sessionId: sessionID,
        reason: "messages payload not an array",
      });
      return null;
    }
    messages = data as IdleMessageEntry[];
  } catch (err) {
    log.warn({
      hook: "loop",
      event: "cause_unobservable",
      sessionId: sessionID,
      reason: "messages fetch failed",
      error: String(err),
    });
    return null;
  }
  const hadActivity = countTurnToolCalls(messages) > 0;
  if (lastAssistantAborted(messages)) {
    return { cause: "aborted", hadActivity };
  }
  if (hasUnansweredQuestion(messages)) {
    return { cause: "awaiting-input", hadActivity };
  }
  return { cause: "settled", hadActivity };
}
