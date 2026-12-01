import { log } from "../../utils/logger.js";
import type {
  SettledContribution,
  SettledInput,
  SettleRequest,
} from "./settle.js";

/** Why a settle round produced no wake. */
export type EngineSilenceReason =
  | "not-settled"
  | "budget-exhausted"
  | "awaiting-activity";

/** Wake text tagged with the name of the strategy that produced it. */
export interface Wake {
  name: string;
  text: string;
}

/**
 * Per-session wake counts; a woken strategy waits for new activity.
 */
export interface LoopSession {
  run(request: SettleRequest): Promise<Wake | null>;
  record(name: string): void;
  reset(): void;
  used(name: string): number;
}

/** Creates one loop session per session id; strategies are shared. */
export interface LoopEngine {
  createSession(sessionID: string): LoopSession;
}

/** Rejects duplicate strategy names; each session owns its counts. */
export function createLoopEngine(
  contributions: SettledContribution[],
): LoopEngine {
  const seen = new Set<string>();
  for (const { name } of contributions) {
    if (seen.has(name)) {
      throw new Error(`createLoopEngine: duplicate strategy name "${name}"`);
    }
    seen.add(name);
  }

  return {
    createSession(sessionID: string): LoopSession {
      const counts = new Map<string, number>();
      const awaiting = new Set<string>();

      const cancelled = (): null => {
        log.debug({
          hook: "loop",
          event: "settle_cancelled",
          sessionId: sessionID,
        });
        return null;
      };

      return {
        async run(request: SettleRequest): Promise<Wake | null> {
          const { cause, hadActivity, signal } = request;
          if (cause !== "settled") {
            log.debug({
              hook: "loop",
              event: "settle_interlock",
              sessionId: sessionID,
              reason: "not-settled",
            });
            return null;
          }
          if (signal.aborted) return cancelled();
          if (hadActivity) {
            awaiting.clear();
          }

          const input: SettledInput = { sessionID, hadActivity, signal };
          for (const { name, maxWakes, handle } of contributions) {
            if (signal.aborted) return cancelled();
            if (awaiting.has(name)) {
              log.debug({
                hook: "loop",
                event: "settle_interlock",
                sessionId: sessionID,
                reason: "awaiting-activity",
                handler: name,
              });
              continue;
            }
            if ((counts.get(name) ?? 0) >= maxWakes) {
              log.debug({
                hook: "loop",
                event: "settle_interlock",
                sessionId: sessionID,
                reason: "budget-exhausted",
                handler: name,
              });
              continue;
            }
            try {
              const decision = await handle(input);
              if (signal.aborted) return cancelled();
              if (decision.kind === "wake")
                return { name, text: decision.text };
              log.debug({
                hook: "loop",
                event: "settle_silent",
                sessionId: sessionID,
                handler: name,
                reason: decision.reason,
              });
            } catch (err) {
              if (signal.aborted) return cancelled();
              log.error({
                hook: "plugin",
                event: "handler_crashed",
                sessionId: sessionID,
                handler: name,
                error: String(err),
              });
            }
          }
          if (signal.aborted) return cancelled();
          return null;
        },

        record(name: string): void {
          awaiting.add(name);
          counts.set(name, (counts.get(name) ?? 0) + 1);
        },

        reset(): void {
          counts.clear();
          awaiting.clear();
        },

        used(name: string): number {
          return counts.get(name) ?? 0;
        },
      };
    },
  };
}
