import type { HandoffTarget } from "../../core/handoff.js";
import { buildConfirmText } from "../../core/plan.js";
import { log } from "../../utils/logger.js";

/** Host client surface used to create, prompt, focus, and route sessions. */
export interface PlanClient {
  session?: {
    create?: (input: {
      body: { parentID?: string; title?: string; agent?: string };
      query?: { directory?: string };
    }) => Promise<{ data?: { id?: string }; error?: unknown }>;
    promptAsync?: (input: {
      path: { id: string };
      body: { agent?: string; parts: Array<{ type: "text"; text: string }> };
    }) => Promise<unknown>;
    prompt?: (input: {
      path: { id: string };
      body: {
        noReply?: boolean;
        parts: Array<{ type: "text"; text: string; ignored?: boolean }>;
      };
    }) => Promise<unknown>;
  };
  tui?: {
    publish?: (input: {
      body: { type: string; properties: { sessionID: string } };
    }) => Promise<unknown>;
  };
  route?: {
    navigate?: (name: string, params?: Record<string, unknown>) => void;
  };
}

/** Builds the handoff target; new sessions root at the given directory. */
export function createOpenCodeHandoffTarget(
  client: PlanClient | null | undefined,
  directory: string,
): HandoffTarget {
  return {
    async create(ctx) {
      if (!client?.session?.create) {
        throw new Error(
          "Session creation API is not available. " +
            "Ensure the OpenCode plugin is properly loaded.",
        );
      }
      const createResult = await client.session.create({
        body: { title: ctx.title, agent: ctx.agent },
        query: { directory },
      });
      if (createResult.error || !createResult.data?.id) {
        const errMsg = createResult.error ?? "no session ID returned";
        log.error({
          hook: "go-command",
          event: "session_create_failed",
          sessionId: ctx.parentage,
          error: String(errMsg),
        });
        throw new Error(`Failed to create execution session: ${errMsg}`);
      }
      return {
        id: createResult.data.id,
        agent: ctx.agent,
        parentage: ctx.parentage,
      };
    },

    async installAgent() {},

    async deliver(session, planReference) {
      if (!client?.session?.promptAsync) {
        throw new Error(
          "promptAsync is not available on the client. " +
            "Ensure the OpenCode plugin provides session.promptAsync.",
        );
      }
      await client.session.promptAsync({
        path: { id: session.id },
        body: {
          agent: session.agent,
          parts: [{ type: "text", text: planReference }],
        },
      });
      if (client?.session?.prompt) {
        try {
          await client.session.prompt({
            path: { id: session.id },
            body: {
              noReply: true,
              parts: [
                {
                  type: "text",
                  text: buildConfirmText(session.agent),
                  ignored: true,
                },
              ],
            },
          });
          log.info({
            hook: "go-command",
            event: "confirm_injected",
            sessionId: session.id,
          });
        } catch (err) {
          log.warn({
            hook: "go-command",
            event: "confirm_inject_failed",
            sessionId: session.id,
            error: String(err),
          });
        }
      }
    },

    async focus(session) {
      if (client?.route?.navigate) {
        client.route.navigate("home");
        log.info({
          hook: "go-command",
          event: "navigated_home",
          sessionId: session.id,
        });
      }
      if (client?.tui?.publish) {
        await client.tui.publish({
          body: {
            type: "tui.session.select",
            properties: { sessionID: session.id },
          },
        });
        log.info({
          hook: "go-command",
          event: "tui_switched",
          sessionId: session.id,
          newSessionID: session.id,
        });
      }
    },
  };
}
