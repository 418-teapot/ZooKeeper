import type { EventDomain } from "@opencode/plugin/promise/event";
import { commitSettle } from "../../core/loop/index.js";
import type { SessionAgentRegistry } from "../../core/session/agent.js";
import { log } from "../../utils/logger.js";
import { type OpenCodeTokenCache, parseTokenUsage } from "./hooks.js";
import type { OpenCodeLifecycleOutcome } from "./lifecycle.js";
import type { SessionWorkRunner } from "./lifecycle-wiring.js";
import { newInjectedMessageID } from "./message-shape.js";
import type { OpenCodeSessionState } from "./services.js";
import { classifyStopCause } from "./settle-cause.js";
import type { OpenCodeSubagentTracker } from "./subagent-source.js";
import type { OpenCodeTodoStore } from "./todo-store.js";
import type { OpenCodeSessionClient } from "./types.js";

/** Session lifecycle surface invoked by the V2 event stream router. */
export interface EventSessionLifecycle {
  sessionState(
    sessionID: string | null | undefined,
  ): Promise<OpenCodeSessionState | null>;
  handleEvent(event: unknown): Promise<OpenCodeLifecycleOutcome>;
}

/** Host APIs required by the OpenCode V2 event stream subscription. */
export interface OpenCodeEventContext {
  readonly event: Pick<EventDomain, "subscribe">;
  readonly session: OpenCodeSessionClient["session"] & {
    readonly prompt?: (input: {
      readonly sessionID: string;
      readonly id?: string | null;
      readonly text: string;
      readonly delivery?: "steer" | "queue" | null;
      readonly metadata?: {
        readonly zooContinuation?: boolean;
      };
    }) => Promise<unknown>;
  };
}

/** Dependencies wired into the V2 event loop. */
export interface OpenCodeEventDeps {
  readonly orchestrator?: string;
  readonly sessionAgents: SessionAgentRegistry;
  readonly resolveAgent: (sessionID: string) => string | undefined;
  readonly resolveCallerAgent?: (
    sessionID: string,
  ) => Promise<string | undefined>;
  readonly subagentTracker: OpenCodeSubagentTracker;
  readonly todoStore: OpenCodeTodoStore;
  readonly tokenCache?: OpenCodeTokenCache;
  readonly runSession: SessionWorkRunner;
  readonly sessions: EventSessionLifecycle;
}

/** Background event loop controller returned by `startEventLoop`. */
export interface OpenCodeEventLoopHandle {
  readonly done: Promise<void>;
  stop(): Promise<void>;
}

const SUBSCRIBED_EVENT_TYPES = [
  "session.created",
  "session.deleted",
  "session.agent.selected",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.inbox.enqueued",
  "session.step.started",
  "experimental.job.updated",
  "session.step.ended",
] as const;

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "DOMException")
  );
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function handleIdleEvent(
  ctx: OpenCodeEventContext,
  deps: OpenCodeEventDeps,
  sessionID: string,
  streamSignal: AbortSignal,
): Promise<void> {
  const {
    orchestrator,
    resolveAgent,
    resolveCallerAgent,
    runSession,
    sessions,
  } = deps;
  if (orchestrator === undefined || streamSignal.aborted) return;

  let agent = resolveAgent(sessionID);
  if (agent === undefined && resolveCallerAgent !== undefined) {
    agent = await resolveCallerAgent(sessionID);
  }
  if (agent !== orchestrator || streamSignal.aborted) return;

  await runSession.runSession(
    sessionID,
    async (permit) => {
      const session = await sessions.sessionState(sessionID);
      const loop = session?.loop;
      if (session === null || loop === undefined) return;

      const outcome = await classifyStopCause(
        { session: ctx.session },
        session,
        sessionID,
      );
      if (outcome === null) return;

      if (typeof ctx.session?.prompt !== "function") {
        log.warn({
          hook: "loop",
          event: "wake_inject_unavailable",
          sessionId: sessionID,
        });
        return;
      }

      await commitSettle(
        loop,
        {
          cause: outcome.cause,
          hadActivity: outcome.hadActivity,
          signal: permit.signal,
        },
        async (wake, signal) => {
          const messageID = newInjectedMessageID();
          session.expectEcho(messageID);
          try {
            await ctx.session.prompt?.({
              sessionID,
              id: messageID,
              text: wake.text,
              delivery: "queue",
              metadata: { zooContinuation: true },
            });
            log.info({
              hook: "loop",
              event: "wake_injected",
              sessionId: sessionID,
              handler: wake.name,
              used: loop.used(wake.name),
              cause: outcome.cause,
              hadActivity: outcome.hadActivity,
            });
          } catch (err) {
            session.clearEcho();
            if (!signal.aborted) {
              log.warn({
                hook: "loop",
                event: "wake_inject_failed",
                sessionId: sessionID,
                error: String(err),
              });
            }
          }
        },
      );
    },
    streamSignal,
  );
}

async function dispatchEvent(
  ctx: OpenCodeEventContext,
  deps: OpenCodeEventDeps,
  event: unknown,
  onIdle: (sessionID: string) => void,
): Promise<void> {
  if (!event || typeof event !== "object") return;
  const raw = event as { type?: unknown; data?: Record<string, unknown> };
  const type = raw.type;
  const data = raw.data;
  if (typeof type !== "string" || !data || typeof data !== "object") return;

  const { sessionAgents, subagentTracker, todoStore, tokenCache, sessions } =
    deps;

  switch (type) {
    case "session.created": {
      const outcome = await sessions.handleEvent(event);
      const sessionID = readString(data.sessionID);
      const agent = readString(data.agent);
      if (sessionID && agent && outcome.action === "start" && outcome.started) {
        sessionAgents.bind(sessionID, agent);
      }
      return;
    }
    case "session.deleted": {
      await sessions.handleEvent(event);
      const sessionID = readString(data.sessionID);
      if (sessionID) {
        subagentTracker.clearSession(sessionID);
        tokenCache?.clearSession(sessionID);
        await todoStore.remove(sessionID);
        sessionAgents.delete(sessionID);
      }
      return;
    }
    case "session.agent.selected": {
      const sessionID = readString(data.sessionID);
      const agent = readString(data.agent);
      if (
        sessionID &&
        agent &&
        (await sessions.sessionState(sessionID)) !== null
      ) {
        sessionAgents.bind(sessionID, agent);
      }
      return;
    }
    case "session.execution.started": {
      const sessionID = readString(data.sessionID);
      if (!sessionID) return;
      const session = await sessions.sessionState(sessionID);
      session?.takeAborted();
      return;
    }
    case "session.execution.interrupted":
    case "session.execution.failed": {
      if (type === "session.execution.failed") {
        subagentTracker.handleEvent(event);
      }
      const sessionID = readString(data.sessionID);
      if (!sessionID) return;
      const session = await sessions.sessionState(sessionID);
      session?.markAborted();
      onIdle(sessionID);
      return;
    }
    case "session.inbox.enqueued": {
      const sessionID = readString(data.sessionID);
      const inboxID = readString(data.inboxID);
      const item = data.item as
        | {
            type?: unknown;
            payload?: { metadata?: Record<string, unknown> };
          }
        | undefined;
      if (!sessionID || item?.type !== "user") return;
      const session = await sessions.sessionState(sessionID);
      if (session === null) return;
      const isEcho = session.takeEcho(inboxID);
      const metadata = item.payload?.metadata;
      if (
        !isEcho &&
        metadata?.zooContinuation !== true &&
        metadata?.zooInjected !== true
      ) {
        session.loop?.reset();
      }
      return;
    }
    case "session.step.started": {
      subagentTracker.handleEvent(event);
      const sessionID = readString(data.sessionID);
      const agent = readString(data.agent);
      if (sessionID) {
        const session = await sessions.sessionState(sessionID);
        if (session !== null) {
          if (agent) {
            sessionAgents.bind(sessionID, agent);
          }
          session.clearEcho();
        }
      }
      return;
    }
    case "session.execution.succeeded": {
      const sessionID = readString(data.sessionID);
      if (sessionID) {
        onIdle(sessionID);
      }
      return;
    }
    case "experimental.job.updated":
      subagentTracker.handleEvent(event);
      return;
    case "session.step.ended": {
      subagentTracker.handleEvent(event);
      const sessionID = readString(data.sessionID);
      const messageID = readString(data.assistantMessageID);
      const usage = parseTokenUsage(data.tokens);
      if (sessionID && messageID && usage) {
        tokenCache?.set(sessionID, messageID, usage);
      }
      return;
    }
  }
}

/** Starts the background V2 event stream loop and returns its stop handle. */
export function startEventLoop(
  ctx: OpenCodeEventContext,
  deps: OpenCodeEventDeps,
): OpenCodeEventLoopHandle {
  const controller = new AbortController();
  const { signal } = controller;
  const idleQueues = new Map<string, Promise<void>>();
  const inFlight = new Set<Promise<void>>();

  function enqueueIdle(sessionID: string): void {
    const prev = idleQueues.get(sessionID) ?? Promise.resolve();
    const task = prev
      .then(() => handleIdleEvent(ctx, deps, sessionID, signal))
      .catch((err) => {
        if (signal.aborted || isAbortError(err)) return;
        log.warn({
          hook: "opencode-events",
          event: "event_dispatch_failed",
          error: String(err),
        });
      });
    const tracked = task.finally(() => {
      if (idleQueues.get(sessionID) === tracked) {
        idleQueues.delete(sessionID);
      }
      inFlight.delete(tracked);
    });
    idleQueues.set(sessionID, tracked);
    inFlight.add(tracked);
  }

  const done = (async () => {
    try {
      const stream = ctx.event.subscribe({
        types: [...SUBSCRIBED_EVENT_TYPES],
        signal,
      });
      for await (const event of stream) {
        if (signal.aborted) break;
        try {
          await dispatchEvent(ctx, deps, event, enqueueIdle);
        } catch (err) {
          if (signal.aborted || isAbortError(err)) break;
          log.warn({
            hook: "opencode-events",
            event: "event_dispatch_failed",
            error: String(err),
          });
        }
      }
    } catch (err) {
      if (!signal.aborted && !isAbortError(err)) {
        log.warn({
          hook: "opencode-events",
          event: "event_stream_failed",
          error: String(err),
        });
      }
    } finally {
      await Promise.allSettled([...inFlight]);
    }
  })();

  return {
    done,
    async stop() {
      if (!signal.aborted) {
        controller.abort();
      }
      await done;
    },
  };
}
