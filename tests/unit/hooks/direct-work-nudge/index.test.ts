import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Capabilities } from "../../../../src/core/ports/index.js";
import type { TodoSource } from "../../../../src/core/todo/source.js";
import type { TodoPhase } from "../../../../src/core/todo/types.js";
import {
  DIRECT_WORK_NUDGE,
  nudgeDirectWork,
  nudgeDirectWorkForAgent,
  SEARCH_DELEGATE_NUDGE,
  unit,
} from "../../../../src/hooks/direct-work-nudge/index.js";
import { facts } from "../../../testkits/compose.js";
import {
  type HostTodo,
  sourceOf,
  storeSource,
} from "../../../testkits/hooks.js";
import { cleanupPlanDir, writePlanFile } from "../../../testkits/plans.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const TODO_MARKER = "TODO UPDATE REQUIRED";
const EDIT_MARKER = "你刚刚直接修改了文件";
const SEARCH_MARKER = "你刚刚搜索了代码库";

const ACTIVE_PHASES: TodoPhase[] = [
  {
    name: "Implement",
    tasks: [
      { content: "Wire source", status: "in_progress" },
      { content: "Update tests", status: "pending" },
    ],
  },
];

const ACTIVE_HOST_TODOS: HostTodo[] = [
  { content: "Wire source", status: "in_progress", priority: "high", id: "t1" },
  { content: "Update tests", status: "pending", priority: "high", id: "t2" },
];

async function applyReminder(
  tool: string,
  text: string,
  options?: Parameters<typeof nudgeDirectWork>[2],
): Promise<{ output?: string }> {
  const result: { output?: string } = { output: text };
  await nudgeDirectWork(
    { tool, sessionID: "s1", callID: "c1" },
    result,
    options,
  );
  return result;
}

describe("tool and case matrix", () => {
  const toolCases: ReadonlyArray<{
    tool: string;
    expected: "edit" | "search" | "none";
  }> = [
    { tool: "edit", expected: "edit" },
    { tool: "write", expected: "edit" },
    { tool: "EDIT", expected: "edit" },
    { tool: "Write", expected: "edit" },
    { tool: "EdIt", expected: "edit" },
    { tool: "grep", expected: "search" },
    { tool: "glob", expected: "search" },
    { tool: "GREP", expected: "search" },
    { tool: "Glob", expected: "search" },
    { tool: "bash", expected: "none" },
    { tool: "read", expected: "none" },
    { tool: "task", expected: "none" },
    { tool: "skill", expected: "none" },
    { tool: "webfetch", expected: "none" },
    { tool: "websearch", expected: "none" },
  ];

  for (const { tool, expected } of toolCases) {
    it(`tool="${tool}" -> ${expected}`, async () => {
      const res = await applyReminder(tool, "original output");
      if (expected === "edit") {
        assert.ok(res.output?.includes(EDIT_MARKER));
        assert.ok(res.output?.includes(DIRECT_WORK_NUDGE));
      } else if (expected === "search") {
        assert.ok(res.output?.includes(SEARCH_MARKER));
        assert.ok(res.output?.includes(SEARCH_DELEGATE_NUDGE));
      } else {
        assert.equal(res.output, "original output");
      }
    });
  }

  for (const [label, initial] of [
    ["absent", {} as { output?: string }],
    ["undefined", { output: undefined } as { output?: string }],
    ["null", { output: null as unknown as string }],
  ] as const) {
    it(`skips when output is ${label}`, async () => {
      const obj = { ...initial };
      await nudgeDirectWork({ tool: "edit", sessionID: "s1" }, obj);
      assert.equal(obj.output, initial.output);
    });
  }

  it("appends statelessly on consecutive calls", async () => {
    const obj: { output?: string } = { output: "original" };
    await nudgeDirectWork({ tool: "edit", sessionID: "s1" }, obj);
    await nudgeDirectWork({ tool: "edit", sessionID: "s1" }, obj);
    assert.equal((obj.output as string).split(EDIT_MARKER).length - 1, 2);
  });
});

describe("nudgeDirectWorkForAgent role gating", () => {
  const gateCases: ReadonlyArray<{
    label: string;
    tool: string;
    agent?: string;
    orchestrator?: string;
    expected: "edit" | "search" | "none";
  }> = [
    {
      label: "orchestrator edit",
      tool: "edit",
      agent: "dolphin",
      orchestrator: "dolphin",
      expected: "edit",
    },
    {
      label: "orchestrator grep",
      tool: "grep",
      agent: "dolphin",
      orchestrator: "dolphin",
      expected: "search",
    },
    {
      label: "custom orchestrator",
      tool: "edit",
      agent: "planner",
      orchestrator: "planner",
      expected: "edit",
    },
    {
      label: "subagent beaver edit",
      tool: "edit",
      agent: "beaver",
      orchestrator: "dolphin",
      expected: "none",
    },
    {
      label: "subagent lynx grep",
      tool: "grep",
      agent: "lynx",
      orchestrator: "dolphin",
      expected: "none",
    },
    {
      label: "unknown agent",
      tool: "edit",
      agent: undefined,
      orchestrator: "dolphin",
      expected: "none",
    },
    {
      label: "missing orchestrator (fail-closed)",
      tool: "edit",
      agent: "dolphin",
      orchestrator: undefined,
      expected: "none",
    },
    {
      label: "mismatched orchestrator",
      tool: "edit",
      agent: "dolphin",
      orchestrator: "planner",
      expected: "none",
    },
  ];

  for (const { label, tool, agent, orchestrator, expected } of gateCases) {
    it(`${label} -> ${expected}`, async () => {
      const output: { output?: string } = { output: "raw" };
      await nudgeDirectWorkForAgent(
        { tool, sessionID: "s1", callID: "c1" },
        output,
        { agent, orchestrator },
      );
      if (expected === "edit") {
        assert.ok(output.output?.includes(EDIT_MARKER));
      } else if (expected === "search") {
        assert.ok(output.output?.includes(SEARCH_MARKER));
      } else {
        assert.equal(output.output, "raw");
      }
    });
  }
});

describe("planDir, todoSource, and prompt constants", () => {
  it("nudge constants are wrapped in <internal-reminder> with key clauses", () => {
    assert.ok(DIRECT_WORK_NUDGE.startsWith("<internal-reminder>\n"));
    assert.ok(DIRECT_WORK_NUDGE.endsWith("\n</internal-reminder>"));
    assert.ok(DIRECT_WORK_NUDGE.includes("范围明确、局部且可验证"));
    assert.ok(SEARCH_DELEGATE_NUDGE.startsWith("<internal-reminder>\n"));
    assert.ok(SEARCH_DELEGATE_NUDGE.endsWith("\n</internal-reminder>"));
    assert.ok(SEARCH_DELEGATE_NUDGE.includes("不要因为执行过搜索就自动委派"));
  });

  it("includes plan nudge on edit (via wrapper) and excludes it on grep", async () => {
    const baseDir = makeTmpDir("zoo-direct-nudge-test");
    try {
      writePlanFile(
        baseDir,
        "my-plan.md",
        { status: "executing", slug: "my-plan" },
        "- [ ] Write tests\n- [x] Implement feature\n",
      );
      const editOut: { output?: string } = { output: "edited" };
      await nudgeDirectWorkForAgent(
        { tool: "edit", sessionID: "s-plan" },
        editOut,
        {
          agent: "dolphin",
          orchestrator: "dolphin",
          planDir: baseDir,
        },
      );
      assert.ok(editOut.output?.includes(EDIT_MARKER));
      assert.ok(editOut.output?.includes("PLAN PROGRESS"));

      const grepOut: { output?: string } = { output: "searched" };
      await nudgeDirectWork({ tool: "grep", sessionID: "s-plan" }, grepOut, {
        planDir: baseDir,
      });
      assert.ok(grepOut.output?.includes(SEARCH_MARKER));
      assert.equal(grepOut.output?.includes("PLAN PROGRESS"), false);
    } finally {
      cleanupPlanDir(baseDir);
    }
  });

  const failingSource: TodoSource = async () => {
    throw new Error("API failure");
  };

  for (const [label, tool, todoSource, expectTodo] of [
    ["active source", "edit", storeSource(ACTIVE_PHASES), true],
    ["client-backed source", "edit", sourceOf(ACTIVE_HOST_TODOS), true],
    ["null source", "edit", null, false],
    ["empty source", "edit", async () => [], false],
    ["failing source", "edit", failingSource, false],
    ["search tool ignores source", "grep", storeSource(ACTIVE_PHASES), false],
  ] as const) {
    it(`todoSource (${label}) -> todo=${expectTodo}`, async () => {
      const res = await applyReminder(tool, "out", { todoSource });
      assert.equal(res.output?.includes(TODO_MARKER) ?? false, expectTodo);
    });
  }
});

describe("unit.create wiring", () => {
  it("declares orchestrator in uses and routes deps through resolveAgent/todoSource", async () => {
    assert.deepEqual(unit.uses, ["orchestrator"]);

    const cases: ReadonlyArray<{
      label: string;
      deps: Partial<Capabilities>;
      orchestrator: string | undefined;
      expectEdit: boolean;
      expectTodo: boolean;
    }> = [
      {
        label: "pi storeSource + orchestrator",
        deps: {
          directory: "",
          todoSource: storeSource(ACTIVE_PHASES),
          resolveAgent: () => "dolphin",
        },
        orchestrator: "dolphin",
        expectEdit: true,
        expectTodo: true,
      },
      {
        label: "opencode client source + orchestrator",
        deps: {
          directory: "",
          todoSource: sourceOf(ACTIVE_HOST_TODOS),
          resolveAgent: () => "dolphin",
        },
        orchestrator: "dolphin",
        expectEdit: true,
        expectTodo: true,
      },
      {
        label: "missing todoSource still fires edit nudge",
        deps: { directory: "", resolveAgent: () => "dolphin" },
        orchestrator: "dolphin",
        expectEdit: true,
        expectTodo: false,
      },
      {
        label: "subagent session skipped",
        deps: {
          directory: "",
          todoSource: storeSource(ACTIVE_PHASES),
          resolveAgent: () => "beaver",
        },
        orchestrator: "dolphin",
        expectEdit: false,
        expectTodo: false,
      },
      {
        label: "no orchestrator selected skipped",
        deps: { directory: "", resolveAgent: () => "dolphin" },
        orchestrator: undefined,
        expectEdit: false,
        expectTodo: false,
      },
    ];

    for (const row of cases) {
      const composed = unit.create(
        row.deps,
        facts({ orchestrator: row.orchestrator }),
      );
      assert.equal(composed.afterExec.length, 1);
      const output: { output?: string } = { output: "edited" };
      await composed.afterExec[0].handle(
        { tool: "edit", sessionID: "s1", callID: "c1" },
        output,
      );
      assert.equal(
        output.output?.includes(EDIT_MARKER) ?? false,
        row.expectEdit,
        row.label,
      );
      assert.equal(
        output.output?.includes(TODO_MARKER) ?? false,
        row.expectTodo,
        row.label,
      );
    }
  });
});
