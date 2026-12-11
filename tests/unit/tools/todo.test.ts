import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ModeProfile } from "../../../src/core/config-types.js";
import type { Capabilities } from "../../../src/core/ports/index.js";
import type { TodoSnapshot } from "../../../src/core/todo/serialize.js";
import { createTodoStore } from "../../../src/core/todo/store.js";
import type { TodoPhase } from "../../../src/core/todo/types.js";
import type {
  ToolCallContext,
  ToolContribution,
} from "../../../src/core/unit.js";
import { parseTodoArgs, unit as todoUnit } from "../../../src/tools/todo.js";
import { _resetForTesting } from "../../../src/utils/logger.js";
import { composeForTest, facts } from "../../testkits/compose.js";

const TEST_SESSION_ID = "sess-todo-tool";

const TODO_TOOL_PROFILE: ModeProfile = {
  name: "test",
  agents: [],
  skills: [],
  hooks: [],
  tools: ["todo"],
  commands: [],
};

const CALL: ToolCallContext = {
  sessionID: "sess-todo-tool",
  signal: new AbortController().signal,
};

let transcript: unknown[] = [];

let activeStore: ReturnType<typeof createTodoStore> | undefined;

afterEach(() => {
  _resetForTesting();
  transcript = [];
  activeStore = undefined;
});

function makeTool(): ToolContribution {
  const store = createTodoStore(async () => transcript);
  activeStore = store;
  const deps = {
    limits: {},
    contextConfig: {},
    client: {},
    directory: "",
    resolveAgent: () => undefined,
    todoStore: store,
  } as unknown as Partial<Capabilities>;
  const tools = todoUnit.create(deps, facts()).tools;
  assert.equal(tools.length, 1, "the wired unit contributes exactly one tool");
  return tools[0];
}

async function run(
  tool: ToolContribution,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await tool.execute(args, CALL);
  if (result.data !== undefined) transcript.unshift(result.data);
  return result.text;
}

async function state(): Promise<TodoPhase[]> {
  assert.ok(activeStore, "makeTool() must run before reading state");
  return activeStore.get(TEST_SESSION_ID);
}

function contents(phases: TodoPhase[]): string[] {
  return phases.flatMap((phase) => phase.tasks.map((task) => task.content));
}

function statusOf(phases: TodoPhase[], content: string): string | undefined {
  for (const phase of phases) {
    const task = phase.tasks.find((candidate) => candidate.content === content);
    if (task) return task.status;
  }
  return undefined;
}

function expectRejection(args: unknown, fragment: string, label: string): void {
  assert.throws(
    () => parseTodoArgs(args),
    (err: unknown) => {
      const text = String(err);
      assert.ok(
        text.includes("todo 工具参数格式错误"),
        `${label}: expected the Chinese guidance prefix, got ${text}`,
      );
      assert.ok(
        text.includes(fragment),
        `${label}: expected "${fragment}" in ${text}`,
      );
      assert.ok(
        text.includes("正确示例："),
        `${label}: every rejection must end with an example, got ${text}`,
      );
      assert.match(
        text,
        /正确示例：\{.*"op"/,
        `${label}: the example must be a whole call, got ${text}`,
      );
      return true;
    },
  );
}

describe("todo tool operations", () => {
  it("routes all nine ops through a scripted sequence", async () => {
    const tool = makeTool();

    const initText = await run(tool, {
      op: "init",
      list: [
        {
          phase: "Setup",
          tasks: ["Install dependencies", "Configure environment"],
        },
        { phase: "Ship", tasks: ["Write release notes"] },
      ],
    });
    assert.match(initText, /Install dependencies \[in_progress] \(Setup\)/);
    assert.match(initText, /Write release notes \[pending] \(Ship\)/);
    assert.deepEqual(contents(await state()), [
      "Install dependencies",
      "Configure environment",
      "Write release notes",
    ]);

    const startText = await run(tool, {
      op: "start",
      task: "Write release notes",
    });
    assert.match(startText, /Write release notes \[in_progress] \(Ship\)/);
    assert.match(startText, /Install dependencies \[pending] \(Setup\)/);

    const doneText = await run(tool, {
      op: "done",
      task: "Write release notes",
    });
    assert.match(doneText, /Overall: 1\/3 done/);
    assert.equal(statusOf(await state(), "Write release notes"), "completed");

    const appendText = await run(tool, {
      op: "append",
      phase: "Ship",
      tasks: ["Tag release"],
    });
    assert.match(appendText, /Tag release \[pending] \(Ship\)/);

    const blockText = await run(tool, {
      op: "block",
      task: "Tag release",
      reason: "waiting on user sign-off",
    });
    assert.match(blockText, /1 blocked/);
    assert.equal(statusOf(await state(), "Tag release"), "blocked");

    const unblockText = await run(tool, { op: "unblock", task: "Tag release" });
    assert.doesNotMatch(unblockText, /blocked/);
    assert.equal(statusOf(await state(), "Tag release"), "pending");

    const dropText = await run(tool, {
      op: "drop",
      task: "Configure environment",
    });
    assert.match(dropText, /Overall: 2\/4 done/);
    assert.equal(statusOf(await state(), "Configure environment"), "abandoned");

    const rmText = await run(tool, { op: "rm", task: "Configure environment" });
    assert.doesNotMatch(rmText, /Configure environment/);
    assert.deepEqual(contents(await state()), [
      "Install dependencies",
      "Write release notes",
      "Tag release",
    ]);

    const viewText = await run(tool, { op: "view" });
    assert.match(viewText, /Overall: 1\/3 done/);
    assert.match(viewText, /Install dependencies \[in_progress]/);
  });

  it("refuses a target-less done/drop/rm instead of hitting every task", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["One", "Two"] });
    for (const op of ["done", "drop", "rm"]) {
      await assert.rejects(
        () => tool.execute({ op }, CALL),
        op === "drop" ? /drop 缺少目标/ : /task 必须是字符串/,
      );
      assert.match(
        await run(tool, { op: "view" }),
        /One \[in_progress]/,
        `${op} without a task must leave the list intact`,
      );
    }
    await run(tool, { op: "rm", task: "One" });
    await run(tool, { op: "rm", task: "Two" });
    assert.equal(await run(tool, { op: "view" }), "Todo list is empty.");
  });

  it("drops a whole phase and auto-promotes outside it", async () => {
    const tool = makeTool();
    await run(tool, {
      op: "init",
      list: [
        { phase: "P1", tasks: ["a", "b"] },
        { phase: "P2", tasks: ["c"] },
      ],
    });
    const text = await run(tool, { op: "drop", phase: "P1" });
    const after = await state();
    assert.equal(statusOf(after, "a"), "abandoned");
    assert.equal(statusOf(after, "b"), "abandoned");
    assert.equal(statusOf(after, "c"), "in_progress");
    assert.match(text, /Overall: 2\/3 done, 1 open/);
  });

  it("echoes the empty-list variant for a read-only view", async () => {
    const tool = makeTool();
    assert.equal(await run(tool, { op: "view" }), "Todo list is empty.");
  });

  it("replaces the whole list on a repeated init", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Old task"] });
    const text = await run(tool, {
      op: "init",
      tasks: ["Fresh plan"],
      phase: "Redo",
    });
    assert.doesNotMatch(text, /Old task/);
    assert.match(text, /Fresh plan \[in_progress] \(Redo\)/);
  });
});

describe("todo tool argument validation", () => {
  it("rejects an unknown op, naming the vocabulary", () => {
    expectRejection(
      { op: "frobnicate", task: "a" },
      "op 必须是 init/start/done/drop/rm/block/unblock/append/view 之一",
      "unknown op",
    );
  });

  it("rejects non-object arguments", () => {
    expectRejection("init", "参数必须是扁平对象", "scalar args");
    expectRejection(null, "参数必须是扁平对象", "null args");
  });

  it("rejects a done whose task is missing, empty, or not a string", () => {
    expectRejection({ op: "done" }, "task 必须是字符串", "missing task");
    expectRejection(
      { op: "done", task: "   " },
      "不能是空字符串",
      "blank task",
    );
    expectRejection(
      { op: "done", task: 5 },
      "task 必须是字符串",
      "number task",
    );
  });

  it("rejects an init with neither list nor tasks", () => {
    expectRejection(
      { op: "init", phase: "P" },
      "init 缺少清单：需要 list",
      "init payload",
    );
  });

  it("rejects an init carrying both payloads", () => {
    expectRejection(
      { op: "init", list: [{ phase: "P", tasks: ["a"] }], tasks: ["b"] },
      "不能同时带 list 和 tasks",
      "init ambiguity",
    );
  });

  it("rejects an empty init list and a malformed list entry", () => {
    expectRejection(
      { op: "init", list: "oops" },
      "list 必须是数组",
      "list not an array",
    );
    expectRejection(
      { op: "init", list: [] },
      "list 不能是空数组",
      "empty list",
    );
    expectRejection(
      { op: "init", list: [{ phase: "P" }] },
      "tasks 必须是字符串数组",
      "list entry shape",
    );
    expectRejection(
      { op: "init", list: ["P"] },
      "list[1] 必须是",
      "list entry must be an object",
    );
  });

  it("names the offending item index inside a string array", () => {
    expectRejection(
      { op: "init", tasks: ["ok", 7] },
      "tasks[2] 必须是非空字符串",
      "item index",
    );
    expectRejection(
      { op: "append", phase: "P", tasks: [] },
      "tasks 不能是空数组",
      "empty tasks",
    );
  });

  it("rejects an unknown top-level field", () => {
    expectRejection(
      { op: "start", task: "a", id: 3 },
      '未知字段 "id"',
      "unknown field",
    );
  });

  it("rejects a legacy entries field as an unknown field", () => {
    expectRejection(
      { op: "done", entries: [{ task: "a" }] },
      '含未知字段 "entries"：done 只接受 task',
      "legacy envelope",
    );
  });

  it("rejects a batch-shaped tasks field on the single-target ops", () => {
    for (const op of ["done", "drop", "rm"]) {
      expectRejection(
        { op, tasks: ["a", "b"] },
        `含 ${op} 不接受的字段 "tasks"：${op} 只接受 task`,
        `${op} batch-shaped tasks field`,
      );
    }
  });

  it("refuses a stray items field as the unknown field it is", () => {
    expectRejection(
      { op: "init", items: ["a"] },
      '含未知字段 "items"：init 只接受 list/tasks/phase',
      "init unknown items",
    );
    expectRejection(
      { op: "done", task: "a", items: ["b"] },
      '含未知字段 "items"：done 只接受 task',
      "done unknown items",
    );
    expectRejection(
      { op: "init", todos: ["a"] },
      '含未知字段 "todos"',
      "never-existing field",
    );
  });

  it("rejects an init whose phased list also carries a top-level phase", () => {
    expectRejection(
      { op: "init", list: [{ phase: "P", tasks: ["a"] }], phase: "Q" },
      "init 带 list 时不能带 phase",
      "init list + phase",
    );
    expectRejection(
      { list: [{ phase: "P", tasks: ["a"] }], phase: "Q" },
      "init 带 list 时不能带 phase",
      "inferred init list + phase",
    );
  });

  it("rejects a block with no reason and one with no target", () => {
    expectRejection(
      { op: "block", task: "a" },
      "reason 必须是字符串",
      "block reason",
    );
    expectRejection(
      { op: "block", reason: "waiting" },
      "block 缺少目标",
      "block target",
    );
    expectRejection(
      { op: "block", task: "a", phase: "P", reason: "waiting" },
      "不能同时给 task 和 phase",
      "block ambiguity",
    );
  });

  it("rejects an unblock with no target", () => {
    expectRejection({ op: "unblock" }, "unblock 缺少目标", "unblock target");
  });

  it("rejects a drop with no target or with both task and phase", () => {
    expectRejection({ op: "drop" }, "drop 缺少目标", "drop target");
    expectRejection(
      { op: "drop", task: "a", phase: "P" },
      "drop 的目标不能同时给 task 和 phase",
      "drop ambiguity",
    );
  });

  it("rejects an append with no phase and one with no tasks", () => {
    expectRejection(
      { op: "append", tasks: ["a"] },
      "phase 必须是字符串",
      "append phase",
    );
    expectRejection(
      { op: "append", phase: "P" },
      "tasks 必须是字符串",
      "append tasks",
    );
  });

  it("rejects any payload on the read-only view op", () => {
    expectRejection(
      { op: "view", task: "a" },
      'view 不接受的字段 "task"',
      "view payload",
    );
    expectRejection(
      { op: "view", tasks: ["a"] },
      "view 是只读操作，不带任何字段",
      "view tasks",
    );
    assert.deepEqual(parseTodoArgs({ op: "view" }), [{ op: "view" }]);
  });
});

describe("todo tool op inference", () => {
  it("infers init from a list", () => {
    assert.deepEqual(
      parseTodoArgs({
        list: [{ phase: "P", tasks: ["a"] }],
      }),
      [{ op: "init", list: [{ phase: "P", tasks: ["a"] }] }],
    );
  });

  it("infers init from bare tasks and append from tasks + phase", () => {
    assert.deepEqual(parseTodoArgs({ tasks: ["a", "b"] }), [
      { op: "init", tasks: ["a", "b"] },
    ]);
    assert.deepEqual(parseTodoArgs({ tasks: ["a"], phase: "P" }), [
      { op: "append", phase: "P", tasks: ["a"] },
    ]);
  });

  it("refuses to guess when the shape is ambiguous", () => {
    expectRejection({ task: "a" }, "缺少 op", "task alone");
    expectRejection({ phase: "P" }, "缺少 op", "phase alone");
    expectRejection({}, "缺少 op", "empty args");
    expectRejection({ reason: "waiting" }, "缺少 op", "reason alone");
    expectRejection({ items: ["a"] }, "缺少 op", "unknown field alone");
  });

  it("never overrides an explicit op", () => {
    assert.deepEqual(parseTodoArgs({ op: "init", tasks: ["a"], phase: "P" }), [
      { op: "init", tasks: ["a"], phase: "P" },
    ]);
    assert.deepEqual(
      parseTodoArgs({ op: "append", phase: "P", tasks: ["a"] }),
      [{ op: "append", phase: "P", tasks: ["a"] }],
    );
  });
});

describe("todo tool per-op fields", () => {
  function expectFieldRejected(
    op: string,
    field: string,
    extra: Record<string, unknown> = {},
  ): void {
    expectRejection(
      { op, [field]: sampleValue(field), ...extra },
      `${op} 不接受的字段 "${field}"`,
      `${op}+${field}`,
    );
  }

  function sampleValue(field: string): unknown {
    switch (field) {
      case "list":
        return [{ phase: "P", tasks: ["a"] }];
      case "tasks":
        return ["a", "b"];
      case "phase":
        return "P";
      case "task":
        return "a";
      case "reason":
        return "waiting on user";
      default:
        return "x";
    }
  }

  it("rejects list/tasks/reason/phase on done and rm, ditto on drop", () => {
    for (const op of ["done", "rm"]) {
      for (const field of ["list", "tasks", "reason", "phase"]) {
        expectFieldRejected(op, field, { task: "a" });
      }
    }
    for (const field of ["list", "tasks", "reason"]) {
      expectFieldRejected("drop", field, { task: "a" });
    }
  });

  it("rejects list/tasks/reason on start", () => {
    for (const field of ["list", "tasks", "reason"]) {
      expectFieldRejected("start", field, { task: "a" });
    }
  });

  it("rejects list/tasks on block and unblock, reason on unblock", () => {
    for (const field of ["list", "tasks"]) {
      expectFieldRejected("block", field, { task: "a", reason: "waiting" });
      expectFieldRejected("unblock", field, { task: "a" });
    }
    expectFieldRejected("unblock", "reason", { task: "a" });
  });

  it("rejects task/reason on append and init, reason/list as needed", () => {
    for (const field of ["task", "reason"]) {
      expectFieldRejected("append", field, { phase: "P", tasks: ["a"] });
      expectFieldRejected("init", field, { tasks: ["a"] });
    }
    expectFieldRejected("init", "reason", {
      list: [{ phase: "P", tasks: ["a"] }],
    });
  });

  it("keeps every op's own accepted combination", () => {
    const accepted: unknown[] = [
      { op: "init", list: [{ phase: "P", tasks: ["a"] }] },
      { op: "init", tasks: ["a"] },
      { op: "init", tasks: ["a"], phase: "P" },
      { op: "start", task: "a" },
      { op: "done", task: "a" },
      { op: "drop", task: "a" },
      { op: "drop", phase: "P" },
      { op: "rm", task: "a" },
      { op: "block", task: "a", reason: "waiting" },
      { op: "block", phase: "P", reason: "waiting" },
      { op: "unblock", task: "a" },
      { op: "unblock", phase: "P" },
      { op: "append", phase: "P", tasks: ["a"] },
      { op: "view" },
    ];
    for (const args of accepted) {
      assert.doesNotThrow(() => parseTodoArgs(args), JSON.stringify(args));
    }
  });

  it("parses into a single-entry batch stamped with the op", () => {
    const entries = parseTodoArgs({ op: "done", task: "a" });
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], { op: "done", task: "a" });
    assert.deepEqual(parseTodoArgs({ op: "view" }), [{ op: "view" }]);
  });

  it("blocks the destructive no-target rm behind a stray batch field", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Alpha", "Beta"] });
    const before = await state();

    for (const [field, refusal] of [
      ["tasks", 'rm 不接受的字段 "tasks"'],
      ["items", '含未知字段 "items"：rm 只接受 task'],
    ] as const) {
      await assert.rejects(
        () => tool.execute({ op: "rm", [field]: ["Alpha", "Beta"] }, CALL),
        new RegExp(refusal),
      );
      assert.deepEqual(
        await state(),
        before,
        `a stray ${field} field must never reach the 'every task' default`,
      );
    }
    await run(tool, { op: "rm", task: "Alpha" });
    const text = await run(tool, { op: "rm", task: "Beta" });
    assert.equal(text, "Todo list cleared.");
  });
});

describe("todo tool atomicity", () => {
  it("leaves the stored state untouched when the core rejects the call", async () => {
    const tool = makeTool();
    await run(tool, {
      op: "init",
      tasks: ["Install dependencies", "Configure environment"],
    });
    const before = await state();

    const result = await tool.execute(
      { op: "done", task: "Never existed" },
      CALL,
    );

    assert.match(result.text, /^Errors: /);
    assert.match(result.text, /Never existed/);
    assert.deepEqual(
      await state(),
      before,
      "a refused call must leave the stored state untouched",
    );
    assert.equal(
      result.data,
      undefined,
      "a refused call must not return a snapshot",
    );
  });

  it("keeps a later duplicate-content append from half-applying", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Alpha", "Beta"] });
    const before = await state();

    const text = await run(tool, {
      op: "append",
      phase: "P",
      tasks: ["Alpha"],
    });
    assert.match(text, /^Errors: /);
    assert.match(text, /already exists/);
    assert.deepEqual(await state(), before);
  });

  it("reports the errors while echoing the untouched remaining items", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Alpha", "Beta"] });
    const text = await run(tool, { op: "done", task: "task-1" });
    assert.match(text, /Errors: .*task-1/);
    assert.match(text, /Alpha/);
    assert.match(text, /Beta/);
  });
});

describe("todo tool snapshot details", () => {
  it("writes a fresh { op, phases } snapshot after every successful mutating call", async () => {
    const tool = makeTool();
    const calls: Array<Record<string, unknown>> = [
      { op: "init", tasks: ["Install dependencies", "Run tests"] },
      { op: "start", task: "Run tests" },
      { op: "done", task: "Run tests" },
      { op: "block", task: "Install dependencies", reason: "registry offline" },
    ];

    for (const call of calls) {
      const { data } = await tool.execute(call, CALL);
      const details = data as TodoSnapshot;
      assert.equal(
        details.op,
        call.op,
        `snapshot op matches the call (${String(call.op)})`,
      );
      assert.ok(
        Array.isArray(details.phases),
        "snapshot carries a phases array",
      );
      assert.deepEqual(
        details.phases,
        await state(),
        "the snapshot equals the live state it was written from",
      );
    }
  });

  it("writes nothing for a read-only view", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Only task"] });
    const { data } = await tool.execute({ op: "view" }, CALL);
    assert.equal(data, undefined, "view records no state change");
  });

  it("restores the live state from the newest transcript snapshot", async () => {
    const first = makeTool();
    await run(first, { op: "init", tasks: ["A", "B"] });
    await run(first, { op: "done", task: "A" });
    await run(first, { op: "append", phase: "Todos", tasks: ["C"] });

    const second = makeTool();
    const text = await run(second, { op: "view" });
    assert.match(text, /Overall: 1\/3 done/);
    assert.match(text, /B/);
    assert.match(text, /C/);
    const phases = await state();
    assert.equal(statusOf(phases, "A"), "completed");
    assert.equal(statusOf(phases, "B"), "in_progress");
    assert.equal(
      transcript.length,
      3,
      "only mutating calls produced snapshots",
    );
  });
});

describe("todo tool concurrency", () => {
  function snapshotStatus(
    details: unknown,
    content: string,
  ): string | undefined {
    return statusOf((details as TodoSnapshot).phases, content);
  }

  it("loses no update when two mutations are dispatched together", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Alpha", "Beta"] });

    const [first, second] = await Promise.all([
      tool.execute({ op: "done", task: "Alpha" }, CALL),
      tool.execute({ op: "done", task: "Beta" }, CALL),
    ]);
    assert.match(first.text, /Overall: 1\/2 done/);
    assert.match(second.text, /Overall: 2\/2 done/);
    const final = await state();
    assert.equal(statusOf(final, "Alpha"), "completed");
    assert.equal(statusOf(final, "Beta"), "completed");

    const both = (details: unknown) =>
      snapshotStatus(details, "Alpha") === "completed" &&
      snapshotStatus(details, "Beta") === "completed";
    assert.notEqual(
      both(first.data),
      both(second.data),
      "the second call must observe the first call's write",
    );
  });

  it("applies every one of many concurrent mutating calls", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["T1", "T2", "T3", "T4"] });

    const calls = [
      { op: "done", task: "T1" },
      { op: "drop", task: "T2" },
      { op: "append", tasks: ["T5"], phase: "Todos" },
      { op: "rm", task: "T3" },
      { op: "block", task: "T4", reason: "waiting on the registry" },
    ];
    const texts = await Promise.all(
      calls.map((call) => tool.execute(call, CALL)),
    );

    const final = await state();
    const contents = final.flatMap((phase) =>
      phase.tasks.map((task) => task.content),
    );
    assert.equal(texts.length, calls.length, "every call produced a summary");
    assert.ok(contents.includes("T5"), "the appended task survived");
    assert.ok(!contents.includes("T3"), "the removed task stayed gone");
    assert.equal(statusOf(final, "T1"), "completed", "the completion survived");
    assert.equal(
      statusOf(final, "T2"),
      "abandoned",
      "the abandonment survived",
    );
    assert.equal(statusOf(final, "T4"), "blocked", "the block survived");
  });

  it("still reports a failed call to its own caller only", async () => {
    const tool = makeTool();
    await run(tool, { op: "init", tasks: ["Alpha"] });

    const outcomes = await Promise.allSettled([
      tool.execute({ op: "done", task: "Ghost" }, CALL),
      tool.execute({ op: "done", task: "Alpha" }, CALL),
    ]);

    assert.equal(outcomes[0].status, "fulfilled");
    assert.equal(outcomes[1].status, "fulfilled");
    assert.match(
      (outcomes[0] as PromiseFulfilledResult<{ text: string }>).value.text,
      /Ghost|错误|不存在/,
    );
    assert.equal(statusOf(await state(), "Alpha"), "completed");
  });

  it("never queues behind another session's store", async () => {
    const first = createTodoStore(async () => []);
    const second = createTodoStore(async () => []);
    const depsFor = (store: ReturnType<typeof createTodoStore>) =>
      ({
        limits: {},
        contextConfig: {},
        client: {},
        directory: "",
        resolveAgent: () => undefined,
        todoStore: store,
      }) as unknown as Partial<Capabilities>;
    const toolA = todoUnit.create(depsFor(first), facts()).tools[0];
    const toolB = todoUnit.create(depsFor(second), facts()).tools[0];

    await Promise.all([
      toolA.execute({ op: "init", tasks: ["A only"] }, CALL),
      toolB.execute({ op: "init", tasks: ["B only"] }, CALL),
    ]);

    assert.deepEqual(
      (await first.get(TEST_SESSION_ID)).flatMap((p) =>
        p.tasks.map((t) => t.content),
      ),
      ["A only"],
    );
    assert.deepEqual(
      (await second.get(TEST_SESSION_ID)).flatMap((p) =>
        p.tasks.map((t) => t.content),
      ),
      ["B only"],
    );
  });
});

describe("todo tool unit descriptor", () => {
  it("has the tool kind and the todo name", () => {
    assert.equal(todoUnit.name, "todo");
    assert.equal(todoUnit.kind, "tool");
  });

  it("skips the unit and reports todoStore when deps carry no todoStore", () => {
    const deps = {
      limits: {},
      contextConfig: {},
      client: {},
      directory: "",
      resolveAgent: () => undefined,
    } as unknown as Partial<Capabilities>;
    const result = composeForTest(TODO_TOOL_PROFILE, [todoUnit], deps);
    assert.deepEqual(result.tools, {});
    assert.deepEqual(result.report.skipped, [
      { name: "todo", missing: ["todoStore"] },
    ]);
  });

  it("reads and writes through the injected store, never a fresh one", async () => {
    const store = createTodoStore(async () => []);
    const deps = {
      limits: {},
      contextConfig: {},
      client: {},
      directory: "",
      resolveAgent: () => undefined,
      todoStore: store,
    } as unknown as Partial<Capabilities>;
    const tool = todoUnit.create(deps, facts()).tools[0];
    await tool.execute({ op: "init", tasks: ["Injected"] }, CALL);
    assert.equal(
      statusOf(await store.get(TEST_SESSION_ID), "Injected"),
      "in_progress",
    );
  });

  it("exposes a flat argument schema with every field optional", () => {
    const tool = makeTool();
    assert.deepEqual(tool.required, []);
    assert.deepEqual(Object.keys(tool.args ?? {}).sort(), [
      "list",
      "op",
      "phase",
      "reason",
      "task",
      "tasks",
    ]);
    assert.equal(tool.args?.items, undefined);
    assert.equal(tool.args?.entries, undefined);
  });

  it("carries the operation manual and one example per op in its description", () => {
    const tool = makeTool();
    for (const op of [
      "init",
      "start",
      "done",
      "drop",
      "rm",
      "block",
      "unblock",
      "append",
      "view",
    ]) {
      assert.ok(
        tool.description.includes(op),
        `description documents the ${op} operation`,
      );
      assert.ok(
        tool.description.includes(`"op":"${op}"`),
        `description shows a copy-ready ${op} call`,
      );
    }
    assert.doesNotMatch(tool.description, /entries/);
    assert.doesNotMatch(tool.description, /items/);
  });
});
