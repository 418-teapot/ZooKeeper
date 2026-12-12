import type { HandoffTarget } from "../../core/handoff.js";
import { buildConfirmText } from "../../core/plan.js";
import { log } from "../../utils/logger.js";
import type { ZooRpcEmitter } from "./rpc.js";

/** V2 session API subset used to create and prompt handoffs. */
export interface OpenCodeHandoffSession {
  create?: (input: {
    title?: string;
    agent?: string;
    location?: { directory: string };
  }) => Promise<
    { id?: string } | { data?: { id?: string }; error?: unknown } | undefined
  >;
  prompt?: (input: {
    sessionID: string;
    text: string;
    delivery?: "steer" | "queue";
  }) => Promise<unknown>;
}

/** Builds the V2 handoff target; new sessions root at the given directory. */
export function createOpenCodeHandoffTarget(
  session: OpenCodeHandoffSession | null | undefined,
  directory: string,
  rpcEmitter?: ZooRpcEmitter,
): HandoffTarget {
  return {
    async create(ctx) {
      if (typeof session?.create !== "function") {
        throw new Error(
          "Session creation API is not available. " +
            "Ensure the OpenCode plugin is properly loaded.",
        );
      }
      const createResult = await session.create({
        title: ctx.title,
        agent: ctx.agent,
        location: { directory },
      });
      const raw = createResult as
        | { id?: string; data?: { id?: string }; error?: unknown }
        | undefined;
      const error = raw?.error;
      const createdId = raw?.data?.id ?? raw?.id;
      if (error || !createdId) {
        const errMsg = error ?? "no session ID returned";
        log.error({
          hook: "go-command",
          event: "session_create_failed",
          sessionId: ctx.parentage,
          error: String(errMsg),
        });
        throw new Error(`Failed to create execution session: ${errMsg}`);
      }
      return {
        id: createdId,
        agent: ctx.agent,
        parentage: ctx.parentage,
      };
    },

    async installAgent() {},

    async deliver(targetSession, planReference) {
      if (typeof session?.prompt !== "function") {
        throw new Error(
          "session.prompt is not available. " +
            "Ensure the OpenCode plugin provides session.prompt.",
        );
      }
      await session.prompt({
        sessionID: targetSession.id,
        text: planReference,
        delivery: "queue",
      });
    },

    async focus(targetSession) {
      if (!rpcEmitter) return;
      await rpcEmitter.emitSelectSession({ sessionID: targetSession.id });
      log.info({
        hook: "go-command",
        event: "tui_switched",
        sessionId: targetSession.id,
        newSessionID: targetSession.id,
      });
      try {
        await rpcEmitter.emitToast({
          message: buildConfirmText(targetSession.agent),
          variant: "info",
          sessionID: targetSession.id,
        });
      } catch (err) {
        log.warn({
          hook: "go-command",
          event: "confirm_toast_failed",
          sessionId: targetSession.id,
          error: String(err),
        });
      }
    },
  };
}
