import { log } from "../../utils/logger.js";
import type {
  SubagentDriver,
  SubagentProgress,
  SubagentRequest,
  SubagentResult,
} from "./driver.js";
import type { RunLog } from "./run-log.js";

/** Parent signal, optional timeout, and progress hooks for one run. */
export interface SubagentRunContext {
  signal: AbortSignal;
  timeoutMs?: number;
  onProgress?: (progress: SubagentProgress) => void;
  log?: RunLog;
}

async function awaitDriver(
  driver: SubagentDriver,
  request: SubagentRequest,
  ctx: SubagentRunContext,
  signal: AbortSignal,
): Promise<SubagentResult> {
  try {
    return await driver.run(request, {
      signal,
      onProgress: ctx.onProgress,
      log: ctx.log,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "error", text: "", errorMessage: message };
  }
}

/** Run a child under the parent signal; failures become error variants. */
export async function runSubagent(
  driver: SubagentDriver,
  request: SubagentRequest,
  ctx: SubagentRunContext,
): Promise<SubagentResult> {
  const timeoutMs = ctx.timeoutMs;
  if (timeoutMs === undefined) {
    return awaitDriver(driver, request, ctx, ctx.signal);
  }

  const controller = new AbortController();
  let parentAborted = ctx.signal.aborted;
  let timedOut = false;
  const onParentAbort = (): void => {
    parentAborted = true;
    controller.abort();
  };
  if (parentAborted) {
    controller.abort();
  } else {
    ctx.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (parentAborted) return;
    timedOut = true;
    log.warn({
      hook: "subagent-run",
      event: "subagent_timeout",
      agent: request.agent,
      timeoutMs,
    });
    controller.abort();
  }, timeoutMs);
  timer.unref();

  try {
    const result = await awaitDriver(driver, request, ctx, controller.signal);
    if (!timedOut) return result;
    return { kind: "timeout", text: result.text };
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onParentAbort);
  }
}
