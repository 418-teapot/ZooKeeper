import type { ComposedResult } from "../../core/compose.js";
import type { ModeProfile } from "../../core/config-types.js";
import type { Selection, SelectionCategory } from "../../core/selection.js";
import type { ValidationLimits } from "../../core/validate.js";

export interface AntigravityAgentConfig {
  readonly mode: string | null;
  readonly disable: boolean;
  readonly modelRaw: string | null;
  readonly modelEnvVar: string | null;
  readonly permission: Record<string, unknown>;
}

export interface AntigravityCompileInput {
  readonly projectDir: string;
  readonly profile: ModeProfile;
  readonly agents: Record<string, AntigravityAgentConfig>;
  readonly modelTiers: Record<string, unknown> | null;
  readonly zoo?: Record<string, unknown> | null;
  readonly version: string | null;
}

export interface CleanSpec {
  readonly dir: string;
  readonly suffix: string | null;
  readonly backup: boolean;
}

export interface SummaryItem {
  readonly singular: string;
  readonly plural?: string;
  readonly count: number;
}

export interface BundleDelta {
  readonly writes?: Record<string, string>;
  readonly copies?: Record<string, string>;
  readonly cleans?: readonly CleanSpec[];
  readonly warnings?: readonly string[];
  readonly summary?: readonly SummaryItem[];
}

export interface BundlePlan {
  readonly writes: Record<string, string>;
  readonly copies: Record<string, string>;
  readonly cleans: readonly CleanSpec[];
  readonly warnings: readonly string[];
  readonly notices: readonly string[];
}

export interface CompileContext {
  readonly input: AntigravityCompileInput;
  readonly selection: Selection;
  readonly composed: ComposedResult;
  readonly limits: ValidationLimits;
}

export interface PluginComponent {
  readonly name: string;
  readonly categories?: readonly SelectionCategory[];
  compile(ctx: CompileContext): BundleDelta | Promise<BundleDelta>;
}
