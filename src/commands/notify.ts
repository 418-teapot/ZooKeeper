import { log } from "../utils/logger.js";

type NotifyTarget = {
  notify?: (sessionId: string, text: string) => Promise<void>;
};

/** Logs the failure and reports it to the session; notify errors are muted. */
export async function notifySessionError(
  target: NotifyTarget | null | undefined,
  sessionID: string,
  error: unknown,
  logHook: string,
  logEvent: string,
): Promise<void> {
  const msg = error instanceof Error ? error.message : String(error);
  log.warn({
    hook: logHook,
    event: logEvent,
    sessionId: sessionID,
    error: msg,
  });
  try {
    await target?.notify?.(sessionID, msg);
  } catch {}
}
