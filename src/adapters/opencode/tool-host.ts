import type { Projection } from "../../core/context/lens.js";
import {
  formatToastMessage,
  type ToastPayload,
  type ToolHost,
} from "../../core/ports/tool-host.js";
import { log } from "../../utils/logger.js";
import { history } from "./history.js";
import type { ContextMessageEntry, SessionClient } from "./types.js";

/** Host client surface for history fetch, prompt notify, and toasts. */
export interface V1ToolHostClient extends SessionClient {
  tui?: {
    showToast?: (input: {
      body: {
        title?: string;
        message: string;
        variant: "info" | "success" | "warning" | "error";
        duration?: number;
      };
    }) => Promise<unknown>;
  };
}

/** Tool host with required history fetch and the default optional members. */
export type V1ToolHost = ToolHost & Required<Pick<ToolHost, "fetchHistory">>;

/** Builds the tool host; fetch failures throw, notify and toast degrade. */
export function createV1ToolHost(
  client: V1ToolHostClient,
  resolveAgent: (sessionID: string) => string | undefined,
): V1ToolHost {
  return {
    async fetchHistory(sessionId: string): Promise<Projection> {
      if (!client?.session?.messages) {
        throw new Error("无法获取会话消息：会话消息 API 不可用");
      }

      let rawMessages: unknown;
      try {
        const res = await client.session.messages({ path: { id: sessionId } });
        rawMessages = res;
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
        error?: { message?: string };
      };
      if (rawObj.error) {
        const msg = rawObj.error.message ?? String(rawObj.error);
        throw new Error(`获取会话消息失败：${msg}`);
      }
      const messages = (rawObj.data ?? rawMessages) as ContextMessageEntry[];

      if (!Array.isArray(messages)) {
        throw new Error("会话消息格式异常：期望数组");
      }
      return history(messages);
    },

    async notify(sessionId: string, text: string): Promise<void> {
      // noReply stops a reply; ignored keeps the text out of context.
      const body: {
        noReply: boolean;
        parts: Array<{ type: "text"; text: string; ignored: boolean }>;
        agent?: string;
      } = {
        noReply: true,
        parts: [{ type: "text", text, ignored: true }],
      };

      const send = async (): Promise<void> => {
        try {
          await client?.session?.prompt?.({
            path: { id: sessionId },
            body,
          });
        } catch (err) {
          log.warn({
            hook: "tool-host",
            event: "notify_failed",
            sessionId,
            error: String(err),
          });
        }
      };

      try {
        const agent = await resolveSessionAgent(
          sessionId,
          client,
          resolveAgent,
        );
        if (agent) {
          body.agent = agent;
          await send();
          return;
        }
        log.warn({
          hook: "tool-host",
          event: "notify_suppressed",
          sessionId,
          reason: "agent unresolved",
        });
      } catch (err) {
        log.warn({
          hook: "tool-host",
          event: "notify_suppressed",
          sessionId,
          reason: "agent unresolved",
          error: String(err),
        });
      }
    },

    toast(sessionId: string, toast: ToastPayload): void {
      const tui = client.tui;
      if (tui === undefined || typeof tui.showToast !== "function") {
        log.debug({
          hook: "tool-host",
          event: "toast_skipped",
          sessionId,
          reason: "tui.showToast unavailable",
        });
        return;
      }

      const warnFailure = (err: unknown): void => {
        log.warn({
          hook: "tool-host",
          event: "toast_failed",
          sessionId,
          error: String(err),
        });
      };
      try {
        void tui
          .showToast({
            body: {
              message: formatToastMessage(toast),
              variant: toast.level,
            },
          })
          .catch(warnFailure);
      } catch (err) {
        warnFailure(err);
      }
    },
  };
}

/** Resolves the session agent from the registry, falling back to the host. */
export async function resolveSessionAgent(
  sessionID: string,
  client: SessionClient,
  resolveAgent: (sessionID: string) => string | undefined,
): Promise<string | undefined> {
  const mapped = resolveAgent(sessionID);
  if (mapped) return mapped;

  if (client?.session?.get) {
    try {
      const sessionInfo = await client.session.get({
        path: { id: sessionID },
      });
      if (sessionInfo?.agent) {
        return sessionInfo.agent;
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
