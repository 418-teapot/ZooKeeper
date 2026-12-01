import type { ContextPruningConfig } from "../../../src/core/config-types.js";
import type { CompressRangeInput } from "../../../src/core/context/compress.js";
import type { ContextRuntime } from "../../../src/core/context/runtime.js";
import type { SessionState } from "../../../src/core/context/state.js";

export interface CompressionPlan {
  anchorMessageId: string;
  messageIds: string[];
  summary: string;
  title: string;
  compressedTokens: number;
  summaryTokens: number;
}

export type ToolRoundAction =
  | { kind: "compress-tool"; ranges: CompressRangeInput[] }
  | { kind: "decompress-tool"; blockId: string }
  | { kind: "compress-tool-raw"; args: unknown }
  | { kind: "decompress-tool-raw"; args: unknown };

export type RoundAction =
  | ToolRoundAction
  | {
      kind: "add-mark";
      callID: string;
      tokens: number;
      effective: boolean;
      action: "tool-output" | "tool-error-input";
    }
  | { kind: "create-block"; plan: CompressionPlan }
  | { kind: "stale-block"; blockId: number }
  | { kind: "restart" }
  | { kind: "set-model-limit"; context: number }
  | { kind: "set-pending-view-change" };

export interface ScenarioRound<M = unknown> {
  label: string;
  messages: M[];
  action?: RoundAction;
  runTransform?: boolean;
  hasCompressTool?: boolean;
  config?: Partial<ContextPruningConfig>;
}

export interface Scenario<M = unknown> {
  id: string;
  sessionID: string;
  config: ContextPruningConfig;
  hasCompressTool?: boolean;
  rounds: ScenarioRound<M>[];
}

export interface ViewToolPartCapture {
  tool?: string;
  output: string;
  pruned: boolean;
  input: string | null;
  inputPruned: boolean;
}

export interface ViewMessageCapture {
  role: string;
  synthetic?: boolean;
  ignored?: boolean;
  boundary?: boolean;
  text?: string;
  toolParts: ViewToolPartCapture[];
}

export interface RoundCapture {
  label: string;
  view: ViewMessageCapture[];
  toolResult: string | null;
  toolError: string | null;
  notifications: string[];
}

export interface ScenarioCapture {
  scenario: string;
  rounds: RoundCapture[];
}

export interface PipelineHost<M> {
  readonly runtime: ContextRuntime;
  restart(): void;
  runTransform(
    sessionID: string,
    messages: M[],
    config: ContextPruningConfig,
    hasCompressTool: boolean,
    notify: (text: string) => void,
  ): void | Promise<void>;
  runTool(
    action: ToolRoundAction,
    sessionID: string,
    config: ContextPruningConfig,
    messages: M[],
    notifications: string[],
  ): Promise<{ result: string | null; error: string | null }>;
  resolveMarkTarget(
    messages: M[],
    callID: string,
  ): { ordinal: number; regionIndex: number; text: string } | null;
  landPlan(state: SessionState, messages: M[], plan: CompressionPlan): void;
  captureView(messages: M[]): ViewMessageCapture[];
}
