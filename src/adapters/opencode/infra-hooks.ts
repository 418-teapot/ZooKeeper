import type { ContextRuntime } from "../../core/context/runtime.js";
import type { WorkPermit } from "../../core/lifecycle/index.js";
import { commitSettle } from "../../core/loop/index.js";
import {
  applyModelVariant,
  type PromptVariantPair,
} from "../../core/prompt-variant.js";
import type { SessionAgentRegistry } from "../../core/session/agent.js";
import { log } from "../../utils/logger.js";
import { ABORT_ERROR_NAMES, newInjectedMessageID } from "./message-shape.js";
import type { OpenCodeSessionState } from "./services.js";
import { classifyStopCause } from "./settle-cause.js";

/** Session state access and event dispatch the infra hooks require. */
export interface InfraSessionLifecycle {
  sessionState(
    sessionID: string | null | undefined,
  ): Promise<OpenCodeSessionState | null>;
  handleEvent(event: unknown): Promise<unknown>;
}

/** Host client, registries, and runtime the infra hooks depend on. */
export interface InfraHookDeps {
  client: any;
  sessionAgents: SessionAgentRegistry;
  resolveAgent(sessionID: string): string | undefined;
  promptVariants: readonly PromptVariantPair[];
  orchestrator?: string;
  sessions: InfraSessionLifecycle;
  contextRuntime: ContextRuntime;
}

/** Builds the event and system-prompt hooks for loop settling and variants. */
export function buildInfraHooks(deps: InfraHookDeps) {
  const {
    client,
    sessionAgents,
    resolveAgent,
    orchestrator,
    sessions,
    contextRuntime,
  } = deps;

  return {
    async event(
      input: {
        event: { type: string; properties?: Record<string, unknown> };
      },
      permit?: WorkPermit,
    ) {
      const { type, properties } = input.event;

      if (type === "session.created" || type === "session.deleted") {
        await sessions.handleEvent(input.event);
        return;
      }

      if (type === "message.updated") {
        const info = properties?.info as
          | {
              agent?: string;
              sessionID?: string;
              role?: string;
              synthetic?: boolean;
              id?: string;
            }
          | undefined;
        const session = await sessions.sessionState(info?.sessionID);
        if (session === null) return;
        if (info?.agent) {
          sessionAgents.bind(session.sessionID, info.agent);
        }
        if (info?.role === "assistant") {
          session.clearEcho();
        } else if (info?.role === "user") {
          // Injected wake prompts come back as user events.
          const isEcho = session.takeEcho(info.id);
          if (!isEcho && info.synthetic !== true) {
            session.loop?.reset();
          }
        }
        return;
      }

      if (type === "session.error") {
        const props = properties as
          | { sessionID?: unknown; error?: { name?: unknown } }
          | undefined;
        const name = props?.error?.name;
        if (
          typeof props?.sessionID !== "string" ||
          typeof name !== "string" ||
          !ABORT_ERROR_NAMES.has(name)
        ) {
          return;
        }
        const session = await sessions.sessionState(props.sessionID);
        session?.markAborted();
        return;
      }

      if (type === "session.idle") {
        const sessionID = (properties as { sessionID?: unknown } | undefined)
          ?.sessionID;
        if (typeof sessionID !== "string") return;
        if (orchestrator === undefined) return;
        if (resolveAgent(sessionID) !== orchestrator) return;
        if (permit === undefined) return;
        const session = await sessions.sessionState(sessionID);
        const loop = session?.loop;
        if (session === null || loop === undefined) return;

        const outcome = await classifyStopCause(client, session, sessionID);
        if (outcome === null) return;

        if (typeof client?.session?.promptAsync !== "function") {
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
              await client.session.promptAsync({
                path: { id: sessionID },
                body: {
                  agent: orchestrator,
                  messageID,
                  parts: [{ type: "text", text: wake.text }],
                },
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
      }
    },

    async "experimental.chat.system.transform"(
      input: {
        sessionID?: string;
        model: { id: string; limit: { context: number; output: number } };
      },
      output: { system: string[] },
      permit?: WorkPermit,
    ) {
      if (input.model?.limit?.context !== undefined) {
        const session = await sessions.sessionState(input.sessionID);
        if (session !== null && permit !== undefined) {
          contextRuntime.setModelLimit(
            permit,
            input.model.limit.context,
            input.model.id,
          );
        }
      }
      for (let i = 0; i < output.system.length; i += 1) {
        output.system[i] = applyModelVariant(
          output.system[i],
          input.model?.id,
          deps.promptVariants,
        );
      }
    },
  };
}
