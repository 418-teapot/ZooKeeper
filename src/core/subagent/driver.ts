import type { RunLog } from "./run-log.js";

/** One child run request: agent name, prompt, and model. */
export interface SubagentRequest {
  agent: string;
  prompt: string;
  model: string;
  parentSession?: string;
}

/** Latest child progress; `done` reports settlement. */
export interface SubagentProgress {
  done: boolean;
  currentTool?: string | null;
  tokens?: number;
  model?: string;
  sessionPath?: string;
  childSession?: string;
}

/** Settled child outcome; `text` holds the latest assistant text. */
export type SubagentResult =
  | { kind: "ok"; text: string }
  | { kind: "aborted"; text: string }
  | { kind: "timeout"; text: string }
  | {
      kind: "error";
      text: string;
      errorMessage: string;
    };

/** Host adapter that runs one request and reports progress. */
export interface SubagentDriver {
  run(
    request: SubagentRequest,
    ctx: {
      signal: AbortSignal;
      onProgress?: (progress: SubagentProgress) => void;
      log?: RunLog;
    },
  ): Promise<SubagentResult>;
}
