import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateEditRules } from "../../core/permissions/edit-rules.js";
import type {
  EditRule,
  ShellRule,
} from "../../core/permissions/permission-rules.js";
import { evaluateShellRules } from "../../core/permissions/shell-rules.js";
import { isRecord } from "../../core/records.js";
import { judgeSubagentPrompt } from "../../hooks/subagent-prompt/hook.js";
import type { AntigravityHookConfig } from "./types.js";

declare const __ZOO_HOOK_CONFIG__: AntigravityHookConfig | undefined;

export interface HookDecisionAllow {
  readonly decision: "allow";
}

export interface HookDecisionAsk {
  readonly decision: "ask";
  readonly reason: string;
}

export interface HookDecisionDeny {
  readonly decision: "deny";
  readonly reason: string;
}

export type HookDecision =
  | HookDecisionAllow
  | HookDecisionAsk
  | HookDecisionDeny;

const ALLOW_DECISION: HookDecisionAllow = { decision: "allow" };

const DEFAULT_HOOK_CONFIG: AntigravityHookConfig = {
  limits: {},
  agents: {},
};

export function isDirectEntrypoint(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}

/** Parses `--agent <name>` from CLI arguments. */
export function parseAgentArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--agent") continue;
    const next = argv[i + 1];
    if (typeof next !== "string") return null;
    const trimmed = next.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function writeStderrError(err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[zookeeper:hook-cli] fail-open: ${detail}\n`);
}

function readEmbeddedHookConfig(): AntigravityHookConfig {
  return typeof __ZOO_HOOK_CONFIG__ !== "undefined"
    ? __ZOO_HOOK_CONFIG__
    : DEFAULT_HOOK_CONFIG;
}

function toRuleHookDecision(
  effect: "ask" | "deny",
  label: string,
  target: string,
  resource: string,
  verb: string,
): HookDecision {
  if (effect === "deny") {
    return {
      decision: "deny",
      reason: `${label} "${target}" 命中禁止规则 "${resource}"，已拒绝${verb}`,
    };
  }
  return {
    decision: "ask",
    reason: `${label} "${target}" 命中确认规则 "${resource}"，需要用户确认`,
  };
}

function evaluateRunCommand(
  toolCall: Record<string, unknown>,
  shellRules: readonly ShellRule[],
): HookDecision {
  if (shellRules.length === 0) return ALLOW_DECISION;
  const args = isRecord(toolCall.args) ? toolCall.args : undefined;
  const commandLine = args?.CommandLine;
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return ALLOW_DECISION;
  }
  const hit = evaluateShellRules(commandLine, shellRules);
  if (hit === null) return ALLOW_DECISION;
  return toRuleHookDecision(
    hit.effect,
    "命令",
    hit.segment,
    hit.resource,
    "执行",
  );
}

function evaluateEditTool(
  payload: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  editRules: readonly EditRule[],
): HookDecision {
  if (editRules.length === 0) return ALLOW_DECISION;
  const args = isRecord(toolCall.args) ? toolCall.args : undefined;
  const targetPath = args?.Path;
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return ALLOW_DECISION;
  }
  const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
  const hit = evaluateEditRules(targetPath, editRules, cwd);
  if (hit === null) return ALLOW_DECISION;
  return toRuleHookDecision(
    hit.effect,
    "文件路径",
    hit.path,
    hit.resource,
    "写入",
  );
}

/**
 * Evaluates a PreToolUse hook payload for one agent; fails open on parse or
 * runtime errors because Antigravity treats non-zero exit as tool denial.
 */
export function evaluatePreToolUse(
  rawStdin: string,
  agentName: string | null = null,
  config: AntigravityHookConfig = DEFAULT_HOOK_CONFIG,
  onError: (err: unknown) => void = writeStderrError,
): HookDecision {
  try {
    const parsed: unknown = JSON.parse(rawStdin);
    if (!isRecord(parsed)) {
      onError(new Error("PreToolUse payload must be a JSON object"));
      return ALLOW_DECISION;
    }

    if (parsed.hookEventName !== "PreToolUse") {
      return ALLOW_DECISION;
    }

    const toolCall = parsed.toolCall;
    if (!isRecord(toolCall)) {
      onError(new Error("PreToolUse payload missing toolCall object"));
      return ALLOW_DECISION;
    }

    if (
      agentName === null ||
      agentName.length === 0 ||
      !Object.hasOwn(config.agents, agentName)
    ) {
      return ALLOW_DECISION;
    }
    const agentCfg = config.agents[agentName];

    if (toolCall.name === "invoke_subagent") {
      if (!agentCfg.subagentPrompt) {
        return ALLOW_DECISION;
      }
      const args = isRecord(toolCall.args) ? toolCall.args : undefined;
      const rawPrompt = args?.Prompt;
      const prompt = typeof rawPrompt === "string" ? rawPrompt : undefined;
      const refusal = judgeSubagentPrompt({ prompt }, config.limits);
      if (refusal !== null) {
        return { decision: "deny", reason: refusal.reason };
      }
      return ALLOW_DECISION;
    }

    if (toolCall.name === "run_command") {
      return evaluateRunCommand(toolCall, agentCfg.shellRules ?? []);
    }

    if (toolCall.name === "write_file" || toolCall.name === "edit_file") {
      return evaluateEditTool(parsed, toolCall, agentCfg.editRules ?? []);
    }

    return ALLOW_DECISION;
  } catch (err) {
    onError(err);
    return ALLOW_DECISION;
  }
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  try {
    const raw = readFileSync(0, "utf-8");
    const agentName = parseAgentArg(process.argv.slice(2));
    const decision = evaluatePreToolUse(
      raw,
      agentName,
      readEmbeddedHookConfig(),
    );
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  } catch (err) {
    writeStderrError(err);
    process.stdout.write(`${JSON.stringify(ALLOW_DECISION)}\n`);
  }
}
