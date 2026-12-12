import type { Projection } from "../../core/context/lens.js";
import type { HistoryFetcher } from "../../core/ports/history.js";
import {
  formatToastMessage,
  type ToastPayload,
  type ToolHost,
} from "../../core/ports/tool-host.js";
import { log } from "../../utils/logger.js";
import { history, sessionMessagesToRequestMessages } from "./history.js";
import type { ZooRpcEmitter } from "./rpc.js";
import type { SessionMessageInfo } from "./types.js";

/** V2 session API subset required by history fetcher and agent lookup. */
export interface OpenCodeToolHostSession {
  context?: (input: {
    sessionID: string;
  }) => Promise<SessionMessageInfo[] | { data?: SessionMessageInfo[] }>;
  get?: (input: {
    sessionID: string;
  }) => Promise<{ agent?: string } | { data?: { agent?: string } } | undefined>;
}

/** Builds the OpenCode V2 cold-session history fetcher; failures throw. */
export function createOpenCodeHistoryFetcher(
  session: Pick<OpenCodeToolHostSession, "context"> | null | undefined,
): HistoryFetcher {
  return async function fetchHistory(sessionId: string): Promise<Projection> {
    if (typeof session?.context !== "function") {
      throw new Error("无法获取会话消息：会话消息 API 不可用");
    }

    let rawMessages: unknown;
    try {
      rawMessages = await session.context({ sessionID: sessionId });
    } catch (err) {
      log.error({
        hook: "tool-host",
        event: "fetch_messages_failed",
        sessionId,
        error: String(err),
      });
      throw new Error(
        `无法获取会话消息：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!rawMessages) {
      throw new Error("会话消息 API 返回空结果");
    }

    const rawObj = rawMessages as {
      data?: unknown;
      error?: { message?: string } | unknown;
    };
    if (rawObj.error) {
      const errObj = rawObj.error as { message?: string };
      const msg = errObj.message ?? String(rawObj.error);
      throw new Error(`获取会话消息失败：${msg}`);
    }

    const messages = (rawObj.data ?? rawMessages) as SessionMessageInfo[];
    if (!Array.isArray(messages)) {
      throw new Error("会话消息格式异常：期望数组");
    }

    return history(sessionMessagesToRequestMessages(messages));
  };
}

/** Builds the V2 tool host; notify and toast degrade silently on failure. */
export function createOpenCodeToolHost(
  _session?: unknown,
  _resolveAgent?: (sessionID: string) => string | undefined,
  rpcEmitter?: ZooRpcEmitter,
): ToolHost {
  return {
    async notify(sessionId: string, text: string): Promise<void> {
      if (!rpcEmitter) {
        log.debug({
          hook: "tool-host",
          event: "notify_skipped",
          sessionId,
          reason: "rpcEmitter unavailable",
        });
        return;
      }

      try {
        await rpcEmitter.emitToast({
          message: text,
          variant: "info",
          ...(sessionId ? { sessionID: sessionId } : {}),
        });
      } catch (err) {
        log.warn({
          hook: "tool-host",
          event: "notify_failed",
          sessionId,
          error: String(err),
        });
      }
    },

    toast(sessionId: string, toast: ToastPayload): void {
      if (!rpcEmitter) {
        log.debug({
          hook: "tool-host",
          event: "toast_skipped",
          sessionId,
          reason: "rpcEmitter unavailable",
        });
        return;
      }

      void rpcEmitter.emitToast({
        message: formatToastMessage(toast),
        variant: toast.level,
        ...(sessionId ? { sessionID: sessionId } : {}),
      });
    },
  };
}

/** Resolves the session agent from the cache, falling back to V2 `session.get`. */
export async function resolveSessionAgent(
  sessionID: string,
  session: Pick<OpenCodeToolHostSession, "get"> | null | undefined,
  resolveCached: (sessionID: string) => string | undefined,
): Promise<string | undefined> {
  const mapped = resolveCached(sessionID);
  if (mapped) return mapped;

  if (typeof session?.get === "function") {
    try {
      const res = await session.get({ sessionID });
      const info =
        (res as { data?: { agent?: string } } | undefined)?.data ??
        (res as { agent?: string } | undefined);
      if (typeof info?.agent === "string" && info.agent.length > 0) {
        return info.agent;
      }
    } catch {}
  }

  log.debug({
    hook: "tool-host",
    event: "notify_no_agent",
    sessionId: sessionID,
  });
  return undefined;
}
