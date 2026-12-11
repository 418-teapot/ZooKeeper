import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Capabilities } from "../../../../src/core/ports/index.js";
import {
  TODO_DONE_NUDGE,
  TODO_PROGRESS_NUDGE,
  TODO_RESUME_NUDGE,
  VERIFY_REMINDER,
} from "../../../../src/core/prompts.js";
import type { TodoSource } from "../../../../src/core/todo/source.js";
import {
  nudgePostSubagent,
  unit,
} from "../../../../src/hooks/post-subagent-nudge/index.js";
import { facts } from "../../../testkits/compose.js";
import {
  type HostTodo,
  sourceOf,
  storeSource,
} from "../../../testkits/hooks.js";
import { cleanupPlanDir, writePlanFile } from "../../../testkits/plans.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const DONE_MARKER = "last task still in_progress";
const RESUME_MARKER = "TODO LIST DONE";
const VERIFY_MARKER = "子 agent 声称完成了工作";

function todo(content: string, status: string, id = "1"): HostTodo {
  return { content, status, priority: "high", id };
}

function failingSource(): TodoSource {
  return async () => {
    throw new Error("API failure");
  };
}

async function applyNudge(
  source: TodoSource | null,
  tool: string,
  sessionID: string,
  output?: string,
  planDir?: string,
): Promise<{ output?: string }> {
  const result: { output?: string } = { output };
  await nudgePostSubagent(source, { tool, sessionID }, result, planDir ?? "");
  return result;
}

describe("tool gate and output guards", () => {
  const nonSubagentTools = [
    "bash",
    "read",
    "write",
    "grep",
    "glob",
    "webfetch",
    "websearch",
    "lynx",
    "beaver",
    "spider",
  ];

  for (const tool of ["subagent", "Subagent", "SUBAGENT"]) {
    it(`triggers verify reminder for tool="${tool}"`, async () => {
      const source = sourceOf([todo("Active", "in_progress")]);
      const result = await applyNudge(source, tool, "s1", "Done");
      assert.ok(result.output?.startsWith("Done"));
      assert.ok(result.output?.includes(VERIFY_MARKER));
      assert.ok(result.output?.includes(VERIFY_REMINDER));
      assert.ok(result.output?.includes(DONE_MARKER));
    });
  }

  for (const tool of nonSubagentTools) {
    it(`skips non-subagent tool "${tool}"`, async () => {
      const source = sourceOf([todo("Task", "in_progress")]);
      const result = await applyNudge(source, tool, "s1", "output");
      assert.equal(result.output, "output");
    });
  }

  for (const [label, initial] of [
    ["absent", {} as { output?: string }],
    ["undefined", { output: undefined } as { output?: string }],
    ["null", { output: null as unknown as string }],
  ] as const) {
    it(`skips when output is ${label}`, async () => {
      const source = sourceOf([todo("Task", "in_progress")]);
      const result = { ...initial };
      await nudgePostSubagent(
        source,
        { tool: "subagent", sessionID: "s1", callID: "c1" },
        result,
        "",
      );
      assert.equal(result.output, initial.output);
    });
  }
});

describe("todo status matrix and consecutive calls", () => {
  const statusCases: ReadonlyArray<{
    label: string;
    source: TodoSource | null;
    expectedNudge: string | null;
  }> = [
    {
      label: "2 in_progress + 1 pending -> GENERAL",
      source: sourceOf([
        todo("Fix auth", "in_progress", "1"),
        todo("Add tests", "in_progress", "2"),
        todo("Refactor", "pending", "3"),
      ]),
      expectedNudge: TODO_PROGRESS_NUDGE,
    },
    {
      label: "0 in_progress + 2 pending -> GENERAL",
      source: sourceOf([todo("A", "pending", "1"), todo("B", "pending", "2")]),
      expectedNudge: TODO_PROGRESS_NUDGE,
    },
    {
      label: "1 in_progress + 0 pending -> FINAL_ACTIVE",
      source: sourceOf([
        todo("Last", "in_progress", "1"),
        todo("Done", "completed", "2"),
        todo("Cancelled", "cancelled", "3"),
      ]),
      expectedNudge: TODO_DONE_NUDGE,
    },
    {
      label: "all completed/cancelled -> RESUME",
      source: sourceOf([
        todo("A", "completed", "1"),
        todo("B", "cancelled", "2"),
      ]),
      expectedNudge: TODO_RESUME_NUDGE,
    },
    {
      label: "empty list -> VERIFY only",
      source: sourceOf([]),
      expectedNudge: null,
    },
    {
      label: "null source -> VERIFY only",
      source: null,
      expectedNudge: null,
    },
    {
      label: "rejecting source -> VERIFY only",
      source: failingSource(),
      expectedNudge: null,
    },
  ];

  for (const { label, source, expectedNudge } of statusCases) {
    it(label, async () => {
      const res = await applyNudge(source, "subagent", "s1", "Done");
      assert.ok(res.output?.includes(VERIFY_MARKER));
      for (const nudge of [
        TODO_PROGRESS_NUDGE,
        TODO_DONE_NUDGE,
        TODO_RESUME_NUDGE,
      ]) {
        assert.equal(
          res.output?.includes(nudge) ?? false,
          nudge === expectedNudge,
        );
      }
    });
  }

  it("consecutive calls reflect updated todo state statelessly", async () => {
    const first = await applyNudge(
      sourceOf([todo("T1", "in_progress", "1"), todo("T2", "pending", "2")]),
      "subagent",
      "s1",
      "First",
    );
    const second = await applyNudge(
      sourceOf([todo("T1", "completed", "1")]),
      "subagent",
      "s1",
      "Second",
    );
    assert.ok(first.output?.includes(TODO_PROGRESS_NUDGE));
    assert.ok(second.output?.includes(TODO_RESUME_NUDGE));
  });

  it("exports non-empty nudge constants", () => {
    assert.ok(TODO_PROGRESS_NUDGE.startsWith("<internal-reminder>"));
    assert.ok(TODO_DONE_NUDGE.includes(DONE_MARKER));
    assert.ok(TODO_RESUME_NUDGE.includes(RESUME_MARKER));
  });
});

describe("planDir and unit.create(deps) wiring", () => {
  it("appends plan nudge alongside verify even when todoSource is null", async () => {
    const baseDir = makeTmpDir("zoo-post-nudge-test");
    try {
      const noPlan = await applyNudge(
        null,
        "subagent",
        "s-plan",
        "Done",
        baseDir,
      );
      assert.ok(noPlan.output?.includes(VERIFY_MARKER));
      assert.equal(noPlan.output?.includes("PLAN PROGRESS"), false);

      writePlanFile(
        baseDir,
        "my-plan.md",
        { status: "executing", slug: "my-plan" },
        "- [ ] Write tests\n",
      );
      const withPlan = await applyNudge(
        null,
        "subagent",
        "s-plan",
        "Done",
        baseDir,
      );
      assert.ok(withPlan.output?.includes(VERIFY_MARKER));
      assert.ok(withPlan.output?.includes("PLAN PROGRESS"));
    } finally {
      cleanupPlanDir(baseDir);
    }
  });

  const hostTodos: HostTodo[] = [
    todo("Wire source", "pending", "1"),
    todo("Land it", "pending", "2"),
  ];

  for (const [label, todoSource, expectTodo] of [
    [
      "pi storeSource",
      storeSource([
        {
          name: "Implement",
          tasks: [
            { content: "Wire", status: "in_progress" },
            { content: "Test", status: "pending" },
          ],
        },
      ]),
      true,
    ],
    ["opencode client source", sourceOf(hostTodos), true],
    ["missing source", undefined, false],
  ] as const) {
    it(`unit.create wires ${label}`, async () => {
      const composed = unit.create(
        {
          directory: "",
          ...(todoSource ? { todoSource } : {}),
        } as Partial<Capabilities>,
        facts(),
      );
      const handler = composed.afterExec.find(
        (h) => h.name === "nudgePostSubagent",
      );
      assert.ok(handler);
      const output: { output?: string } = { output: "Task completed" };
      await handler.handle(
        { tool: "subagent", sessionID: "s1", callID: "c1" },
        output,
      );
      assert.ok(output.output?.includes(VERIFY_MARKER));
      assert.equal(
        output.output?.includes(TODO_PROGRESS_NUDGE) ?? false,
        expectTodo,
      );
    });
  }
});
