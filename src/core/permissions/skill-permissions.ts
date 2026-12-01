import { log } from "../../utils/logger.js";

/** One skill pattern and its action; `*` matches any character run. */
export type SkillPermissionRule = {
  pattern: string;
  action: "allow" | "deny";
};

/** Skill rules per agent name; an absent agent is unrestricted. */
export type SkillPermissionMap = Record<string, SkillPermissionRule[]>;

/** Reads skill rules from raw config; an unknown string denies the skill. */
export function parseSkillPermissions(rawConfig: any): SkillPermissionMap {
  const agents = rawConfig?.agent as Record<string, unknown> | undefined;
  if (agents == null || typeof agents !== "object" || Array.isArray(agents)) {
    return {};
  }

  const permissions: SkillPermissionMap = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const permission = (entry as Record<string, unknown>).permission;
    if (permission == null || typeof permission !== "object") continue;
    const skill = (permission as Record<string, unknown>).skill;
    if (skill == null || typeof skill !== "object" || Array.isArray(skill)) {
      continue;
    }

    const rules: SkillPermissionRule[] = [];
    for (const [pattern, value] of Object.entries(
      skill as Record<string, unknown>,
    )) {
      if (value !== "allow" && value !== "deny") {
        if (typeof value !== "string") {
          log.warn({
            hook: "config",
            event: "skill_permission_invalid",
            agent: name,
            key: pattern,
            value,
          });
          continue;
        }
        rules.push({ pattern, action: "deny" });
        continue;
      }
      rules.push({ pattern, action: value });
    }
    permissions[name] = rules;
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
