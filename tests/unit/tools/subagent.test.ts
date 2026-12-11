import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ModeProfile } from "../../../src/core/config-types.js";
import type { Capabilities } from "../../../src/core/ports/index.js";
import type { ToolHost } from "../../../src/core/ports/tool-host.js";
import type {
  SubagentDriver,
  SubagentProgress,
  SubagentRequest,
  SubagentResult,
} from "../../../src/core/subagent/driver.js";
import {
  createRunRegistry,
  type RunRegistry,
} from "../../../src/core/subagent/registry.js";
import type { ToolCallContext } from "../../../src/core/unit.js";
import { unit } from "../../../src/tools/subagent.js";
import {
  _getBufferForTesting,
  _resetForTesting as _resetLoggerForTesting,
} from "../../../src/utils/logger.js";
import { composeForTest, facts } from "../../testkits/compose.js";
import { callFor } from "../../testkits/context-runtime.js";

let runs: RunRegistry = createRunRegistry();

beforeEach(() => {
  runs = createRunRegistry();
});

afterEach(() => {
  _resetLoggerForTesting();
});

function TOOL_CALL(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return callFor("sess-subagent", overrides);
}

const TOOL_HOST: ToolHost = {
  async notify(): Promise<void> {},
};

function fakeDriver(result: SubagentResult): {
  driver: SubagentDriver;
  calls: Array<{ request: SubagentRequest; signal: AbortSignal }>;
} {
  const calls: Array<{ request: SubagentRequest; signal: AbortSignal }> = [];
  const driver: SubagentDriver = {
    async run(request, ctx) {
      calls.push({ request, signal: ctx.signal });
      return result;
    },
  };
  return { driver, calls };
}

function makeDeps(
  overrides: Partial<Partial<Capabilities>> = {},
): Partial<Capabilities> {
  return {
    limits: {},
    contextConfig: {},
    runs,
    agentModes: { beaver: "subagent", dolphin: "primary" },
    subagentModels: { beaver: "Dummy/dummy-small" },
    directory: "/tmp/zoo",
    resolveCallerAgent: async () => "dolphin",
    toolHost: TOOL_HOST,
    ...overrides,
  };
}

const SELECTION_MODES = {
  dolphin: "primary",
  beaver: "subagent",
  lynx: "subagent",
} as const;

function tool(
  deps: Partial<Capabilities>,
  uses = facts({ agents: ["beaver"] }),
) {
  const contributions = unit.create(deps, uses);
  assert.equal(contributions.kind, "tool");
  assert.equal(contributions.tools.length, 1, "exactly one tool contributed");
  return contributions.tools[0];
}

const SUBAGENT_TOOL_PROFILE: ModeProfile = {
  name: "test",
  agents: [],
  skills: [],
  hooks: [],
  tools: ["subagent"],
  commands: [],
};

describe("subagent tool unit — fail-closed registration", () => {
  it("skips the unit and reports subagentDriver when no driver is in deps (OpenCode)", () => {
    const result = composeForTest(SUBAGENT_TOOL_PROFILE, [unit], makeDeps());
    assert.deepEqual(result.tools, {});
    assert.deepEqual(result.report.skipped, [
      { name: "subagent", missing: ["subagentDriver"] },
    ]);
  });

  it("refuses a configured subagent the composed profile does not select", async () => {
    const composed = composeForTest(
      { ...SUBAGENT_TOOL_PROFILE, agents: ["dolphin"] },
      [unit],
      makeDeps({
        subagentDriver: fakeDriver({ kind: "ok", text: "done" }).driver,
        agentModes: SELECTION_MODES,
        subagentModels: { lynx: "Dummy/dummy-small" },
      }),
    );
    const composedTool = composed.tools.subagent;
    assert.ok(composedTool, "the selected tool must be composed");

    const { text } = await composedTool.execute(
      { agent: "lynx", description: "扫描代码", prompt: "task" },
      TOOL_CALL(),
    );

    assert.ok(
      text.includes("未在当前 profile 的 agents 中启用"),
      `reason missing: ${text}`,
    );
  });
});

describe("subagent tool execute — argument validation", () => {
  it("rejects missing description and never runs the driver", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    await assert.rejects(
      async () =>
        t.execute({ agent: "beaver", prompt: "t" } as never, TOOL_CALL()),
      /description/,
    );
    assert.equal(calls.length, 0, "driver must not run for invalid args");
  });

  it("rejects an empty description and never runs the driver", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    await assert.rejects(
      async () =>
        t.execute(
          { agent: "beaver", description: "", prompt: "t" } as never,
          TOOL_CALL(),
        ),
      /description/,
    );
    assert.equal(calls.length, 0, "driver must not run for invalid args");
  });

  it("rejects missing prompt and never runs the driver", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    await assert.rejects(
      async () =>
        t.execute(
          { agent: "beaver", description: "实现任务" } as never,
          TOOL_CALL(),
        ),
      /prompt/,
    );
    assert.equal(calls.length, 0, "driver must not run for invalid args");
  });

  it("rejects an empty prompt and never runs the driver", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    await assert.rejects(
      async () =>
        t.execute(
          { agent: "beaver", description: "实现任务", prompt: "" } as never,
          TOOL_CALL(),
        ),
      /prompt/,
    );
    assert.equal(calls.length, 0, "driver must not run for invalid args");
  });

  it("rejects non-object arguments and never runs the driver", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    await assert.rejects(
      async () => t.execute(null as never, TOOL_CALL()),
      /参数格式错误/,
    );
    assert.equal(calls.length, 0, "driver must not run for invalid args");
  });
});

describe("subagent tool execute — successful delegation", () => {
  it("dolphin → beaver runs the driver and returns the subagent text", async () => {
    const { driver, calls } = fakeDriver({
      kind: "ok",
      text: "beaver finished the implementation",
    });

    const t = tool(makeDeps({ subagentDriver: driver }));

    const { text: result } = await t.execute(
      {
        agent: "beaver",
        description: "实现功能",
        prompt: "Implement the feature",
      },
      TOOL_CALL(),
    );

    assert.equal(result, "beaver finished the implementation");
    assert.equal(calls.length, 1, "driver must run exactly once");
    assert.deepEqual(calls[0].request, {
      agent: "beaver",
      prompt: "Implement the feature",
      parentSession: "sess-subagent",
      model: "Dummy/dummy-small",
    });
  });

  it("hands the driver no tool set: the target runtime decides its own face", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.deepEqual(Object.keys(calls[0].request).sort(), [
      "agent",
      "model",
      "parentSession",
      "prompt",
    ]);
  });

  it("runs under the call's cancellation signal", async () => {
    let release: (() => void) | undefined;
    let observedSignal: AbortSignal | undefined;
    const driver: SubagentDriver = {
      async run(_request, ctx) {
        observedSignal = ctx.signal;
        await new Promise<void>((resolve) => {
          release = () => {
            resolve();
          };
        });
        return { kind: "aborted", text: "" };
      },
    };

    const t = tool(makeDeps({ subagentDriver: driver }));
    const hostController = new AbortController();
    const runPromise = t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL({ signal: hostController.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    hostController.abort();
    release?.();
    await runPromise;

    assert.ok(observedSignal, "driver must observe a signal");
    assert.equal(observedSignal?.aborted, true);
  });

  it("uses the runtime.json configured model (the sole source in strict mode)", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        subagentModels: { beaver: "Dummy/dummy-large" },
      }),
    );
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(calls[0].request.model, "Dummy/dummy-large");
  });

  it('passes a concatenated "provider/model" value through to the request (registry-prefixed id)', async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        subagentModels: { beaver: "Dummy/dummy/prefixed-id" },
      }),
    );
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(calls[0].request.model, "Dummy/dummy/prefixed-id");
  });

  it("reports an actionable error when subagentModels has no entry for the target", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        subagentModels: { lynx: "Dummy/dummy-large" },
      }),
    );
    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(
      calls.length,
      0,
      "driver must not run when the target has no configured model",
    );
    assert.ok(result.includes("未配置"), `missing error text: ${result}`);
    assert.ok(
      result.includes("beaver"),
      `error must name the target: ${result}`,
    );
    assert.ok(
      result.includes("install.py"),
      `error must hint at re-running install.py: ${result}`,
    );
  });

  it("reports an actionable error when subagentModels is missing or invalid (empty map)", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({ subagentDriver: driver, subagentModels: undefined }),
    );
    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(
      calls.length,
      0,
      "driver must not run when subagentModels is unavailable",
    );
    assert.ok(result.includes("未配置"), `missing error text: ${result}`);
    assert.ok(
      result.includes("beaver"),
      `error must name the target: ${result}`,
    );
    assert.ok(
      result.includes("install.py"),
      `error must hint at re-running install.py: ${result}`,
    );
    assert.equal(
      result.includes("agents.json") || result.includes("~/.pi"),
      false,
      `error must remain host-agnostic: ${result}`,
    );
  });

  it("never inherits the parent model when subagentModels has no entry for the target", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        subagentModels: { lynx: "Dummy/dummy-large" },
      }),
    );
    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(
      calls.length,
      0,
      "driver must not run — a missing entry is an error, never an inheritance",
    );
    assert.ok(result.includes("未配置"), `missing error text: ${result}`);
  });
});

describe("subagent tool execute — target-role guard", () => {
  it('rejects a target declared mode = "primary" with a reason text and never runs the driver', async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        agentModes: { dolphin: "primary", beaver: "subagent", mola: "primary" },
      }),
    );

    const { text: result } = await t.execute(
      { agent: "mola", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(calls.length, 0, "driver must not run for a primary target");
    assert.ok(
      result.includes("不是可委派的子 agent"),
      `reason missing: ${result}`,
    );
    assert.ok(
      result.includes("mola"),
      `reason must name the target: ${result}`,
    );
  });

  it("rejects an unknown target name with a reason text and never runs the driver", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        agentModes: { dolphin: "primary", beaver: "subagent" },
      }),
    );

    const { text: result } = await t.execute(
      { agent: "nonexistent", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(calls.length, 0, "driver must not run for an unknown target");
    assert.ok(
      result.includes("不是可委派的子 agent"),
      `reason missing: ${result}`,
    );
    assert.ok(
      result.includes("nonexistent"),
      `reason must name the target: ${result}`,
    );
  });

  it("rejects every target when the modes map is absent (fail-closed)", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(makeDeps({ subagentDriver: driver, agentModes: undefined }));

    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(
      calls.length,
      0,
      "driver must not run when the modes map is missing",
    );
    assert.ok(
      result.includes("不是可委派的子 agent"),
      `reason missing: ${result}`,
    );
  });

  it("rejects a configured subagent the profile does not select", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        agentModes: SELECTION_MODES,
        subagentModels: { lynx: "Dummy/dummy-small" },
      }),
      facts({ agents: ["dolphin", "beaver"] }),
    );

    const { text: result } = await t.execute(
      { agent: "lynx", description: "扫描代码", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(
      calls.length,
      0,
      "driver must not run for a subagent the profile does not select",
    );
    assert.ok(
      result.includes("lynx"),
      `reason must name the target: ${result}`,
    );
    assert.ok(
      result.includes("未在当前 profile 的 agents 中启用"),
      `reason missing: ${result}`,
    );
  });

  it("runs a configured subagent the profile selects", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({ subagentDriver: driver, agentModes: SELECTION_MODES }),
      facts({ agents: ["dolphin", "beaver"] }),
    );

    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(calls.length, 1, "a selected subagent runs the driver");
    assert.equal(result, "done");
  });

  it("logs a target_role_blocked warn entry for a rejected target", async () => {
    const { driver } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        agentModes: { dolphin: "primary", beaver: "subagent", mola: "primary" },
      }),
    );

    await t.execute(
      { agent: "mola", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    const blocked = _getBufferForTesting().filter(
      (e) => e.event === "target_role_blocked",
    );
    assert.equal(blocked.length, 1, "one target_role_blocked entry expected");
    assert.equal(blocked[0].target, "mola");
    assert.equal(blocked[0].reason, "not-a-subagent");
    assert.equal(blocked[0].level, "warn");
  });
});

describe("subagent tool execute — unresolved caller", () => {
  it("fails closed with a text result when no caller identity resolves", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        resolveCallerAgent: async () => undefined,
      }),
    );

    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.equal(calls.length, 0, "driver must not run without a caller");
    assert.ok(result.length > 0, "must return an explanatory text");
  });

  it("resolves the caller from the session the tool context names", async () => {
    const { driver } = fakeDriver({ kind: "ok", text: "done" });
    const asked: string[] = [];

    const t = tool(
      makeDeps({
        subagentDriver: driver,
        resolveCallerAgent: async (sessionID) => {
          asked.push(sessionID);
          return "beaver";
        },
      }),
    );

    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "task" },
      TOOL_CALL(),
    );

    assert.deepEqual(asked, ["sess-subagent"]);
  });
});

describe("subagent tool execute — result mapping", () => {
  it("maps an ok result to the subagent text verbatim", async () => {
    const { driver } = fakeDriver({ kind: "ok", text: "result text" });
    const t = tool(makeDeps({ subagentDriver: driver }));
    assert.deepEqual(
      await t.execute(
        { agent: "beaver", description: "实现任务", prompt: "t" },
        TOOL_CALL(),
      ),
      { text: "result text" },
    );
  });

  it("maps an error result to the partial text plus a reason line", async () => {
    const { driver } = fakeDriver({
      kind: "error",
      text: "partial output",
      errorMessage: "session failed",
    });
    const t = tool(makeDeps({ subagentDriver: driver }));
    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL(),
    );

    assert.ok(
      result.includes("partial output"),
      `missing partial text: ${result}`,
    );
    assert.ok(
      result.includes("session failed"),
      `missing error message: ${result}`,
    );
  });

  it("maps an aborted result to the partial text plus a reason line", async () => {
    const { driver } = fakeDriver({ kind: "aborted", text: "partial output" });
    const t = tool(makeDeps({ subagentDriver: driver }));
    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL(),
    );

    assert.ok(
      result.includes("partial output"),
      `missing partial text: ${result}`,
    );
    assert.ok(result.includes("中止"), `missing abort reason: ${result}`);
  });
});

describe("subagent tool execute — progress to registry updates", () => {
  it("hands the run's fact log to the driver and patches progress from its report", async () => {
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        assert.ok(
          ctx.log,
          "the tool must hand the run's fact log to the driver",
        );
        ctx.log?.appendToolStart("bash", { command: "npm test" }, 1, "tc-1");
        ctx.log?.appendToolEnd(
          "bash",
          [{ type: "text", text: "1 passed" }],
          false,
          2,
          "tc-1",
        );
        ctx.log?.appendMessage(
          [{ type: "text", text: "all green" }],
          { input: 100, output: 50, totalTokens: 150 },
          3,
        );
        ctx.onProgress?.({
          currentTool: "bash",
          done: false,
          tokens: 150,
        });
        assert.equal(runs.get("call-log")?.tokens, 150);
        ctx.log?.appendMessage(
          [{ type: "text", text: "done" }],
          { totalTokens: 84 },
          4,
        );
        ctx.onProgress?.({ done: false, tokens: 234 });
        assert.equal(
          runs.get("call-log")?.log.size,
          4,
          "the live run's log must hold the appended facts",
        );
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-log" }),
    );

    const run = runs.get("call-log");
    assert.ok(run);
    assert.equal(
      run?.log.size,
      0,
      "the terminal run must not hold the driver's facts",
    );
    assert.equal(run?.tokens, 234);
    assert.equal(run?.currentTool, "bash");
  });

  it("takes the token total from the progress payload, not from the log", async () => {
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({ done: false, tokens: 4242 });
        assert.equal(runs.get("call-tokens")?.tokens, 4242);
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-tokens" }),
    );
    assert.equal(runs.get("call-tokens")?.tokens, 4242);
    assert.equal(runs.get("call-tokens")?.log.size, 0);
  });

  it("leaves the run's token total absent when no report carried usage", async () => {
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({ done: false });
        ctx.onProgress?.({ done: true });
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-notokens" }),
    );
    assert.equal(runs.get("call-notokens")?.tokens, undefined);
  });

  it("clears the run's currentTool when the driver reports no current tool", async () => {
    let toolAfterStart: string | null | undefined;
    let toolAfterUnrelated: string | null | undefined;
    let toolAfterClear: string | null | undefined;
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({ currentTool: "bash", done: false });
        toolAfterStart = runs.get("call-clear")?.currentTool;
        ctx.onProgress?.({ done: false });
        toolAfterUnrelated = runs.get("call-clear")?.currentTool;
        ctx.onProgress?.({ currentTool: null, done: false });
        toolAfterClear = runs.get("call-clear")?.currentTool;
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-clear" }),
    );
    assert.equal(toolAfterStart, "bash");
    assert.equal(toolAfterUnrelated, "bash");
    assert.equal(toolAfterClear, undefined);
    assert.equal(runs.get("call-clear")?.currentTool, undefined);
  });

  it("asks for a card repaint on every progress report", async () => {
    const snapshots: SubagentProgress[] = [
      { currentTool: "bash", done: false },
      { done: false, tokens: 150 },
      { done: true },
    ];
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        for (const snapshot of snapshots) ctx.onProgress?.(snapshot);
        return { kind: "ok", text: "done" };
      },
    };

    let repaints = 0;
    const t = tool(makeDeps({ subagentDriver: driver }));

    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({
        notifyChanged: () => {
          repaints += 1;
        },
      }),
    );

    assert.equal(result, "done");
    assert.equal(repaints, 3);
  });

  it("runs the driver without a live card (OpenCode path)", async () => {
    const { driver, calls } = fakeDriver({ kind: "ok", text: "done" });
    const t = tool(makeDeps({ subagentDriver: driver }));

    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL(),
    );

    assert.equal(result, "done");
    assert.equal(calls.length, 1, "driver must run without a live card");
  });
});

describe("subagent tool execute — run-registry writes", () => {
  it("writes start/update/finish keyed by the forwarded tool-call id", async () => {
    const snapshots: SubagentProgress[] = [
      { currentTool: "bash", done: false },
      { done: true, sessionPath: "/tmp/s.jsonl" },
    ];
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        for (const snapshot of snapshots) ctx.onProgress?.(snapshot);
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    const { text: result } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-42" }),
    );
    assert.equal(result, "done");

    const run = runs.get("call-42");
    assert.ok(run, "the run must be registered under the call id");
    assert.equal(run?.agent, "beaver");
    assert.equal(run?.parentSession, "sess-subagent");
    assert.equal(run?.label, "实现任务");
    assert.equal(run?.currentTool, "bash");
    assert.equal(run?.status, "done");
    assert.equal(run?.sessionPath, "/tmp/s.jsonl");
    assert.ok(run?.endedAt !== undefined, "endedAt must be set");
  });

  it("patches sessionPath on the running run before it finishes", async () => {
    let statusDuring: string | undefined;
    let sessionPathDuring: string | undefined;
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({
          currentTool: "bash",
          done: false,
          sessionPath: "/tmp/running-session.jsonl",
        });
        statusDuring = runs.get("call-running")?.status;
        sessionPathDuring = runs.get("call-running")?.sessionPath;
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-running" }),
    );
    assert.equal(
      statusDuring,
      "running",
      "the probe must observe the run while it is still running",
    );
    assert.equal(
      sessionPathDuring,
      "/tmp/running-session.jsonl",
      "the running run must already carry sessionPath for enter-inspect",
    );
  });

  it("maps error and aborted outcomes onto the terminal status", async () => {
    const okT = tool(
      makeDeps({
        subagentDriver: {
          async run() {
            return { kind: "error", text: "partial", errorMessage: "boom" };
          },
        },
      }),
    );
    await okT.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-e" }),
    );
    assert.equal(runs.get("call-e")?.status, "error");
    assert.equal(runs.get("call-e")?.error, "boom");

    const abortT = tool(
      makeDeps({
        subagentDriver: {
          async run() {
            return { kind: "aborted", text: "partial" };
          },
        },
      }),
    );
    await abortT.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-a" }),
    );
    assert.equal(runs.get("call-a")?.status, "aborted");
  });

  it("records the child session so nested runs associate through it", async () => {
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({
          childSession: "child-ses-1",
          done: false,
        });
        return { kind: "ok", text: "done" };
      },
    };
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-p" }),
    );
    assert.equal(runs.get("call-p")?.childSession, "child-ses-1");

    const nestedT = tool(
      makeDeps({
        subagentDriver: driver,
        agentModes: {
          beaver: "subagent",
          lynx: "subagent",
          dolphin: "primary",
        },
        subagentModels: {
          beaver: "Dummy/dummy-small",
          lynx: "Dummy/dummy-small",
        },
      }),
      facts({ agents: ["dolphin", "beaver", "lynx"] }),
    );
    await nestedT.execute(
      { agent: "lynx", description: "调研", prompt: "t" },
      TOOL_CALL({ sessionID: "child-ses-1", callID: "call-c" }),
    );
    assert.equal(runs.get("call-c")?.parentSession, "child-ses-1");
    assert.deepEqual(
      runs.topLevel("sess-subagent").map((r) => r.id),
      ["call-p"],
      "the nested run must not appear under the main session",
    );
  });

  it("assigns a unique ASCII synthetic run id per delegation when no call id is forwarded", async () => {
    const t = tool(
      makeDeps({
        subagentDriver: {
          async run() {
            return { kind: "ok", text: "done" };
          },
        },
      }),
    );
    await t.execute(
      { agent: "beaver", description: "任务一", prompt: "t" },
      TOOL_CALL(),
    );
    await t.execute(
      { agent: "beaver", description: "任务二", prompt: "t" },
      TOOL_CALL(),
    );
    const registered = runs.topLevel("sess-subagent");
    assert.equal(
      registered.length,
      2,
      "both synthetic runs must be registered",
    );
    assert.notEqual(
      registered[0]?.id,
      registered[1]?.id,
      "consecutive synthetic run ids must never collide",
    );
    for (const run of registered) {
      assert.ok(
        /^[ -~]+$/.test(run.id),
        `synthetic id must stay ASCII: ${run.id}`,
      );
      assert.ok(
        run.id.includes("beaver"),
        `id must carry the agent: ${run.id}`,
      );
    }
  });

  it("commits the final progress batch with the finish event", async () => {
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({ currentTool: "bash", done: false });
        ctx.onProgress?.({
          done: true,
          tokens: 4321,
          model: "dummy-large",
          childSession: "child-ses-9",
          sessionPath: "/tmp/child-ses-9.jsonl",
        });
        return { kind: "ok", text: "done" };
      },
    };
    const events: Array<{ runId: string; parentSession: string }> = [];
    const snapshots: Array<Record<string, unknown>> = [];
    const off = runs.subscribe((change) => {
      events.push(change);
      const run = runs.get(change.runId);
      snapshots.push({
        status: run?.status,
        tokens: run?.tokens,
        model: run?.model,
        childSession: run?.childSession,
        sessionPath: run?.sessionPath,
      });
    });
    const t = tool(makeDeps({ subagentDriver: driver }));
    await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-atomic" }),
    );
    off();

    assert.equal(
      events.length,
      3,
      "start + one ordinary progress update + one finish",
    );
    assert.deepEqual(events.at(-1), {
      runId: "call-atomic",
      parentSession: "sess-subagent",
    });
    for (const snapshot of snapshots.slice(0, -1)) {
      assert.equal(snapshot.tokens, undefined, "no pre-finish token event");
      assert.equal(snapshot.model, undefined, "no pre-finish model event");
      assert.equal(
        snapshot.sessionPath,
        undefined,
        "no pre-finish session-path event",
      );
    }
    assert.deepEqual(snapshots.at(-1), {
      status: "done",
      tokens: 4321,
      model: "dummy-large",
      childSession: "child-ses-9",
      sessionPath: "/tmp/child-ses-9.jsonl",
    });
  });
});

describe("subagent tool execute — run timeout", () => {
  it("aborts the run and reports the timeout text when the budget elapses", async () => {
    let observed: AbortSignal | undefined;
    const driver: SubagentDriver = {
      async run(_request, ctx): Promise<SubagentResult> {
        observed = ctx.signal;
        return new Promise<SubagentResult>((resolve) => {
          ctx.signal.addEventListener(
            "abort",
            () => resolve({ kind: "aborted", text: "partial output" }),
            { once: true },
          );
        });
      },
    };

    const t = tool(
      makeDeps({ subagentDriver: driver, subagentTimeoutSeconds: 0.02 }),
    );
    const { text } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-timeout" }),
    );

    assert.equal(observed?.aborted, true, "the budget must abort the run");
    assert.ok(text.includes("partial output"), `missing partial text: ${text}`);
    assert.ok(
      text.includes("子 agent 运行超时，未在限定时间内完成。"),
      `missing timeout reason: ${text}`,
    );
    assert.equal(runs.get("call-timeout")?.status, "error");
    assert.equal(
      runs.get("call-timeout")?.error,
      "子 agent 运行超时，未在限定时间内完成。",
    );
  });

  it("runs without a time limit when no timeout is configured", async () => {
    const driver: SubagentDriver = {
      async run(): Promise<SubagentResult> {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { kind: "ok", text: "done" };
      },
    };

    const t = tool(makeDeps({ subagentDriver: driver }));
    const { text } = await t.execute(
      { agent: "beaver", description: "实现任务", prompt: "t" },
      TOOL_CALL({ callID: "call-no-timeout" }),
    );

    assert.equal(text, "done");
    assert.equal(runs.get("call-no-timeout")?.status, "done");
  });
});
