import type { RuleEffect, ShellRule } from "./permission-rules.js";

export type { RuleEffect as ShellRuleEffect, ShellRule };

/** Blocking match returned when a shell command hits ask or deny rules. */
export interface ShellRuleHit {
  readonly effect: "ask" | "deny";
  readonly resource: string;
  readonly segment: string;
}

type QuoteMode = "none" | "single" | "double";

/**
 * Splits a shell command on unquoted top-level separators (`&&`, `||`, `|&`,
 * `&`, `;`, `|`, `\n`), collapses unquoted horizontal whitespace, and trims
 * segments.
 */
export function splitShellCommand(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let mode: QuoteMode = "none";
  let hasUnescapedSpace = false;

  const flush = () => {
    const cleaned = current.trim();
    if (cleaned.length > 0) {
      segments.push(cleaned);
    }
    current = "";
    hasUnescapedSpace = false;
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (mode === "single") {
      current += ch;
      if (ch === "'") mode = "none";
      i += 1;
      continue;
    }
    if (mode === "double") {
      if (ch === "\\" && i + 1 < command.length) {
        current += command.slice(i, i + 2);
        i += 2;
      } else {
        current += ch;
        if (ch === '"') mode = "none";
        i += 1;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\n") {
        i += 2;
      } else {
        current += command.slice(i, i + 2);
        hasUnescapedSpace = false;
        i += 2;
      }
    } else if (ch === "'") {
      mode = "single";
      current += ch;
      hasUnescapedSpace = false;
      i += 1;
    } else if (ch === '"') {
      mode = "double";
      current += ch;
      hasUnescapedSpace = false;
      i += 1;
    } else if (
      (ch === "&" && command[i + 1] === "&") ||
      (ch === "|" && (command[i + 1] === "|" || command[i + 1] === "&"))
    ) {
      flush();
      i += 2;
    } else if (
      ch === "&" &&
      command[i - 1] !== ">" &&
      command[i - 1] !== "<" &&
      command[i + 1] !== ">"
    ) {
      flush();
      i += 1;
    } else if (ch === ";" || ch === "|" || ch === "\n") {
      flush();
      i += 1;
    } else if (ch === " " || ch === "\t") {
      if (!hasUnescapedSpace) {
        current += " ";
        hasUnescapedSpace = true;
      }
      i += 1;
    } else {
      current += ch;
      hasUnescapedSpace = false;
      i += 1;
    }
  }
  flush();
  return segments;
}

function patternToRegExp(pattern: string): RegExp {
  const collapsed = pattern.replace(/[ \t]+/g, " ");
  let body = collapsed
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  if (body.endsWith(" .*")) {
    body = `${body.slice(0, -3)}( .*)?`;
  }
  return new RegExp(`^${body}$`, "s");
}

function evaluateSegment(
  segment: string,
  compiled: readonly { readonly rule: ShellRule; readonly regex: RegExp }[],
): ShellRuleHit | null {
  let matched: ShellRule | null = null;
  for (const entry of compiled) {
    if (entry.regex.test(segment)) {
      matched = entry.rule;
    }
  }
  if (matched === null || matched.effect === "allow") {
    return null;
  }
  return {
    effect: matched.effect,
    resource: matched.resource,
    segment,
  };
}

/**
 * Evaluates a shell command against ordered rules. Uses last-match-wins per
 * segment and returns the strictest blocking hit (`deny` > `ask`) across all
 * compound segments, or `null` when allowed.
 */
export function evaluateShellRules(
  command: string,
  rules: readonly ShellRule[],
): ShellRuleHit | null {
  if (rules.length === 0) return null;
  const segments = splitShellCommand(command);
  if (segments.length === 0) return null;

  const compiled = rules.map((rule) => ({
    rule,
    regex: patternToRegExp(rule.resource),
  }));

  let strictest: ShellRuleHit | null = null;
  for (const segment of segments) {
    const hit = evaluateSegment(segment, compiled);
    if (hit === null) continue;
    if (hit.effect === "deny") {
      return hit;
    }
    if (strictest === null) {
      strictest = hit;
    }
  }
  return strictest;
}
