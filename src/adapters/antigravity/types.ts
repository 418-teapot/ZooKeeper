import type { ComposedResult } from "../../core/compose.js";
import type {
  AutoDebugConfig,
  ContinuationConfig,
} from "../../core/config-types.js";
import type {
  EditRule,
  ShellRule,
} from "../../core/permissions/permission-rules.js";
import type { Selection, SelectionCategory } from "../../core/selection.js";
import type { ValidationLimits } from "../../core/validate.js";

export interface AntigravityAgentPermissions {
  readonly deny?: readonly string[];
  readonly skills?: unknown;
  readonly rules?: readonly unknown[];
}

export interface AntigravityAgentConfig {
  readonly mode: string | null;
  readonly tier: string | null;
  readonly permissions: AntigravityAgentPermissions;
}

export interface AntigravityRuntimeProfile {
  readonly agents: readonly string[];
  readonly skills: readonly string[];
  readonly hooks: readonly string[];
  readonly tools: readonly string[];
  readonly commands: readonly string[];
}

export interface AntigravityRuntimeState {
  readonly schemaVersion: number;
  readonly mode: string;
  readonly profile: AntigravityRuntimeProfile;
  readonly agents: Record<string, AntigravityAgentConfig>;
  readonly runtime?: Record<string, unknown> | null;
}

export interface AntigravityCompileInput {
  readonly projectDir: string;
  readonly runtimeState: AntigravityRuntimeState;
  readonly tierMap: Record<string, unknown> | null;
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
  readonly hooksEnabled?: boolean;
  readonly continuationConfig?: ContinuationConfig;
  readonly autoDebugConfig?: AutoDebugConfig;
}

export interface AntigravityAgentHookConfig {
  readonly subagentPrompt?: boolean;
  readonly jsonErrorNudge?: boolean;
  readonly directWorkNudge?: boolean;
  readonly postSubagentNudge?: boolean;
  readonly todoContinuationMaxWakes?: number;
  readonly autoDebugMaxWakes?: number;
  readonly shellRules?: readonly ShellRule[];
  readonly editRules?: readonly EditRule[];
}

export interface AntigravityHookConfig {
  readonly limits: ValidationLimits;
  readonly agents: Readonly<Record<string, AntigravityAgentHookConfig>>;
}

export interface PluginComponent {
  readonly name: string;
  readonly categories?: readonly SelectionCategory[];
  compile(ctx: CompileContext): BundleDelta | Promise<BundleDelta>;
}
