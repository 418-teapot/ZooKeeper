import type { CleanupReport } from "../../core/lifecycle/index.js";
import type { SessionLifecycle } from "../../core/session/lifecycle.js";

/** Host lifecycle operations the event mapping drives for one session. */
export type OpenCodeLifecycleOperations = Pick<
  SessionLifecycle,
  "startSession" | "deleteSession" | "releaseRuntime"
>;

/** Subset of host event fields that carry a session identifier. */
export interface OpenCodeLifecycleEvent {
  readonly type?: string;
  readonly properties?: {
    readonly info?: { readonly id?: unknown };
  };
}

/** Lifecycle action the mapping reports to the event hook caller. */
export type OpenCodeLifecycleOutcome =
  | { readonly action: "none" }
  | { readonly action: "start"; readonly started: boolean }
  | {
      readonly action: "stop-session";
      readonly sessionID: string | null;
      readonly report: CleanupReport;
    }
  | { readonly action: "stop-extension"; readonly report: CleanupReport };

const START_REASON = "session.created";

/** Release reason the mapping passes when the host deletes a session. */
export const SESSION_DELETED_REASON = "session.deleted";

const DISPOSE_REASON = "dispose";

/** Reads the session identifier from a host event; missing yields null. */
export function openCodeEventSessionID(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  const id = (event as OpenCodeLifecycleEvent).properties?.info?.id;
  return typeof id === "string" ? id : null;
}

/** Maps host session events onto lifecycle start, delete, and dispose. */
export function createOpenCodeLifecycleMapping(
  lifecycle: OpenCodeLifecycleOperations,
) {
  async function handleEvent(
    event: unknown,
  ): Promise<OpenCodeLifecycleOutcome> {
    if (typeof event !== "object" || event === null) {
      return { action: "none" };
    }
    const payload = event as OpenCodeLifecycleEvent;

    if (payload.type === "session.created") {
      const started = await lifecycle.startSession(
        openCodeEventSessionID(payload),
        START_REASON,
      );
      return { action: "start", started };
    }
    if (payload.type === "session.deleted") {
      const sessionID = openCodeEventSessionID(payload);
      const report = await lifecycle.deleteSession(
        sessionID,
        SESSION_DELETED_REASON,
      );
      return { action: "stop-session", sessionID, report };
    }
    return { action: "none" };
  }

  async function dispose(): Promise<CleanupReport> {
    return lifecycle.releaseRuntime(DISPOSE_REASON);
  }

  return { handleEvent, dispose };
}
