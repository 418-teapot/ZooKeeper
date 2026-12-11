import { log } from "../../utils/logger.js";
import { isRecord } from "../records.js";

/** One skill pattern and its action; `*` matches any character run. */
export type SkillPermissionRule = {
  pattern: string;
  action: "allow" | "deny";
};

/** Skill rules per agent name; an absent agent is unrestricted. */
export type SkillPermissionMap = Record<string, SkillPermissionRule[]>;

/** Parses one agent's `permissions.skills`; invalid non-tables fail closed. */
export function parseAgentSkillRules(
  permissions: unknown,
  onInvalid?: (key: string, value: unknown) => void,
): SkillPermissionRule[] | undefined {
  if (!isRecord(permissions) || permissions.skills === undefined) {
    return undefined;
  }
  const skill = permissions.skills;
  if (typeof skill === "string") {
    return skill === "allow" ? [] : [{ pattern: "*", action: "deny" }];
  }
  if (!isRecord(skill)) {
    onInvalid?.("*", skill);
    return [{ pattern: "*", action: "deny" }];
  }

  const rules: SkillPermissionRule[] = [];
  for (const [pattern, value] of Object.entries(skill)) {
    if (value !== "allow" && value !== "deny") {
      if (typeof value !== "string") {
        onInvalid?.(pattern, value);
        continue;
      }
      rules.push({ pattern, action: "deny" });
      continue;
    }
    rules.push({ pattern, action: value });
  }
  return rules;
}

/** Reads skill rules from raw config; an unknown string denies the skill. */
export function parseSkillPermissions(rawConfig: any): SkillPermissionMap {
  const agents = rawConfig?.agents;
  if (!isRecord(agents)) return {};

  const permissions: SkillPermissionMap = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (!isRecord(entry)) continue;
    const rules = parseAgentSkillRules(entry.permissions, (key, value) => {
      log.warn({
        hook: "config",
        event: "skill_permission_invalid",
        agent: name,
        key,
        value,
      });
    });
    if (rules !== undefined) permissions[name] = rules;
  }
  return permissions;
}

function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const anchored = `^${escaped.replace(/\*/g, ".*")}$`;
  return new RegExp(anchored);
}

/** Longest, most exact matching pattern decides; no match allows. */
export function isSkillAllowed(
  rules: SkillPermissionRule[],
  skillName: string,
): boolean {
  const candidates = rules.filter((rule) =>
    patternToRegExp(rule.pattern).test(skillName),
  );
  if (candidates.length === 0) return true;

  candidates.sort((a, b) => {
    const exactA = !a.pattern.includes("*") ? 1 : 0;
    const exactB = !b.pattern.includes("*") ? 1 : 0;
    if (exactA !== exactB) return exactB - exactA;
    if (a.pattern.length !== b.pattern.length) {
      return b.pattern.length - a.pattern.length;
    }
    return 0;
  });

  return candidates[0].action === "allow";
}

/** Keeps the allowed skills; missing rules keep every skill. */
export function filterAllowedSkills(
  profileSkills: readonly string[],
  rules: SkillPermissionRule[] | undefined,
): string[] {
  if (rules === undefined) return [...profileSkills];
  return profileSkills.filter((name) => isSkillAllowed(rules, name));
}
