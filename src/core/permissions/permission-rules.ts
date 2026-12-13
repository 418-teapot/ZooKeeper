import { isRecord } from "../records.js";

/** Outcome of one agent permission rule. */
export type RuleEffect = "allow" | "ask" | "deny";

/** Parsed permission rule scoped to one agent and action. */
export interface PermissionRule {
  readonly resource: string;
  readonly effect: RuleEffect;
}

/** Parsed shell permission rule scoped to one agent. */
export type ShellRule = PermissionRule;

/** Parsed edit permission rule scoped to one agent. */
export type EditRule = PermissionRule;

/** Shell and edit permission rules extracted from one agent config. */
export interface AgentPermissionRules {
  readonly shell: readonly ShellRule[];
  readonly edit: readonly EditRule[];
}

function isRuleEffect(value: unknown): value is RuleEffect {
  return value === "allow" || value === "ask" || value === "deny";
}

/**
 * Parses `permissions.rules` in one pass, extracting `shell` and `edit` rules
 * while reporting malformed entries once.
 */
export function parseAgentPermissionRules(
  rawRules: unknown,
  onInvalid?: (index: number, item: unknown) => void,
): AgentPermissionRules {
  if (rawRules === undefined || rawRules === null) {
    return { shell: [], edit: [] };
  }
  if (!Array.isArray(rawRules)) {
    onInvalid?.(-1, rawRules);
    return { shell: [], edit: [] };
  }

  const shell: ShellRule[] = [];
  const edit: EditRule[] = [];

  for (let index = 0; index < rawRules.length; index += 1) {
    const item = rawRules[index];
    if (!isRecord(item)) {
      onInvalid?.(index, item);
      continue;
    }
    if (typeof item.action !== "string" || item.action.trim().length === 0) {
      onInvalid?.(index, item);
      continue;
    }
    if (item.action !== "shell" && item.action !== "edit") {
      continue;
    }
    if (
      typeof item.resource !== "string" ||
      item.resource.trim().length === 0 ||
      !isRuleEffect(item.effect)
    ) {
      onInvalid?.(index, item);
      continue;
    }
    const rule: PermissionRule = {
      resource: item.resource,
      effect: item.effect,
    };
    if (item.action === "shell") {
      shell.push(rule);
    } else {
      edit.push(rule);
    }
  }

  return { shell, edit };
}
