import {
  formatToastMessage,
  type ToastPayload,
  type ToolHost,
} from "../../core/ports/tool-host.js";
import { log } from "../../utils/logger.js";

/** Part of the pi extension context the tool host reads. */
export interface PiToolHostContext {
  sessionManager?: {
    getSessionId(): string;
    getHeader?(): { parentSession?: string } | null;
    buildContextEntries?(): unknown[];
    getBranch?(): unknown[];
  };
  ui?: {
    setWidget?(
      key: string,
      content:
        | string[]
        | ((tui: unknown, theme: unknown) => unknown)
        | undefined,
      options?: { placement?: "aboveEditor" | "belowEditor" },
    ): void;
    getEditorText?(): string;
    onTerminalInput?(
      handler: (
        data: string,
      ) => { consume?: boolean; data?: string } | undefined,
    ): () => void;
    custom?(factory: unknown, options?: unknown): unknown;
    notify?(message: string, type?: "info" | "warning" | "error"): void;
  };
}

/** Appends a custom entry to the session pi has open. */
export type PiAppendEntry = (customType: string, data?: unknown) => void;

/** Data of the `zoo-notice` custom entry pi appends. */
export interface PiNoticeEntryData {
  content: string;
}

/** Resolves the pi context bound to a session. */
export interface PiContextResolver {
  forSession(sessionID: string | undefined): PiToolHostContext | undefined;
}

/** Notices become entries, toasts go to `ui.notify`; failures only log. */
export function createPiToolHost(
  contexts: PiContextResolver,
  appendEntry?: PiAppendEntry,
): ToolHost {
  return {
    async notify(_sessionId: string, text: string): Promise<void> {
      if (!appendEntry) {
        log.debug({
          hook: "tool-host",
          event: "notify_skipped",
          sessionId: _sessionId,
          reason: "appendEntry unavailable",
        });
        return;
      }

      try {
        const data: PiNoticeEntryData = { content: text };
        appendEntry("zoo-notice", data);
      } catch (err) {
        log.warn({
          hook: "tool-host",
          event: "notify_failed",
          sessionId: _sessionId,
          error: String(err),
        });
      }
    },

    toast(sessionID: string, toast: ToastPayload): void {
      const ui = contexts.forSession(sessionID)?.ui;
      if (ui === undefined || typeof ui.notify !== "function") {
        log.debug({
          hook: "tool-host",
          event: "toast_skipped",
          sessionId: sessionID,
          reason: "ui.notify unavailable",
        });
        return;
      }

      try {
        ui.notify(formatToastMessage(toast), toast.level);
      } catch (err) {
        log.warn({
          hook: "tool-host",
          event: "toast_failed",
          sessionId: sessionID,
          error: String(err),
        });
      }
    },
  };
}
