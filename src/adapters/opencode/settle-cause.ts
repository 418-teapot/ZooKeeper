import type { StopCause } from "../../core/loop/index.js";
import { log } from "../../utils/logger.js";
import {
  countTurnToolCalls,
  hasUnansweredQuestion,
  lastAssistantAborted,
  lastIdleInterrupted,
} from "./message-shape.js";
import type { OpenCodeSessionClient, SessionMessageInfo } from "./types.js";

/** Stop cause and activity flag the loop reads after a session turns idle. */
export interface IdleOutcome {
  cause: StopCause;
  hadActivity: boolean;
}

/** Source of the abort flag the classifier consumes once per idle event. */
export interface AbortRecord {
  takeAborted(): boolean;
}

/** Classifies an idle stop from V2 context messages; unknown causes yield null. */
export async function classifyStopCause(
  client: OpenCodeSessionClient | undefined,
  abortRecord: AbortRecord,
  sessionID: string,
): Promise<IdleOutcome | null> {
  if (abortRecord.takeAborted()) {
    return { cause: "aborted", hadActivity: false };
  }
  const fetchContext = client?.session?.context;
  if (typeof fetchContext !== "function") {
    log.warn({
      hook: "loop",
      event: "cause_unobservable",
      sessionId: sessionID,
      reason: "session.context unavailable",
    });
    return null;
  }
  let messages: SessionMessageInfo[];
  try {
    const res = await fetchContext({ sessionID });
    const data = Array.isArray(res)
      ? res
      : (res as { data?: unknown } | undefined)?.data;
    if (!Array.isArray(data)) {
      log.warn({
        hook: "loop",
        event: "cause_unobservable",
        sessionId: sessionID,
        reason: "context payload not an array",
      });
      return null;
    }
    messages = data as SessionMessageInfo[];
  } catch (err) {
    log.warn({
      hook: "loop",
      event: "cause_unobservable",
      sessionId: sessionID,
      reason: "context fetch failed",
      error: String(err),
    });
    return null;
  }
  const hadActivity = countTurnToolCalls(messages) > 0;
  if (lastIdleInterrupted(messages) || lastAssistantAborted(messages)) {
    return { cause: "aborted", hadActivity };
  }
  if (hasUnansweredQuestion(messages)) {
    return { cause: "awaiting-input", hadActivity };
  }
  return { cause: "settled", hadActivity };
}
