import { posix } from "node:path";
import type { EditRule, RuleEffect } from "./permission-rules.js";

export type { EditRule, RuleEffect };

/** Blocking match returned when a file path hits ask or deny edit rules. */
export interface EditRuleHit {
  readonly effect: "ask" | "deny";
  readonly resource: string;
  readonly path: string;
}

function normalizePath(rawPath: string): string {
  const slashed = rawPath.replace(/\\/g, "/");
  const normalized = posix.normalize(slashed);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isAbsolutePath(normPath: string): boolean {
  return normPath.startsWith("/");
}

function toRelativeToCwd(normTarget: string, normCwd: string): string | null {
  if (normCwd.length === 0) return null;
  if (normCwd === "/") {
    return normTarget.startsWith("/") && normTarget.length > 1
      ? normTarget.slice(1)
      : null;
  }
  if (normTarget.startsWith(`${normCwd}/`)) {
    return normTarget.slice(normCwd.length + 1);
  }
  return null;
}

function editGlobToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  if (normalized === "*") {
    return /^.*$/;
  }
  const escaped = normalized.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\*\*\/|\*\*|\*/g, (token) => {
    if (token === "**/") return "(?:.*/)?";
    if (token === "**") return ".*";
    return "[^/]*";
  });
  return new RegExp(`^${body}$`);
}

/**
 * Evaluates a target file path against ordered edit rules using last-match-wins.
 * Matches both `cwd`-relative (when under `cwd`) and normalized paths.
 */
export function evaluateEditRules(
  targetPath: string,
  rules: readonly EditRule[],
  cwd?: string,
): EditRuleHit | null {
  if (rules.length === 0 || targetPath.trim().length === 0) {
    return null;
  }

  const normTarget = normalizePath(targetPath);
  const normCwd =
    cwd !== undefined && cwd.trim().length > 0 ? normalizePath(cwd) : "";
  const resolvedTarget =
    isAbsolutePath(normCwd) && !isAbsolutePath(normTarget)
      ? normalizePath(
          `${normCwd.endsWith("/") ? normCwd : `${normCwd}/`}${normTarget}`,
        )
      : normTarget;
  const relPath =
    normCwd.length > 0 ? toRelativeToCwd(resolvedTarget, normCwd) : null;
  const candidates =
    relPath !== null ? [relPath, resolvedTarget] : [resolvedTarget];

  let matchedRule: EditRule | null = null;
  let matchedPath = resolvedTarget;

  for (const rule of rules) {
    const regex = editGlobToRegExp(rule.resource);
    const hitPath = candidates.find((candidate) => regex.test(candidate));
    if (hitPath !== undefined) {
      matchedRule = rule;
      matchedPath = hitPath;
    }
  }

  if (matchedRule === null || matchedRule.effect === "allow") {
    return null;
  }
  return {
    effect: matchedRule.effect,
    resource: matchedRule.resource,
    path: matchedPath,
  };
}
