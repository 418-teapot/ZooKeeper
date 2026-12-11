import type {
  SessionShutdownEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type AnyExtensionServiceDefinition,
  type AnySessionServiceDefinition,
  type CleanupReport,
  createLifecycleKernel,
  type ExtensionScope,
  type ServiceMap,
  type WorkPermit,
} from "../../core/lifecycle/index.js";
import { normalizeSessionID } from "../../core/session/id.js";
import {
  createSessionLifecycle,
  type SessionLifecycle,
} from "../../core/session/lifecycle.js";
import type { SessionResourceCatalog } from "../../core/session/resources.js";
import {
  createPiLifecycleMapping,
  type PiLifecycleOutcome,
} from "./lifecycle.js";

/** Reason recorded when the extension shuts its runtime down. */
export const PI_SHUTDOWN_REASON = "session_shutdown";

/** Stop reason the pi SDK reports for a disposed session. */
export const SDK_STOP_REASON = "sdk.session.dispose";

/** Service definitions and catalogs the wiring binds. */
export interface PiLifecycleWiringOptions<
  Extension extends readonly AnyExtensionServiceDefinition[],
  Session extends readonly AnySessionServiceDefinition[],
> {
  readonly extensionServices: Extension;
  readonly sessionServices: Session;
  readonly sessionCatalog: SessionResourceCatalog;
  getSessionID?(ctx?: unknown): string | undefined;
}

/** Raised when work needs an extension scope that already stopped. */
export class PiLifecycleStoppedError extends Error {
  constructor() {
    super("pi 扩展生命周期作用域已停止");
    this.name = "PiLifecycleStoppedError";
  }
}

/** Runs work inside a session scope. */
export interface PiSessionWorkRunner<
  Session extends
    readonly AnySessionServiceDefinition[] = readonly AnySessionServiceDefinition[],
> {
  runSession<T>(
    ctx: unknown,
    work: (permit: WorkPermit, services: ServiceMap<Session>) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
}

/** Extension and session scopes exposed to the pi host. */
export interface PiLifecycleWiring<
  Extension extends
    readonly AnyExtensionServiceDefinition[] = readonly AnyExtensionServiceDefinition[],
  Session extends
    readonly AnySessionServiceDefinition[] = readonly AnySessionServiceDefinition[],
> extends PiSessionWorkRunner<Session> {
  runControl<T>(
    ctx: unknown,
    work: (permit: WorkPermit) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  activateExtension(): Promise<ExtensionScope<ServiceMap<Extension>>>;
  ensureSession(ctx?: unknown): Promise<boolean>;
  startSession(event: unknown, ctx?: unknown): Promise<PiLifecycleOutcome>;
  stopExtension(event: unknown): Promise<CleanupReport>;
}

/** Binds the lifecycle kernel and session resources to pi events. */
export function createPiLifecycleWiring<
  const Extension extends readonly AnyExtensionServiceDefinition[],
  const Session extends readonly AnySessionServiceDefinition[],
>(
  options: PiLifecycleWiringOptions<Extension, Session>,
): PiLifecycleWiring<Extension, Session> {
  const kernel = createLifecycleKernel({
    extension: options.extensionServices,
    session: options.sessionServices,
  });
  const lifecycle: SessionLifecycle<Session> = createSessionLifecycle(
    kernel,
    options.sessionCatalog,
  );
  const mapping = createPiLifecycleMapping(lifecycle);

  function readSessionID(ctx?: unknown): string | undefined {
    try {
      return normalizeSessionID(options.getSessionID?.(ctx)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async function activateExtension(): Promise<
    ExtensionScope<ServiceMap<Extension>>
  > {
    const scope = await kernel.ensureExtension();
    if (scope === null) throw new PiLifecycleStoppedError();
    return scope as ExtensionScope<ServiceMap<Extension>>;
  }

  async function ensureSession(ctx?: unknown): Promise<boolean> {
    const sessionID = readSessionID(ctx);
    if (sessionID === undefined) return false;
    return (await lifecycle.ensureSession(sessionID)) !== null;
  }

  async function runSession<T>(
    ctx: unknown,
    work: (permit: WorkPermit, services: ServiceMap<Session>) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const sessionID = readSessionID(ctx);
    if (sessionID === undefined) return undefined;
    return lifecycle.runSession<T>(sessionID, work, signal);
  }

  async function runControl<T>(
    ctx: unknown,
    work: (permit: WorkPermit, services: ServiceMap<Session>) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const sessionID = readSessionID(ctx);
    if (sessionID === undefined) return undefined;
    return lifecycle.runControl<T>(sessionID, work, signal);
  }

  async function startSession(
    event: unknown,
    ctx?: unknown,
  ): Promise<PiLifecycleOutcome> {
    const payload = event as { reason?: unknown } | undefined;
    if (typeof payload?.reason === "string") {
      const sessionID = readSessionID(ctx);
      return await mapping.sessionStart(payload as SessionStartEvent, {
        sessionManager: { getSessionId: () => sessionID },
      });
    }
    await ensureSession(ctx);
    return { action: "none" };
  }

  async function stopExtension(event: unknown): Promise<CleanupReport> {
    const payload = event as { type?: unknown; reason?: unknown } | undefined;
    const report =
      payload?.type === "session_shutdown" && typeof payload.reason === "string"
        ? (await mapping.sessionShutdown(payload as SessionShutdownEvent))
            .report
        : await lifecycle.releaseRuntime(PI_SHUTDOWN_REASON);
    return report;
  }

  return {
    activateExtension,
    ensureSession,
    runSession,
    runControl,
    startSession,
    stopExtension,
  };
}
