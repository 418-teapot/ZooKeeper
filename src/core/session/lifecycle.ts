import type {
  AnyExtensionServiceDefinition,
  AnySessionServiceDefinition,
  CleanupReport,
  LifecycleKernel,
  ServiceMap,
  SessionScope,
  WorkPermit,
} from "../lifecycle/index.js";
import type { SessionResourceCatalog } from "./resources.js";

function normalizeSessionID(
  sessionID: string | null | undefined,
): string | null {
  if (typeof sessionID !== "string") return null;
  return sessionID.trim() === "" ? null : sessionID;
}

/** Session admission and teardown on top of the lifecycle kernel. */
export interface SessionLifecycle<
  Session extends
    readonly AnySessionServiceDefinition[] = readonly AnySessionServiceDefinition[],
> {
  ensureSession(
    sessionID: string | null | undefined,
  ): Promise<SessionScope<ServiceMap<Session>> | null>;
  startSession(
    sessionID: string | null | undefined,
    reason: string,
  ): Promise<boolean>;
  runSession<T>(
    sessionID: string | null | undefined,
    work: (permit: WorkPermit, services: ServiceMap<Session>) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  runControl<T>(
    sessionID: string | null | undefined,
    work: (permit: WorkPermit, services: ServiceMap<Session>) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  deleteSession(
    sessionID: string | null | undefined,
    reason: string,
  ): Promise<CleanupReport>;
  releaseRuntime(reason: string): Promise<CleanupReport>;
}

/** Binds the kernel to the catalog so a delete clears session records. */
export function createSessionLifecycle<
  const Extension extends readonly AnyExtensionServiceDefinition[],
  const Session extends readonly AnySessionServiceDefinition[],
>(
  kernel: LifecycleKernel<Extension, Session>,
  sessionCatalog: SessionResourceCatalog,
): SessionLifecycle<Session> {
  return {
    ensureSession: (sessionID) => kernel.ensureSession(sessionID),
    startSession: (sessionID, reason) =>
      kernel.notifySessionStart(sessionID, reason),
    runSession: (sessionID, work, signal) =>
      kernel.runSession(
        sessionID,
        (scope, permit) => work(permit, scope.services),
        signal,
      ),
    runControl: (sessionID, work, signal) =>
      kernel.runControl(
        sessionID,
        (scope, permit) => work(permit, scope.services),
        signal,
      ),
    async deleteSession(sessionID, reason) {
      const stop = await kernel.stopSession(
        sessionID,
        reason,
        "delete-session",
      );
      const id = normalizeSessionID(sessionID);
      if (id === null) return stop;
      const records = await sessionCatalog.delete(id);
      return { errors: [...stop.errors, ...records.errors] };
    },
    releaseRuntime: (reason) => kernel.stopExtension(reason),
  };
}
