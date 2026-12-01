import type { HandoffSession, HandoffTarget } from "../../core/handoff.js";
import { log } from "../../utils/logger.js";
import type { PiHandoffIdentity } from "./switch-host.js";

/** pi command context surface the handoff target relies on. */
export interface PiCommandCtx {
  newSession?(options?: {
    parentSession?: string;
    withSession?: (ctx: {
      sendUserMessage(content: string): Promise<void>;
      ui?: {
        setWidget?(
          key: string,
          content: string[] | undefined,
          options?: { placement?: "aboveEditor" | "belowEditor" },
        ): void;
      };
      sessionManager?: { getSessionId(): string };
    }) => Promise<void> | void;
  }): Promise<{ cancelled: boolean }>;
}

/** Replaces the caller session and delivers the plan to the new session. */
export function createPiHandoffTarget(opts: {
  getCommandCtx: (sessionID: string) => PiCommandCtx | null | undefined;
  identity: PiHandoffIdentity;
}): HandoffTarget {
  const { getCommandCtx, identity } = opts;
  const previousPrimaries = new WeakMap<HandoffSession, string | undefined>();

  return {
    create(ctx) {
      const cmdCtx = getCommandCtx(ctx.parentage);
      if (!cmdCtx?.newSession) {
        throw new Error(
          "pi session replacement API is not available. " +
            "Ensure the pi command context exposes newSession.",
        );
      }
      return Promise.resolve({
        id: "",
        agent: ctx.agent,
        parentage: ctx.parentage,
      });
    },

    installAgent(session) {
      previousPrimaries.set(session, identity.getPrimary(session.parentage));
      identity.setPrimary(session.parentage, session.agent);
    },

    async deliver(session, planReference) {
      const { parentage } = session;
      const cmdCtx = getCommandCtx(parentage);
      if (!cmdCtx?.newSession) {
        identity.setPrimary(parentage, previousPrimaries.get(session));
        throw new Error(
          "pi session replacement API is not available. " +
            "Ensure the pi command context exposes newSession.",
        );
      }
      identity.publishPrimary(parentage, session.agent);
      let result: { cancelled: boolean };
      try {
        result = await cmdCtx.newSession({
          parentSession: parentage,
          withSession: (newCtx) => {
            newCtx.sendUserMessage(planReference).catch((err) => {
              log.warn({
                hook: "go-command",
                event: "deliver_async_failed",
                sessionId: parentage,
                error: String(err),
              });
            });
          },
        });
      } catch (err) {
        identity.setPrimary(parentage, previousPrimaries.get(session));
        identity.dropPending();
        throw err;
      }
      if (result?.cancelled === true) {
        identity.setPrimary(parentage, previousPrimaries.get(session));
        identity.dropPending();
        throw new Error(
          "Plan handoff cancelled: the new session was not created.",
        );
      }
    },

    async focus() {},
  };
}
