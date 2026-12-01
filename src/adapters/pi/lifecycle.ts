import type {
  SessionShutdownEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { CleanupReport } from "../../core/lifecycle/index.js";
import type { SessionLifecycle } from "../../core/session/lifecycle.js";

/** Session lifecycle operations driven by pi events. */
export type PiLifecycleOperations = Pick<
  SessionLifecycle,
  "startSession" | "releaseRuntime"
>;

/** pi event context carrying the session manager. */
export interface PiLifecycleContext {
  readonly sessionManager?: {
    getSessionId?: () => string | undefined;
  };
}

/** Effect a pi lifecycle event produces for the caller. */
export type PiLifecycleOutcome =
  | { readonly action: "none" }
  | { readonly action: "start"; readonly started: boolean }
  | { readonly action: "stop-extension"; readonly report: CleanupReport };

/** Maps pi lifecycle events onto session start and runtime release. */
export function createPiLifecycleMapping(lifecycle: PiLifecycleOperations) {
  function readSessionID(ctx: PiLifecycleContext | undefined): string | null {
    return ctx?.sessionManager?.getSessionId?.() ?? null;
  }

  async function sessionStart(
    event: SessionStartEvent,
    ctx?: PiLifecycleContext,
  ): Promise<PiLifecycleOutcome> {
    const started = await lifecycle.startSession(
      readSessionID(ctx),
      event.reason,
    );
    return { action: "start", started };
  }

  async function sessionShutdown(
    event: SessionShutdownEvent,
  ): Promise<Extract<PiLifecycleOutcome, { action: "stop-extension" }>> {
    const report = await lifecycle.releaseRuntime(event.reason);
    return { action: "stop-extension", report };
  }

  async function handleEvent(
    event: unknown,
    ctx?: unknown,
  ): Promise<PiLifecycleOutcome> {
    if (typeof event !== "object" || event === null) {
      return { action: "none" };
    }
    const payload = event as { type?: unknown; reason?: unknown };
    if (typeof payload.reason !== "string") return { action: "none" };

    if (payload.type === "session_start") {
      return sessionStart(
        event as SessionStartEvent,
        ctx as PiLifecycleContext | undefined,
      );
    }
    if (payload.type === "session_shutdown") {
      return sessionShutdown(event as SessionShutdownEvent);
    }
    return { action: "none" };
  }

  return { sessionStart, sessionShutdown, handleEvent };
}
