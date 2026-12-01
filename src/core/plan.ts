import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** Plan file matched by status, with its raw content and slug. */
export interface FoundPlan {
  path: string;
  content: string;
  slug: string;
}

/** Absolute plan directory, `.zoo/plans` under `baseDir`. */
export function plansDir(baseDir: string): string {
  return resolve(baseDir, ".zoo", "plans");
}

/** Flat string keys of the leading block, or null when it is absent. */
export function parseFrontmatter(
  content: string,
): Record<string, string> | null {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;

  const frontmatter: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const trimmedLine = line.replace(/\r$/, "");
    const kv = trimmedLine.match(/^(\w[\w-]*)\s*:\s*(.+)/);
    if (kv) {
      frontmatter[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return frontmatter;
}

/** Newest plan whose `status` matches; null when none matches or reads. */
export function findPlanByStatus(
  baseDir: string,
  targetStatus: string,
): FoundPlan | null {
  if (!baseDir) return null;
  const dir = plansDir(baseDir);
  if (!existsSync(dir)) return null;

  const entries = readdirSync(dir, { encoding: "utf-8" });
  const mdFiles = entries.filter((e) => e.endsWith(".md"));

  const filesWithMtime = mdFiles.map((file) => {
    const filePath = join(dir, file);
    try {
      const stat = statSync(filePath);
      return { file, mtime: stat.mtimeMs };
    } catch {
      return { file, mtime: 0 };
    }
  });

  filesWithMtime.sort((a, b) => b.mtime - a.mtime);

  for (const { file } of filesWithMtime) {
    const filePath = join(dir, file);
    let content: string;
    try {
      content = readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }
    const fm = parseFrontmatter(content);
    if (fm?.status === targetStatus) {
      return {
        path: filePath,
        content,
        slug: fm.slug ?? file.replace(/\.md$/, ""),
      };
    }
  }

  return null;
}

/** Rewrites the `status` line; content without one is returned unchanged. */
export function updatePlanStatus(content: string, newStatus: string): string {
  return content.replace(/^status:\s*\S+/m, () => `status: ${newStatus}`);
}

/** Overwrites the plan file at `planPath` with `content`. */
export function writePlan(planPath: string, content: string): void {
  writeFileSync(planPath, content, "utf-8");
}

/** Counts unchecked `- [ ]` TODO lines. */
export function countOpenTodos(content: string): number {
  const matches = content.match(/^- \[ \]/gm);
  return matches ? matches.length : 0;
}

/** True when the plan has no unchecked TODO line. */
export function allTodosDone(content: string): boolean {
  return countOpenTodos(content) === 0;
}

/** Prompt text that points the new session at the plan file. */
export function buildPlanReference(planPath: string): string {
  return (
    `Plan file: ${planPath}\n\n` +
    "Read this file at the start of execution. " +
    "Update the plan's TODO checkboxes as you complete each task. " +
    "When all TODOs are finished, update status to done."
  );
}

/** User-facing confirmation naming the agent that took the plan. */
export function buildConfirmText(agent: string): string {
  return `Plan handed off to ${agent}.`;
}
