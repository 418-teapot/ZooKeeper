import type {
  ContextMessageEntry,
  ContextTextPart,
  ContextTokenInfo,
} from "../../../../src/adapters/opencode/types.js";

export interface TextPart {
  type: string;
  text: string;
  ignored?: boolean;
}

export interface ToolPart extends ContextTextPart {
  callID?: string;
  state?: {
    input?: unknown;
    output?: string;
    status?: string;
  };
  tool?: string;
}

export function textPart(text: string, ignored = false): TextPart {
  return { type: "text", text, ...(ignored ? { ignored: true } : {}) };
}

export function toolPart(
  callID: string,
  output: string,
  input?: unknown,
  tool = "bash",
  status?: string,
): ToolPart {
  return {
    type: "tool",
    callID,
    state: {
      input: input ?? "",
      output,
      ...(status !== undefined ? { status } : {}),
    },
    tool,
  };
}

export function msg(
  role: string,
  id: string,
  parts: Array<ToolPart | TextPart>,
  sessionID?: string,
  tokens?: ContextTokenInfo,
): ContextMessageEntry {
  return {
    info: {
      role,
      id,
      ...(sessionID ? { sessionID } : {}),
      ...(tokens ? { tokens } : {}),
    },
    parts: parts as unknown as ContextMessageEntry["parts"],
  };
}

export function msgWithInfo(
  info: Record<string, unknown>,
  parts: unknown[],
): ContextMessageEntry {
  return {
    info: info as unknown as ContextMessageEntry["info"],
    parts: parts as unknown as ContextMessageEntry["parts"],
  };
}

export function compactionSummaryMsg(
  id: string,
  sessionID: string,
  text: string,
): ContextMessageEntry {
  return msgWithInfo(
    { role: "assistant", id, sessionID, summary: true, ignored: true },
    [textPart(text)],
  );
}

export function cloneMessages(
  messages: ContextMessageEntry[],
): ContextMessageEntry[] {
  return JSON.parse(JSON.stringify(messages)) as ContextMessageEntry[];
}
