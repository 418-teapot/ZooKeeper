import {
  defineSkill,
  type SkillUnitDescriptor,
  type UnitRef,
} from "../core/unit.js";

function skillUnit(
  name: string,
  requires: readonly UnitRef[],
): SkillUnitDescriptor {
  return defineSkill({
    name,
    needs: [],
    requires,
    create() {
      return { kind: "skill", skills: [{ name }] };
    },
  });
}

/** Skill units declaring companion tool or hook dependencies. */
export const DECLARED_SKILL_UNITS: readonly SkillUnitDescriptor[] = [
  skillUnit("compress-usage", [
    { kind: "tool", name: "compress" },
    { kind: "tool", name: "decompress" },
  ]),
  skillUnit("auto-debug", [{ kind: "hook", name: "auto-debug" }]),
];
