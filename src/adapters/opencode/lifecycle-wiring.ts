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
import { isRecord } from "../../core/records.js";
import {
  createSessionLifecycle,
  type SessionLifecycle,
} from "../../core/session/lifecycle.js";
import type { SessionResourceCatalog } from "../../core/session/resources.js";
import type { ToolCallContext, ToolResult } from "../../core/unit.js";
import { log } from "../../utils/logger.js";
import {
  createOpenCodeLifecycleMapping,
  type OpenCodeLifecycleOutcome,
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
  ensureSession(
    sessionID: string | null | undefined,
  ): Promise<SessionScope<ServiceMap<Session>> | null>;
  handleEvent(event: unknown): Promise<OpenCodeLifecycleOutcome>;
  dispose(): Promise<CleanupReport>;
}

function normalizeSessionID(
  sessionID: string | null | undefined,
): string | null {
  if (typeof sessionID !== "string") return null;
  return sessionID.trim() === "" ? null : sessionID;
}

type HookHandler = (...args: unknown[]) => unknown;

function sessionIDOfArgs(args: readonly unknown[]): string | null {
  const input = args[0] as { sessionID?: unknown } | undefined;
  if (typeof input?.sessionID === "string") return input.sessionID;

  const output = args[1] as { messages?: unknown } | undefined;
  const first = Array.isArray(output?.messages)
    ? output.messages[0]
    : undefined;
  const id = (first as { info?: { sessionID?: unknown } } | undefined)?.info
    ?.sessionID;
  return typeof id === "string" ? id : null;
}

// OpenCode fires these hooks without a session; runSession drops them.
const SESSIONLESS_HOOKS: ReadonlySet<string> = new Set([
  "config",
  "tool.definition",
]);

const SESSION_OPTIONAL_HOOKS: ReadonlySet<string> = new Set([
  "experimental.chat.system.transform",
]);

const SESSION_EVENTS: ReadonlySet<string> = new Set([
  "message.updated",
  "session.error",
  "session.idle",
]);

function eventSessionID(event: unknown): string | null {
  const properties = (event as { properties?: unknown } | null | undefined)
    ?.properties as
    | { sessionID?: unknown; info?: { sessionID?: unknown } }
    | undefined;
  const candidate = properties?.info?.sessionID ?? properties?.sessionID;
  return typeof candidate === "string" ? candidate : null;
}

type ToolExecute = (
  args: unknown,
  call: ToolCallContext,
) => Promise<ToolResult>;

type OpenCodeToolResult =
  | string
  | {
      output: string;
      metadata: Record<string, unknown>;
    };

interface OpenCodeToolContext {
  sessionID?: unknown;
  sessionId?: unknown;
  abort?: unknown;
}

interface ToolEntry {
  [metadata: string]: unknown;
  execute?: ToolExecute;
}

function toHostResult(result: ToolResult): OpenCodeToolResult {
  return isRecord(result.data)
    ? { output: result.text, metadata: result.data }
    : result.text;
}

function withSessionTool(entry: unknown, run: SessionWorkRunner): unknown {
  const tool = entry as ToolEntry | null | undefined;
  const execute = tool?.execute;
  if (typeof execute !== "function") return entry;
  return {
    ...tool,
    async execute(
      args: unknown,
      toolCtx: unknown,
    ): Promise<OpenCodeToolResult> {
      const context = (toolCtx ?? {}) as OpenCodeToolContext;
      const sessionID =
        typeof context.sessionID === "string"
          ? context.sessionID
          : typeof context.sessionId === "string"
            ? context.sessionId
            : null;
      const caller =
        context.abort instanceof AbortSignal ? context.abort : undefined;
      const result = await run.runSession(
        sessionID,
        (permit) =>
          execute(args, {
            sessionID: permit.sessionID,
            signal: permit.signal,
            permit,
          }),
        caller,
      );
      return result === undefined ? "" : toHostResult(result);
    },
  };
}

function withSessionTools(tools: unknown, run: SessionWorkRunner): unknown {
  if (typeof tools !== "object" || tools === null) return tools;
  const wrapped: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(tools)) {
    wrapped[name] = withSessionTool(entry, run);
  }
  return wrapped as Record<string, unknown>;
}

function withSessionEvents(
  handler: HookHandler,
  run: SessionWorkRunner,
): HookHandler {
  return async (...args: unknown[]) => {
    const event = (args[0] as { event?: unknown } | undefined)?.event;
    const type = (event as { type?: unknown } | null | undefined)?.type;
    if (typeof type !== "string" || !SESSION_EVENTS.has(type)) {
      return handler(...args);
    }
    return run.runSession(eventSessionID(event), (permit) =>
      handler(...args, permit),
    );
  };
}

/** Wraps host hooks so each call runs inside its session permit scope. */
export function withSessionWork<T extends Record<string, unknown>>(
  hooks: T,
  run: SessionWorkRunner,
): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hooks)) {
    if (key === "tool") {
      wrapped.tool = withSessionTools(value, run);
      continue;
    }
    if (typeof value !== "function" || SESSIONLESS_HOOKS.has(key)) {
      wrapped[key] = value;
      continue;
    }
    const handler = value as HookHandler;
    if (key === "event") {
      wrapped.event = withSessionEvents(handler, run);
      continue;
    }
    wrapped[key] = async (...args: unknown[]) => {
      const sessionID = sessionIDOfArgs(args);
      if (
        SESSION_OPTIONAL_HOOKS.has(key) &&
        normalizeSessionID(sessionID) === null
      ) {
        return handler(...args, undefined);
      }
      return run.runSession(sessionID, (permit) => handler(...args, permit));
    };
  }
  return wrapped as T;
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

  async function activateExtension(): Promise<
    ExtensionScope<ServiceMap<Extension>>
  > {
    const scope = await kernel.ensureExtension();
    if (scope === null) throw new OpenCodeLifecycleStoppedError();
    return scope as ExtensionScope<ServiceMap<Extension>>;
  }

  async function handleEvent(
    event: unknown,
  ): Promise<OpenCodeLifecycleOutcome> {
    const outcome = await mapping.handleEvent(event);
    if (outcome.action === "stop-session") logCleanupFailures(outcome.report);
    return outcome;
  }

  async function dispose(): Promise<CleanupReport> {
    const report = await mapping.dispose();
    logCleanupFailures(report);
    return report;
  }

  return {
    activateExtension,
    ensureSession: (sessionID) => lifecycle.ensureSession(sessionID),
    runSession: <T>(
      sessionID: string | null | undefined,
      work: (permit: WorkPermit) => T | Promise<T>,
      signal?: AbortSignal,
    ) => lifecycle.runSession<T>(sessionID, work, signal),
    handleEvent,
    dispose,
  };
}
