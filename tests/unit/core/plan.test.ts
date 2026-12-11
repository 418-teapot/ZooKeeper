import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  allTodosDone,
  buildConfirmText,
  buildPlanReference,
  countOpenTodos,
  findPlanByStatus,
  parseFrontmatter,
  plansDir,
  updatePlanStatus,
  writePlan,
} from "../../../src/core/plan.js";
import { writePlanFile } from "../../testkits/plans.js";
import { makeTmpDir } from "../../testkits/tmp.js";

function tmpDir(): string {
  return makeTmpDir("zoo-plan-test");
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

describe("plansDir", () => {
  it("returns path under <baseDir>/.zoo/plans", () => {
    const base = tmpDir();
    const dir = plansDir(base);
    assert.strictEqual(dir, join(base, ".zoo", "plans"));
    cleanup(base);
  });

  it("returns absolute path", () => {
    const base = tmpDir();
    const dir = plansDir(base);
    assert.ok(dir.includes(".zoo/plans"));
    cleanup(base);
  });
});

describe("parseFrontmatter", () => {
  it("parses basic frontmatter", () => {
    const content = `---\nstatus: planning-done\nslug: my-plan\n---\n# Title\n`;
    const fm = parseFrontmatter(content);
    assert.deepEqual(fm, { status: "planning-done", slug: "my-plan" });
  });

  it("strips quotes from values", () => {
    const content = `---\nstatus: "executing"\nslug: 'test-plan'\n---\n`;
    const fm = parseFrontmatter(content);
    assert.deepEqual(fm, { status: "executing", slug: "test-plan" });
  });

  it("returns null when no frontmatter exists", () => {
    const fm = parseFrontmatter("# Just a title\n");
    assert.strictEqual(fm, null);
  });

  it("returns empty object for empty frontmatter block", () => {
    const fm = parseFrontmatter("---\n\n---\n# Title\n");
    assert.deepEqual(fm, {});
  });

  it("ignores lines that do not match key: value", () => {
    const content = `---\nstatus: done\n# This is a comment\n---\n`;
    const fm = parseFrontmatter(content);
    assert.deepEqual(fm, { status: "done" });
  });

  it("supports hyphenated keys", () => {
    const content = `---\nplan-status: ready\n---\n`;
    const fm = parseFrontmatter(content);
    assert.deepEqual(fm, { "plan-status": "ready" });
  });
});

describe("findPlanByStatus", () => {
  it("returns null when plans directory does not exist", () => {
    const base = tmpDir();
    const plan = findPlanByStatus(base, "planning-done");
    assert.strictEqual(plan, null);
    cleanup(base);
  });

  it("returns null when baseDir is empty (no hidden cwd scan)", () => {
    const plan = findPlanByStatus("", "planning-done");
    assert.strictEqual(plan, null);
  });

  it("finds a plan with matching status", () => {
    const base = tmpDir();
    const planPath = writePlanFile(
      base,
      "my-plan.md",
      { status: "planning-done", slug: "my-plan" },
      "# my-plan.md",
    );

    const plan = findPlanByStatus(base, "planning-done");
    assert.notStrictEqual(plan, null);
    assert.strictEqual(plan?.path, planPath);
    assert.strictEqual(plan?.slug, "my-plan");
    assert.ok(plan?.content.includes("# my-plan.md"));

    cleanup(base);
  });

  it("returns the NEWEST plan when multiple match (mtime-desc)", () => {
    const base = tmpDir();
    const olderPath = writePlanFile(
      base,
      "older.md",
      { status: "planning-done", slug: "older" },
      "# older.md",
    );
    const newerPath = writePlanFile(
      base,
      "newer.md",
      { status: "planning-done", slug: "newer" },
      "# newer.md",
    );

    const reference = Date.now();
    utimesSync(
      olderPath,
      new Date(reference - 60000),
      new Date(reference - 60000),
    );
    utimesSync(newerPath, new Date(reference), new Date(reference));

    const plan = findPlanByStatus(base, "planning-done");
    assert.notStrictEqual(plan, null);
    assert.strictEqual(plan?.path, newerPath);
    assert.strictEqual(plan?.slug, "newer");

    cleanup(base);
  });

  it("returns null when no plan matches the target status", () => {
    const base = tmpDir();
    writePlanFile(
      base,
      "executing-plan.md",
      { status: "executing", slug: "exec-plan" },
      "# executing-plan.md",
    );

    const plan = findPlanByStatus(base, "planning-done");
    assert.strictEqual(plan, null);

    cleanup(base);
  });

  it("uses filename as slug fallback when frontmatter lacks slug", () => {
    const base = tmpDir();
    const _planPath = writePlanFile(
      base,
      "fallback-slug.md",
      { status: "planning-done" },
      "# fallback-slug.md",
    );

    const plan = findPlanByStatus(base, "planning-done");
    assert.notStrictEqual(plan, null);
    assert.strictEqual(plan?.slug, "fallback-slug");

    cleanup(base);
  });

  it("ignores non-markdown files", () => {
    const base = tmpDir();
    const plansDirPath = join(base, ".zoo", "plans");
    mkdirSync(plansDirPath, { recursive: true });
    writeFileSync(join(plansDirPath, "readme.txt"), "not a plan");
    const planPath = writePlanFile(
      base,
      "real-plan.md",
      { status: "planning-done" },
      "# real-plan.md",
    );

    const plan = findPlanByStatus(base, "planning-done");
    assert.notStrictEqual(plan, null);
    assert.strictEqual(plan?.path, planPath);

    cleanup(base);
  });

  it("skips directories named .md instead of aborting the lookup", () => {
    const base = tmpDir();
    const plansDirPath = join(base, ".zoo", "plans");
    mkdirSync(plansDirPath, { recursive: true });

    mkdirSync(join(plansDirPath, "bad.md"), { recursive: true });

    const realPath = writePlanFile(
      base,
      "real.md",
      { status: "planning-done", slug: "real" },
      "# real.md",
    );

    const plan = findPlanByStatus(base, "planning-done");
    assert.notStrictEqual(plan, null);
    assert.strictEqual(plan?.path, realPath);
    assert.strictEqual(plan?.slug, "real");

    cleanup(base);
  });
});

describe("updatePlanStatus", () => {
  it("replaces status in frontmatter", () => {
    const content = `---\nstatus: planning-done\n---\n# Plan\n`;
    const updated = updatePlanStatus(content, "executing");
    assert.strictEqual(updated, `---\nstatus: executing\n---\n# Plan\n`);
  });

  it("replaces status with different values", () => {
    const content = `---\nstatus: draft\n---\n# Plan\n`;
    const updated = updatePlanStatus(content, "done");
    assert.strictEqual(updated, `---\nstatus: done\n---\n# Plan\n`);
  });

  it("does not modify other frontmatter fields", () => {
    const content = `---\nstatus: planning-done\nslug: my-plan\n---\n# Plan\n`;
    const updated = updatePlanStatus(content, "executing");
    assert.ok(updated.includes("slug: my-plan"));
    assert.ok(updated.includes("status: executing"));
  });

  it("returns unchanged content when no status line exists", () => {
    const content = `---\nslug: my-plan\n---\n# Plan\n`;
    const updated = updatePlanStatus(content, "executing");
    assert.strictEqual(updated, content);
  });
});

describe("writePlan", () => {
  it("writes content to the specified path", () => {
    const dir = tmpDir();
    const planPath = join(dir, "test-plan.md");

    writePlan(planPath, "# Test Plan\n");

    const readBack = readFileSync(planPath, "utf-8");
    assert.strictEqual(readBack, "# Test Plan\n");

    unlinkSync(planPath);
    cleanup(dir);
  });
});

describe("buildPlanReference", () => {
  it("includes the plan file path", () => {
    const ref = buildPlanReference("/workspace/.zoo/plans/my-plan.md");
    assert.ok(ref.includes("Plan file: /workspace/.zoo/plans/my-plan.md"));
  });

  it("includes instructions to read and update the plan", () => {
    const ref = buildPlanReference("/path/to/plan.md");
    assert.ok(ref.includes("Read this file at the start of execution"));
    assert.ok(ref.includes("Update the plan's TODO checkboxes"));
    assert.ok(
      ref.includes("When all TODOs are finished, update status to done"),
    );
  });
});

describe("buildConfirmText", () => {
  it("names the executor the handoff ran with", () => {
    const text = buildConfirmText("alpha");
    assert.strictEqual(text, "Plan handed off to alpha.");
  });

  it("does not assume the orchestrator name", () => {
    assert.strictEqual(buildConfirmText("beta"), "Plan handed off to beta.");
  });
});

describe("countOpenTodos", () => {
  it("returns 0 for empty string", () => {
    assert.strictEqual(countOpenTodos(""), 0);
  });

  it("returns 1 for one open and one checked task", () => {
    assert.strictEqual(countOpenTodos("- [ ] task\n- [x] done"), 1);
  });

  it("returns 0 when all tasks are checked", () => {
    assert.strictEqual(countOpenTodos("- [x] a\n- [x] b"), 0);
  });

  it("returns 2 for multiple open tasks", () => {
    assert.strictEqual(countOpenTodos("- [ ] a\n- [ ] b\n- [x] c"), 2);
  });
});

describe("allTodosDone", () => {
  it("returns true when all tasks are checked", () => {
    assert.strictEqual(allTodosDone("- [x] a\n- [x] b"), true);
  });

  it("returns false when a task is open", () => {
    assert.strictEqual(allTodosDone("- [ ] a\n- [x] b"), false);
  });

  it("returns true for content with no checkboxes (vacuously true)", () => {
    assert.strictEqual(allTodosDone("no checkboxes here"), true);
  });

  it("returns true for empty string", () => {
    assert.strictEqual(allTodosDone(""), true);
  });
});
