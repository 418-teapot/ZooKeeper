import { log } from "../../utils/logger.js";
import type { LoopSession, Wake } from "./engine.js";
import type { SettleRequest } from "./settle.js";

/** Runs the settle round, then delivers the wake; null when cancelled. */
export async function commitSettle<Result>(
  loop: LoopSession,
  request: SettleRequest,
  deliver: (wake: Wake, signal: AbortSignal) => Promise<Result>,
): Promise<Result | null> {
  const { signal } = request;
  if (signal.aborted) return null;
  const wake = await loop.run(request);
  if (signal.aborted) {
    if (wake !== null) {
      log.debug({
        hook: "loop",
        event: "settle_cancelled",
        handler: wake.name,
      });
    }
    return null;
  }
  if (wake === null) return null;
  loop.record(wake.name);
  return deliver(wake, signal);
}
