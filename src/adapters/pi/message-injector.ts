import type { MessageInjector } from "../../core/ports/handoff.js";
import { log } from "../../utils/logger.js";

/** pi sender surface the injector needs. */
export interface PiMessageSender {
  /** pi throws for a mid-stream user message when deliverAs is missing. */
  sendUserMessage(
    content: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): Promise<void> | void;
}

function isThenable(value: Promise<void> | void): value is Promise<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Delivers follow-up text; a missing sender API throws. */
export function createPiMessageInjector(pi: PiMessageSender): MessageInjector {
  return {
    async inject(sessionID, text) {
      if (typeof pi?.sendUserMessage !== "function") {
        throw new Error(
          "pi sendUserMessage API 不可用，无法自动启动调查。" +
            "请确认 pi 命令上下文已正确加载。",
        );
      }
      const pending = pi.sendUserMessage(text, { deliverAs: "followUp" });
      if (isThenable(pending)) {
        void pending.catch((err: unknown) => {
          log.warn({
            hook: "debug-command",
            event: "inject_async_failed",
            sessionId: sessionID,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    },
  };
}
