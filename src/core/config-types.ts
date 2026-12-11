import type { NudgeConfig } from "./context/nudge.js";

/** Ask tool settings; without a timeout the dialog waits for the user. */
export interface AskConfig {
  timeoutSeconds?: number;
}

/** Subagent tool settings; the timeout bounds one subagent run. */
export interface SubagentConfig {
  timeoutSeconds?: number;
}

/** Todo continuation settings; `maxWakes` bounds wakes per session. */
export interface ContinuationConfig {
  maxWakes: number;
}

/** Auto-debug settings; `maxWakes` bounds debug wakes per session. */
export interface AutoDebugConfig {
  maxWakes: number;
}

/** Fetch tool settings; every limit is required by `[runtime.fetch]`. */
export interface FetchConfig {
  timeoutSeconds: number;
  maxTimeoutSeconds: number;
  maxResponseBytes: number;
  maxRedirects: number;
}

/**
 * Gate settings for one context pass; both thresholds must be set to run.
 */
export interface ProducerGateConfig {
  minMessages?: number;
  thresholdContext?: number;
  protectedTools?: string[];
}

/** Compression settings; `maxRanges` bounds the ranges of one pass. */
export interface CompressConfig {
  thresholdTokens?: number;
  maxRanges?: number;
}

/** Nudge tier thresholds as token counts or percentages. */
export type ContextNudgeConfig = NudgeConfig;

/** Decompression settings; `maxFillPercent` bounds the fill after restore. */
export interface DecompressConfig {
  maxFillPercent?: number;
}

/** Mode that selects the units used together; its key is the mode name. */
export interface ModeProfile {
  name: string;
  agents: string[];
  skills: string[];
  hooks: string[];
  tools: string[];
  commands: string[];
}

/** Role an agent takes in the host: primary orchestrator or subagent. */
export type AgentMode = "primary" | "subagent";

/** Agent roles by agent name. */
export type AgentModeMap = Record<string, AgentMode>;

/** Agent colors by agent name, stored as upper-case hex. */
export type AgentColorMap = Record<string, string>;

/** Context pruning settings; each section configures one pass. */
export interface ContextPruningConfig {
  activeMessages?: number;
  activeTokens?: number;
  releasedPercent?: number;
  nudge?: ContextNudgeConfig;
  dedup?: ProducerGateConfig;
  purgeErrors?: ProducerGateConfig;
  compress?: CompressConfig;
  decompress?: DecompressConfig;
}
