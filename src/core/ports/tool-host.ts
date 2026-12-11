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

/** Tool calls: notify alone, plus toast when supported. */
export interface ToolHost {
  notify(sessionId: string, text: string): Promise<void>;
  toast?(sessionId: string, toast: ToastPayload): void;
}

/** Host surface shared by the tool handlers. */
export interface ToolHostPort {
  toolHost: ToolHost;
}
