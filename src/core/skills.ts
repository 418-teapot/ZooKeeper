import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { log } from "../utils/logger.js";

/** Returns paths of enabled skill directories; a missing root gives none. */
export function scanSkillDirectories(
  skillsDir: string,
  profileSkills: string[],
): string[] {
  const paths: string[] = [];
  try {
    for (const entry of readdirSync(skillsDir)) {
      if (!profileSkills.includes(entry)) continue;
      const fullPath = resolve(skillsDir, entry);
      if (!statSync(fullPath).isDirectory()) continue;
      paths.push(fullPath);
      log.debug({ hook: "plugin", event: "skill_registered", skill: entry });
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") {
      log.warn({
        hook: "plugin",
        event: "skill_register_error",
        error: String(err),
      });
    }
  }
  return paths;
}
