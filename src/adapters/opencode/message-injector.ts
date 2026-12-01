import type { MessageInjector } from "../../core/ports/handoff.js";
import { log } from "../../utils/logger.js";
import { resolveSessionAgent } from "./tool-host.js";

/** Host client surface used to inject prompts into an existing session. */
export interface InjectorClient {
  session?: {
    promptAsync?: (input: {
      path: { id: string };
      body?: {
        agent?: string;
        parts: Array<{ type: "text"; text: string }>;
      };
    }) => Promise<unknown>;
    get?: (input: {
      path: { id: string };
    }) => Promise<{ agent?: string } | undefined>;
  };
}

/** Builds the injector; unresolved agent or absent prompt API throws. */
export function createOpenCodeMessageInjector(
  client: InjectorClient | null | undefined,
  resolveAgent: (sessionID: string) => string | undefined,
): MessageInjector {
  return {
    async inject(sessionID, text) {
      if (!client?.session?.promptAsync) {
        throw new Error(
          "session.promptAsync 不可用，无法自动启动调查。" +
            "请确认 ZooKeeper 插件已正确加载。",
        );
      }
      const agent = await resolveSessionAgent(sessionID, client, resolveAgent);
      if (agent === undefined) {
        throw new Error(
          "无法解析当前会话的 agent，已取消自动启动以避免切换会话身份。",
        );
      }
      log.info({
        hook: "debug-command",
        event: "inject_start",
        sessionId: sessionID,
        agent,
      });
      await client.session.promptAsync({
        path: { id: sessionID },
        body: { agent, parts: [{ type: "text", text }] },
      });
    },
  };
}
