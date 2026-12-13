import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unit as dolphinUnit } from "./agents/dolphin.js";
import { unit as molaUnit } from "./agents/mola.js";
import { promptAgentUnits } from "./agents/prompt-agents.js";
import { unit as debugCommandUnit } from "./commands/debug/index.js";
import { unit as goCommandUnit } from "./commands/go/index.js";
import { unit as switchCommandUnit } from "./commands/switch/index.js";
import { unit as viewCommandUnit } from "./commands/view/index.js";
import {
  defineSkill,
  type SkillUnitDescriptor,
  type UnitDescriptor,
} from "./core/unit.js";
import { unit as autoDebugUnit } from "./hooks/auto-debug/index.js";
import { unit as contextPruningUnit } from "./hooks/context-pruning/index.js";
import { unit as directWorkNudgeUnit } from "./hooks/direct-work-nudge/index.js";
import { unit as jsonErrorNudgeUnit } from "./hooks/json-error-nudge/index.js";
import { unit as postSubagentNudgeUnit } from "./hooks/post-subagent-nudge/index.js";
import { unit as replyStripUnit } from "./hooks/reply-strip/index.js";
import { unit as subagentDelegationUnit } from "./hooks/subagent-delegation/index.js";
import { unit as subagentPromptUnit } from "./hooks/subagent-prompt/index.js";
import { unit as todoContinuationUnit } from "./hooks/todo-continuation/index.js";
import { DECLARED_SKILL_UNITS } from "./skills/index.js";
import { unit as askToolUnit } from "./tools/ask.js";
import { unit as compressToolUnit } from "./tools/compress.js";
import { unit as decompressToolUnit } from "./tools/decompress.js";
import { unit as fetchToolUnit } from "./tools/fetch.js";
import { unit as subagentToolUnit } from "./tools/subagent.js";
import { unit as todoToolUnit } from "./tools/todo.js";

function sourceDir(): string {
  const moduleUrl = fileURLToPath(import.meta.url);
  try {
    return dirname(realpathSync(moduleUrl));
  } catch {
    return dirname(moduleUrl);
  }
}

/** Skill units from the skill dir; an unreadable dir yields an empty list. */
export function discoverSkillUnits(
  skillsDir: string,
  declared: readonly SkillUnitDescriptor[] = [],
): SkillUnitDescriptor[] {
  const declaredByName = new Map(declared.map((unit) => [unit.name, unit]));
  try {
    return readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => {
        if (entry.isDirectory()) return true;
        if (!entry.isSymbolicLink()) return false;
        try {
          return statSync(resolve(skillsDir, entry.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort()
      .map((name) => declaredByName.get(name) ?? makeSkillUnit(name));
  } catch {
    return [];
  }
}

function makeSkillUnit(name: string): SkillUnitDescriptor {
  return defineSkill({
    name,
    needs: [],
    create() {
      return { kind: "skill", skills: [{ name }] };
    },
  });
}

const skillUnits: SkillUnitDescriptor[] = discoverSkillUnits(
  resolve(sourceDir(), "../skills"),
  DECLARED_SKILL_UNITS,
);

/** All units the runtime can select: agents, skills, hooks, tools, commands. */
export const REGISTRY: UnitDescriptor[] = [
  subagentPromptUnit,
  subagentDelegationUnit,
  jsonErrorNudgeUnit,
  directWorkNudgeUnit,
  postSubagentNudgeUnit,
  contextPruningUnit,
  replyStripUnit,
  todoContinuationUnit,
  autoDebugUnit,
  compressToolUnit,
  decompressToolUnit,
  fetchToolUnit,
  subagentToolUnit,
  askToolUnit,
  todoToolUnit,
  goCommandUnit,
  switchCommandUnit,
  debugCommandUnit,
  viewCommandUnit,
  dolphinUnit,
  molaUnit,
  ...promptAgentUnits,
  ...skillUnits,
];
