import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "../../core/records.js";
import type { ValidationLimits } from "../../core/validate.js";
import { judgeSubagentPrompt } from "../../hooks/subagent-prompt/hook.js";

declare const __ZOO_LIMITS__: ValidationLimits | undefined;

export interface HookDecisionAllow {
  readonly decision: "allow";
}

export interface HookDecisionDeny {
  readonly decision: "deny";
  readonly reason: string;
}

export type HookDecision = HookDecisionAllow | HookDecisionDeny;

const ALLOW_DECISION: HookDecisionAllow = { decision: "allow" };

export function isDirectEntrypoint(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}

function writeStderrError(err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[zookeeper:hook-cli] fail-open: ${detail}\n`);
}

function readEmbeddedLimits(): ValidationLimits {
  return typeof __ZOO_LIMITS__ !== "undefined" && isRecord(__ZOO_LIMITS__)
    ? __ZOO_LIMITS__
    : {};
}

/**
 * Evaluates a PreToolUse hook payload; fails open on parse or runtime errors
 * because Antigravity treats non-zero exit or invalid JSON as tool denial.
 */
export function evaluatePreToolUse(
  rawStdin: string,
  limits: ValidationLimits = {},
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

    if (toolCall.name !== "invoke_subagent") {
      return ALLOW_DECISION;
    }

    const args = isRecord(toolCall.args) ? toolCall.args : undefined;
    const rawPrompt = args?.Prompt;
    const prompt = typeof rawPrompt === "string" ? rawPrompt : undefined;
    const refusal = judgeSubagentPrompt({ prompt }, limits);
    if (refusal !== null) {
      return { decision: "deny", reason: refusal.reason };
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
    const decision = evaluatePreToolUse(raw, readEmbeddedLimits());
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  } catch (err) {
    writeStderrError(err);
    process.stdout.write(`${JSON.stringify(ALLOW_DECISION)}\n`);
  }
}
