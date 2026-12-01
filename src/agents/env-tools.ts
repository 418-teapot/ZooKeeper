import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Shell tools the host PATH provides; a missing tool stays unrouted. */
export interface EnvTools {
  rg: boolean;
  fd: "fd" | "fdfind" | null;
}

function isExecutable(dirs: readonly string[], name: string): boolean {
  for (const dir of dirs) {
    try {
      const path = join(dir, name);
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

/** Probes PATH for rg and fd; an absent binary stays disabled. */
export function detectEnvTools(pathEnv?: string): EnvTools {
  const raw = pathEnv ?? process.env.PATH ?? "";
  const dirs = raw.split(delimiter).filter((dir) => dir !== "");
  return {
    rg: isExecutable(dirs, "rg"),
    fd: isExecutable(dirs, "fd")
      ? "fd"
      : isExecutable(dirs, "fdfind")
        ? "fdfind"
        : null,
  };
}

/** Availability snapshot of the running host, taken once at load time. */
export const ENV_TOOLS: EnvTools = detectEnvTools();

/** Prompt bullets that require rg or fd; skipped when a tool is absent. */
export function envToolsRules(tools: EnvTools = ENV_TOOLS): string {
  const bullets: string[] = [];
  if (tools.rg) {
    bullets.push("- 搜索文本内容时使用 `rg`，**不得**使用 `grep`");
  }
  if (tools.fd !== null) {
    bullets.push(`- 查找文件时使用 \`${tools.fd}\`，**不得**使用 \`find\``);
  }
  return bullets.join("\n");
}
