import type { Projection } from "../context/lens.js";

/** Toast text with its source tag and level. */
export interface ToastPayload {
  source: string;
  level: "info" | "warning";
  text: string;
}

/** Renders one toast as `[zoo][source] text`. */
export function formatToastMessage(toast: ToastPayload): string {
  return `[zoo][${toast.source}] ${toast.text}`;
}

/** Tool calls: notify alone, plus history and toast when supported. */
export interface ToolHost {
  fetchHistory?(sessionId: string): Promise<Projection>;
  notify(sessionId: string, text: string): Promise<void>;
  toast?(sessionId: string, toast: ToastPayload): void;
}

/** Host surface shared by the tool handlers. */
export interface ToolHostPort {
  toolHost: ToolHost;
}
