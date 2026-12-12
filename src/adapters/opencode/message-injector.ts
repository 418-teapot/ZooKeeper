import type { MessageInjector } from "../../core/ports/handoff.js";
import { log } from "../../utils/logger.js";

/** V2 session API subset used to inject queued user prompts. */
export interface OpenCodeInjectorSession {
  prompt?: (input: {
    sessionID: string;
    text: string;
    delivery?: "steer" | "queue";
    metadata?: Record<string, unknown>;
  }) => Promise<unknown>;
  switchAgent?: (input: { sessionID: string; agent: string }) => Promise<void>;
}

/** Builds the V2 message injector; absent `session.prompt` rejects fail-closed. */
export function createOpenCodeMessageInjector(
  session: OpenCodeInjectorSession | null | undefined,
  _resolveAgent?: (sessionID: string) => string | undefined,
): MessageInjector {
  return {
    async inject(sessionID, text) {
      if (typeof session?.prompt !== "function") {
        throw new Error(
          "session.prompt 不可用，无法自动启动调查。" +
            "请确认 ZooKeeper 插件已正确加载。",
        );
      }
      log.info({
        hook: "debug-command",
        event: "inject_start",
        sessionId: sessionID,
      });
      await session.prompt({
        sessionID,
        text,
        delivery: "queue",
        metadata: { zooInjected: true },
      });
    },
  };
}
