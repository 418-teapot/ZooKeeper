import {
  type AnyExtensionServiceDefinition,
  type AnySessionServiceDefinition,
  type CleanupReport,
  createLifecycleKernel,
  type ExtensionScope,
  type LifecycleKernel,
  type ServiceMap,
  type SessionScope,
  type WorkPermit,
} from "../../core/lifecycle/index.js";
import { normalizeSessionID } from "../../core/session/id.js";
import {
  createSessionLifecycle,
  type SessionLifecycle,
} from "../../core/session/lifecycle.js";
import type { SessionResourceCatalog } from "../../core/session/resources.js";
import { log } from "../../utils/logger.js";
import {
  createOpenCodeLifecycleMapping,
  type OpenCodeLifecycleOutcome,
  openCodeEventSessionID,
} from "./lifecycle.js";

/** Service declarations and resource catalog the lifecycle kernel loads. */
export interface OpenCodeLifecycleWiringOptions<
  Extension extends readonly AnyExtensionServiceDefinition[],
  Session extends readonly AnySessionServiceDefinition[],
> {
  readonly extensionServices: Extension;
  readonly sessionServices: Session;
  readonly sessionCatalog: SessionResourceCatalog;
}

/** Runs work inside a session scope; a stopped scope yields undefined. */
export interface SessionWorkRunner {
  runSession<T>(
    sessionID: string | null | undefined,
    work: (permit: WorkPermit) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
}

/** Raised when extension work starts after the lifecycle scope stopped. */
export class OpenCodeLifecycleStoppedError extends Error {
  constructor() {
    super("OpenCode 扩展生命周期作用域已停止");
    this.name = "OpenCodeLifecycleStoppedError";
  }
}

/** Lifecycle surface that owns the kernel, session scopes, and cleanup. */
export interface OpenCodeLifecycleWiring<
  Extension extends
    readonly AnyExtensionServiceDefinition[] = readonly AnyExtensionServiceDefinition[],
  Session extends
    readonly AnySessionServiceDefinition[] = readonly AnySessionServiceDefinition[],
> extends SessionWorkRunner {
  activateExtension(): Promise<ExtensionScope<ServiceMap<Extension>>>;
  hasSession(sessionID: string | null | undefined): boolean;
  ensureSession(
    sessionID: string | null | undefined,
  ): Promise<SessionScope<ServiceMap<Session>> | null>;
  handleEvent(event: unknown): Promise<OpenCodeLifecycleOutcome>;
  dispose(): Promise<CleanupReport>;
}

function logCleanupFailures(report: CleanupReport): void {
  for (const failure of report.errors) {
    log.warn({
      hook: "plugin",
      event: "cleanup_failed",
      scope: failure.scope,
      service: failure.service,
      ...(failure.sessionID === undefined
        ? {}
        : { sessionId: failure.sessionID }),
      error: String(failure.error),
    });
  }
}

/** Builds the lifecycle wiring; cleanup failures are logged, not thrown. */
export function createOpenCodeLifecycleWiring<
  const Extension extends readonly AnyExtensionServiceDefinition[],
  const Session extends readonly AnySessionServiceDefinition[],
>(
  options: OpenCodeLifecycleWiringOptions<Extension, Session>,
): OpenCodeLifecycleWiring<Extension, Session> {
  const kernel: LifecycleKernel<Extension, Session> = createLifecycleKernel({
    extension: options.extensionServices,
    session: options.sessionServices,
  });
  const lifecycle: SessionLifecycle<Session> = createSessionLifecycle(
    kernel,
    options.sessionCatalog,
  );
  const mapping = createOpenCodeLifecycleMapping(lifecycle);
  const activeSessions = new Set<string>();

  async function activateExtension(): Promise<
    ExtensionScope<ServiceMap<Extension>>
  > {
    const scope = await kernel.ensureExtension();
    if (scope === null) throw new OpenCodeLifecycleStoppedError();
    return scope as ExtensionScope<ServiceMap<Extension>>;
  }

  function hasSession(sessionID: string | null | undefined): boolean {
    const id = normalizeSessionID(sessionID);
    return id !== null && activeSessions.has(id);
  }

  async function handleEvent(
    event: unknown,
  ): Promise<OpenCodeLifecycleOutcome> {
    const outcome = await mapping.handleEvent(event);
    if (outcome.action === "start" && outcome.started) {
      const id = normalizeSessionID(openCodeEventSessionID(event));
      if (id !== null) activeSessions.add(id);
    } else if (outcome.action === "stop-session") {
      const id = normalizeSessionID(outcome.sessionID);
      if (id !== null) activeSessions.delete(id);
      logCleanupFailures(outcome.report);
    }
    return outcome;
  }

  async function dispose(): Promise<CleanupReport> {
    activeSessions.clear();
    const report = await mapping.dispose();
    logCleanupFailures(report);
    return report;
  }

  return {
    activateExtension,
    hasSession,
    ensureSession: async (sessionID) => {
      const scope = await lifecycle.ensureSession(sessionID);
      if (scope !== null) activeSessions.add(scope.sessionID);
      return scope;
    },
    runSession: <T>(
      sessionID: string | null | undefined,
      work: (permit: WorkPermit) => T | Promise<T>,
      signal?: AbortSignal,
    ) =>
      lifecycle.runSession<T>(
        sessionID,
        (permit) => {
          activeSessions.add(permit.sessionID);
          return work(permit);
        },
        signal,
      ),
    handleEvent,
    dispose,
  };
}
