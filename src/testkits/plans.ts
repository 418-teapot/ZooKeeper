import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "./tmp.js";

export interface PlanFixture {
  planPath: string;
  baseDir: string;
}

export function writePlanFile(
  baseDir: string,
  filename: string,
  frontmatter: Record<string, string>,
  body: string,
): string {
  const fmLines = Object.entries(frontmatter)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  const content = `---\n${fmLines}\n---\n\n${body}`;
  const dir = join(baseDir, ".zoo", "plans");
  mkdirSync(dir, { recursive: true });
  const planPath = join(dir, filename);
  writeFileSync(planPath, content, "utf-8");
  return planPath;
}

export function createPlanFile(status: string): PlanFixture {
  const baseDir = makeTmpDir("zoo-plan-fixture");
  const planPath = writePlanFile(
    baseDir,
    "test-plan.md",
    { status, slug: "test-plan" },
    "# Test Plan",
  );
  return { planPath, baseDir };
}

export function cleanupPlan(planPath: string): void {
  try {
    rmSync(planPath, { recursive: true, force: true });
  } catch {}
}

export function cleanupPlanDir(baseDir: string): void {
  try {
    rmSync(join(baseDir, ".zoo", "plans"), {
      recursive: true,
      force: true,
    });
  } catch {}
}
