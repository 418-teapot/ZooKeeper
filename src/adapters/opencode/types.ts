/** Token counts the host reports for one message. */
export interface ContextTokenInfo {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: {
    read?: number;
    write?: number;
  };
}

/** Message header fields the adapter reads from host entries. */
export interface ContextMessageInfo {
  role: string;
  id: string;
  sessionID?: string;
  tokens?: ContextTokenInfo;
  agent?: string;
  summary?: boolean;
  synthetic?: boolean;
}

/** Message part fields the adapter reads and rewrites. */
export interface ContextTextPart {
  type: string;
  text?: string;
}

/** Host message entry the adapter maps to a lens projection. */
export interface ContextMessageEntry {
  info: ContextMessageInfo;
  parts?: ContextTextPart[];
}

/** Host client surface for message reads, prompts, and agent lookup. */
export interface SessionClient {
  session?: {
    messages?: (input: {
      path: { id: string };
    }) => Promise<{ data?: unknown } | unknown[]>;
    prompt?: (input: {
      path: { id: string };
      body: {
        noReply?: boolean;
        parts: Array<{ type: "text"; text: string; ignored?: boolean }>;
        agent?: string;
      };
    }) => Promise<unknown>;
    get?: (input: {
      path: { id: string };
    }) => Promise<{ agent?: string } | undefined>;
  };
}

/** Reads the call ID from a host part; either host spelling is accepted. */
export function getCallId(part: unknown): string | undefined {
  const p = part as Record<string, unknown>;
  return (p.callID as string) ?? (p.callId as string) ?? undefined;
}

/** Reports whether the message is flagged ignored and must leave context. */
export function isMessageIgnored(msg: ContextMessageEntry): boolean {
  if (!msg) return false;
  if (msg.info) {
    const info = msg.info as unknown as Record<string, unknown>;
    if (info.ignored) return true;
  }

  const parts = msg.parts;
  if (!parts || parts.length === 0) return false;
  return parts.every((p) => {
    const textPart = p as { ignored?: boolean };
    return textPart.ignored === true;
  });
}
