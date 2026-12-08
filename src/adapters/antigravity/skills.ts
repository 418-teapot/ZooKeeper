import { resolve } from "node:path";
import type { BundleDelta, CompileContext, PluginComponent } from "./types.js";

export const skillsComponent: PluginComponent = {
  name: "skills",
  category: "skills",
  compile(ctx: CompileContext): BundleDelta {
    const copies: Record<string, string> = {};
    const skillsRoot = resolve(ctx.input.projectDir, "skills");

    for (const skill of ctx.composed.skills) {
      copies[`skills/${skill.name}`] = resolve(skillsRoot, skill.name);
    }

    const cleans = [{ dir: "skills", suffix: null, backup: false }] as const;
    const count = Object.keys(copies).length;
    if (count === 0) {
      return { cleans };
    }

    return {
      copies,
      cleans,
      notices: [`Antigravity skills: 已导出 ${count} 个`],
    };
  },
};
