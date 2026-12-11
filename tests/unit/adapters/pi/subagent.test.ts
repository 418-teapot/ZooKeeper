import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createPiSubagentDriver,
  filterExtensionEntry,
  type PiAgentSession,
  type PiCreateSessionOptions,
  type PiModelRuntimeLike,
  type PiResolvedModel,
  type PiResourceLoaderOptions,
  type PiSessionEvent,
  type PiSessionManager,
  type PiSettingsManagerLike,
  type PiSettingsSnapshot,
  type PiSubagentDriverOptions,
  withoutExtensionEntry,
} from "../../../../src/adapters/pi/subagent.js";
import type { CleanupReport } from "../../../../src/core/lifecycle/index.js";
import type {
  SkillPermissionMap,
  SkillPermissionRule,
} from "../../../../src/core/permissions/skill-permissions.js";
import type {
  SubagentProgress,
  SubagentResult,
} from "../../../../src/core/subagent/driver.js";
import type {
  LogEvent,
  MessagePart,
  RunFact,
  RunLog,
} from "../../../../src/core/subagent/run-log.js";
import { createRunLog } from "../../../../src/core/subagent/run-log.js";
import { deriveCounters } from "../../../../src/core/subagent/view.js";
import {
  _getBufferForTesting,
  _resetForTesting as _resetLoggerForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetLoggerForTesting();
});

function rawMessage(overrides: {
  role: string;
  text?: string;
  stopReason?: string;
  errorMessage?: string;
  isError?: boolean;
}): unknown {
  return {
    role: overrides.role,
    content: [{ type: "text", text: overrides.text ?? "" }],
    stopReason: overrides.stopReason,
    errorMessage: overrides.errorMessage,
    isError: overrides.isError,
  };
}

function mockSession(): {
  session: PiAgentSession;
  aborts: number;
  prompts: string[];
  disposed: number;
  setPromptBehavior: (behavior: {
    kind: "resolves" | "hang" | "throw";
    message?: string;
    emitOnPrompt?: PiSessionEvent[];
    echoPrompt?: boolean;
  }) => void;
} {
  let listener: ((event: PiSessionEvent) => void) | undefined;
  let aborts = 0;
  const prompts: string[] = [];
  let disposed = 0;
  let promptBehavior: {
    kind: "resolves" | "hang" | "throw";
    message?: string;
    emitOnPrompt?: PiSessionEvent[];
    echoPrompt?: boolean;
  } = { kind: "resolves" };
  let releaseHang: (() => void) | undefined;

  const emit = (events: PiSessionEvent[] | undefined): void => {
    if (!events) return;
    for (const event of events) listener?.(event);
  };

  const session: PiAgentSession = {
    subscribe(l) {
      listener = l;
      return () => {
        listener = undefined;
      };
    },
    async prompt(text) {
      prompts.push(text);
      if (promptBehavior.kind === "throw") {
        throw new Error(promptBehavior.message ?? "prompt threw");
      }
      if (promptBehavior.echoPrompt !== false) {
        emit([
          {
            type: "message_end",
            message: { role: "user", content: [{ type: "text", text }] },
          },
        ]);
      }
      if (promptBehavior.kind === "hang") {
        await new Promise<void>((resolve) => {
          releaseHang = resolve;
        });
        emit(promptBehavior.emitOnPrompt);
        return;
      }
      emit(promptBehavior.emitOnPrompt);
    },
    abort() {
      aborts += 1;
      releaseHang?.();
    },
    dispose() {
      disposed += 1;
    },
  };

  return {
    session,
    get aborts() {
      return aborts;
    },
    get prompts() {
      return prompts;
    },
    get disposed() {
      return disposed;
    },
    setPromptBehavior(b) {
      promptBehavior = b;
    },
  };
}

function fakeSettingsManager(snapshots: {
  merged: PiSettingsSnapshot;
  global: PiSettingsSnapshot;
  project: PiSettingsSnapshot;
}): PiSettingsManagerLike {
  return {
    getSettings: () => snapshots.merged,
    getGlobalSettings: () => snapshots.global,
    getProjectSettings: () => snapshots.project,
    reload: async () => {},
  };
}

function mockSessionManager(id = "child-session"): PiSessionManager {
  return { getSessionId: () => id };
}

function okEvents(text = "ok"): PiSessionEvent[] {
  return [
    {
      type: "message_end",
      message: rawMessage({ role: "assistant", text, stopReason: "stop" }),
    },
    { type: "agent_end" },
  ];
}

function harness(options: { parentSession?: string; model?: string } = {}) {
  const s = mockSession();
  const factoryCalls: Array<PiCreateSessionOptions> = [];
  const managerCalls: Array<{ cwd: string; parent: string | undefined }> = [];

  const driver = createPiSubagentDriver({
    createSession: async (opts) => {
      factoryCalls.push(opts);
      return { session: s.session };
    },
    createSessionManager: async (cwd, parent) => {
      managerCalls.push({ cwd, parent });
      return mockSessionManager();
    },
    resolveModel: async (model) => {
      const modelRuntime: PiModelRuntimeLike = {
        getModel(provider, id) {
          return provider === "p" && id === "m" ? { provider, id } : undefined;
        },
      };
      if (model === "p/m") {
        const resolved: PiResolvedModel = {
          model: { provider: "p", id: "m" },
          modelRuntime,
        };
        return resolved;
      }
      return undefined;
    },
  });
  return { driver, s, factoryCalls, managerCalls };
}

describe("pi subagent driver — factory wiring", () => {
  it("does not forward the request's tool set to the session factory", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    const result = await h.driver.run(
      {
        agent: "beaver",
        prompt: "do it",
        model: "p/m",
      },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "ok");
    assert.equal(h.factoryCalls.length, 1);
    assert.equal((h.factoryCalls[0] as { tools?: unknown }).tools, undefined);
  });

  it("creates the session manager with cwd and the parent-session pointer", async () => {
    const h = harness({ parentSession: "parent-1" });
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await h.driver.run(
      {
        agent: "beaver",
        prompt: "do it",
        model: "p/m",
        parentSession: "parent-1",
      },
      { signal: new AbortController().signal },
    );
    assert.equal(h.managerCalls.length, 1);
    assert.equal(h.managerCalls[0].cwd, process.cwd());
    assert.equal(h.managerCalls[0].parent, "parent-1");
  });

  it("passes the resolved model and runtime when the request carries one", async () => {
    const h = harness({ model: "p/m" });
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.deepEqual(h.factoryCalls[0].model, { provider: "p", id: "m" });
    assert.equal(typeof h.factoryCalls[0].modelRuntime?.getModel, "function");
  });

  it("splits a registry-prefixed concatenated model on the first slash", async () => {
    const s = mockSession();
    const factoryCalls: Array<PiCreateSessionOptions> = [];
    const driver = createPiSubagentDriver({
      createSession: async (opts) => {
        factoryCalls.push(opts);
        return { session: s.session };
      },
      createSessionManager: async () => mockSessionManager(),
      resolveModel: async (model) => {
        const slash = model.indexOf("/");
        const provider = model.slice(0, slash);
        const id = model.slice(slash + 1);
        const modelRuntime: PiModelRuntimeLike = {
          getModel(prov, modelId) {
            return prov === provider && modelId === id
              ? { provider: prov, id: modelId }
              : undefined;
          },
        };
        return model === "Dummy/dummy/prefixed-id"
          ? { model: { provider, id }, modelRuntime }
          : undefined;
      },
    });
    s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await driver.run(
      {
        agent: "beaver",
        prompt: "t",
        model: "Dummy/dummy/prefixed-id",
      },
      { signal: new AbortController().signal },
    );
    assert.equal(factoryCalls.length, 1);
    assert.deepEqual(factoryCalls[0].model, {
      provider: "Dummy",
      id: "dummy/prefixed-id",
    });
  });

  it("fails the run when the request model cannot be resolved (strict)", async () => {
    const h = harness({ model: "Dummy/dummy-small" });
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    const result = await h.driver.run(
      {
        agent: "beaver",
        prompt: "t",
        model: "Dummy/dummy-small",
      },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "error");
    if (result.kind === "error") {
      assert.ok(
        result.errorMessage.includes("Dummy/dummy-small"),
        `error must name the configured model: ${result.errorMessage}`,
      );
      assert.ok(
        result.errorMessage.includes("解析失败"),
        `error must explain the resolution failure: ${result.errorMessage}`,
      );
    }
    assert.equal(
      h.factoryCalls.length,
      0,
      "no session factory call expected after a failed resolution",
    );
  });
});

describe("pi subagent driver — prompt and outcome classification", () => {
  it("calls prompt with the request prompt", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await h.driver.run(
      { agent: "beaver", prompt: "the task", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(h.s.prompts.length, 1);
    assert.equal(h.s.prompts[0], "the task");
  });

  it("classifies a normal stop as ok with the reduced assistant text", async () => {
    const h = harness();
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: okEvents("the answer"),
    });
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.deepEqual(result, { kind: "ok", text: "the answer" });
  });

  it("classifies an aborted stop reason as aborted", async () => {
    const h = harness();
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: [
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "partial",
            stopReason: "aborted",
          }),
        },
      ],
    });
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.deepEqual(result, { kind: "aborted", text: "partial" });
  });

  it("classifies an error stop reason as error with prior partial text", async () => {
    const h = harness();
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: [
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "partial",
            stopReason: "toolUse",
          }),
        },
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "",
            stopReason: "error",
            errorMessage: "boom",
          }),
        },
      ],
    });
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "error");
    if (result.kind === "error") {
      assert.equal(result.text, "partial");
      assert.equal(result.errorMessage, "subagent stopped with error");
    }
  });
});

describe("pi subagent driver — abort wiring", () => {
  it("parent abort triggers session.abort() and yields an aborted result", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "hang", emitOnPrompt: [] });
    const controller = new AbortController();
    const runPromise = h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const result: SubagentResult = await runPromise;

    assert.equal(h.s.aborts, 1, "session.abort must be called once");
    assert.equal(result.kind, "aborted");
  });

  it("a pre-aborted signal skips the prompt and returns aborted", async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: controller.signal },
    );
    assert.equal(h.s.prompts.length, 0, "prompt must be skipped");
    assert.equal(result.kind, "aborted");
  });

  it("removes the abort listener after the run completes", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    const controller = new AbortController();
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: controller.signal },
    );
    controller.abort();
    assert.equal(h.s.aborts, 0);
  });
});

describe("pi subagent driver — dispose in finally", () => {
  it("disposes the session after an ok run", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(h.s.disposed, 1);
  });

  it("disposes the session after an aborted run", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "hang", emitOnPrompt: [] });
    const controller = new AbortController();
    const runPromise = h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await runPromise;
    assert.equal(h.s.disposed, 1);
  });

  it("disposes the session after an SDK throw", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "throw", message: "prompt exploded" });
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "error");
    assert.equal(h.s.disposed, 1);
  });
});

describe("pi subagent driver — SDK exception collapse", () => {
  it("collapses a session-factory throw into an error result", async () => {
    const driver = createPiSubagentDriver({
      createSession: async () => {
        throw new Error("create failed");
      },
      createSessionManager: async () => mockSessionManager(),
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
      }),
    });
    const result = await driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "error");
    if (result.kind === "error") {
      assert.ok(result.errorMessage.includes("create failed"));
    }
  });

  it("collapses a session-manager throw into an error result", async () => {
    const driver = createPiSubagentDriver({
      createSession: async () => {
        throw new Error("unexpected");
      },
      createSessionManager: async () => {
        throw new Error("manager failed");
      },
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
      }),
    });
    const result = await driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "error");
    if (result.kind === "error") {
      assert.ok(result.errorMessage.includes("manager failed"));
    }
  });

  it("collapses a prompt reject into an error result", async () => {
    const h = harness();
    h.s.setPromptBehavior({ kind: "throw", message: "prompt rejected" });
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.equal(result.kind, "error");
  });
});

async function drive(
  h: ReturnType<typeof harness>,
  events: PiSessionEvent[],
  options: { log?: boolean } = {},
): Promise<{
  reports: SubagentProgress[];
  facts: ReturnType<RunLog["facts"]>;
  log: RunLog;
}> {
  const log = createRunLog();
  const reports: SubagentProgress[] = [];
  h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: events });
  await h.driver.run(
    { agent: "beaver", prompt: "t", model: "p/m" },
    {
      signal: new AbortController().signal,
      onProgress: (progress) => reports.push(progress),
      ...(options.log === false ? {} : { log }),
    },
  );
  return { reports, facts: log.facts(), log };
}

describe("pi subagent driver — progress reports", () => {
  it("streams tool and done reports through onProgress", async () => {
    const h = harness();
    const { reports } = await drive(h, [
      { type: "tool_execution_start", toolName: "bash" },
      {
        type: "message_end",
        message: rawMessage({
          role: "assistant",
          text: "running",
          stopReason: "toolUse",
        }),
      },
      { type: "agent_end" },
    ]);
    assert.ok(
      reports.length >= 3,
      `expected ≥3 reports, got ${reports.length}`,
    );
    assert.equal(reports[0].currentTool, "bash");
    assert.equal(reports[reports.length - 1].done, true);
  });

  it("clears the current tool on tool_execution_end instead of leaving it set", async () => {
    const h = harness();
    const { reports } = await drive(h, [
      { type: "tool_execution_start", toolName: "bash" },
      { type: "tool_execution_end", toolName: "bash" },
      { type: "tool_execution_start", toolName: "edit" },
    ]);
    const start = reports[0];
    assert.equal(start.currentTool, "bash");
    const end = reports[1];
    assert.equal(end.currentTool, null);
    assert.equal(reports[2].currentTool, "edit");
  });

  it("carries the latest context length on every report", async () => {
    const h = harness();
    const usage = (
      input: number,
      cacheRead: number,
      output: number,
      totalTokens: number,
    ) => ({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "chunk" }],
        stopReason: "toolUse",
        usage: { input, cacheRead, output, totalTokens },
      },
    });
    const { reports } = await drive(h, [
      usage(1000, 500, 200, 1700),
      { type: "tool_execution_start", toolName: "bash" },
      usage(1500, 300, 90, 1890),
    ]);
    assert.equal(reports[0].tokens, 1500);
    assert.equal(reports[1].tokens, 1500);
    assert.equal(reports[2].tokens, 1800);
    assert.equal(reports[reports.length - 1].tokens, 1800);
  });

  it("omits the context length until a message reports usage, and needs no log", async () => {
    const h = harness();
    const { reports } = await drive(
      h,
      [
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "no usage yet",
            stopReason: "toolUse",
          }),
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "with usage" }],
            stopReason: "toolUse",
            usage: { input: 7, cacheRead: 3, output: 4, totalTokens: 14 },
          },
        },
      ],
      { log: false },
    );
    assert.equal(reports[0].tokens, undefined);
    assert.equal(reports[1].tokens, 10);
  });

  it("carries the model id on every report when one was resolved", async () => {
    const h = harness();
    const { reports } = await drive(h, okEvents());
    assert.ok(reports.length > 0);
    for (const report of reports) {
      assert.equal(
        report.model,
        "m",
        `model missing on report: ${JSON.stringify(report)}`,
      );
    }
  });

  it("captures the session file path on the terminal report", async () => {
    const h = harness();
    const manager: PiSessionManager & { getSessionFile(): string | undefined } =
      {
        getSessionId: () => "child-session",
        getSessionFile: () => "/home/u/.pi/agent/sessions/x/s.jsonl",
      };
    const driver = createPiSubagentDriver({
      createSession: async () => ({ session: h.s.session }),
      createSessionManager: async () => manager,
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
      }),
    });
    const reports: SubagentProgress[] = [];
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      {
        signal: new AbortController().signal,
        onProgress: (p) => reports.push(p),
      },
    );
    const done = reports[reports.length - 1];
    assert.equal(done.done, true);
    assert.equal(done.sessionPath, "/home/u/.pi/agent/sessions/x/s.jsonl");
  });

  it("carries the session file path on every report, not just the terminal one", async () => {
    const h = harness();
    const manager: PiSessionManager & { getSessionFile(): string | undefined } =
      {
        getSessionId: () => "child-session",
        getSessionFile: () => "/home/u/.pi/agent/sessions/x/s.jsonl",
      };
    const driver = createPiSubagentDriver({
      createSession: async () => ({ session: h.s.session }),
      createSessionManager: async () => manager,
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
      }),
    });
    const reports: SubagentProgress[] = [];
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      {
        signal: new AbortController().signal,
        onProgress: (p) => reports.push(p),
      },
    );
    assert.ok(reports.length > 0, "expected at least one report");
    assert.ok(
      reports.some((p) => p.done === false),
      "the event stream must include a running report",
    );
    for (const report of reports) {
      assert.equal(
        report.sessionPath,
        "/home/u/.pi/agent/sessions/x/s.jsonl",
        `sessionPath missing on report: ${JSON.stringify(report)}`,
      );
    }
  });

  it("leaves sessionPath absent when the session manager has no file", async () => {
    const h = harness();
    const { reports } = await drive(h, okEvents());
    for (const report of reports) {
      assert.equal(report.sessionPath, undefined);
    }
  });

  it("reports the resolved child session id on every report once the session manager exists", async () => {
    const h = harness();
    const { reports } = await drive(h, okEvents());
    assert.ok(reports.length > 0, "expected at least one report");
    for (const report of reports) {
      assert.equal(
        report.childSession,
        "child-session",
        `childSession missing on report: ${JSON.stringify(report)}`,
      );
    }
  });
});

describe("pi subagent driver — run fact log", () => {
  it("records the delegation prompt as a leading user_message fact", async () => {
    const h = harness();
    const prompt = "SUMMARY: implement X\n\nCONTEXT: nothing\n";
    const log = createRunLog();
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: okEvents("done"),
    });
    await h.driver.run(
      { agent: "beaver", prompt, model: "p/m" },
      { signal: new AbortController().signal, log },
    );
    const fact = log.facts()[0];
    assert.ok(fact, "the prompt must be recorded");
    assert.equal(fact.type, "user_message");
    if (fact.type !== "user_message") return;
    assert.equal(fact.text, prompt, "the prompt must be stored untruncated");
    assert.ok(
      log.facts().every((later, index) => index === 0 || later.at >= fact.at),
      "the prompt fact precedes every event fact",
    );
    assert.deepEqual(deriveCounters(log.facts()), {
      turnCount: 1,
      toolCallCount: 0,
    });
  });

  it("records a tool call with its FULL args, result text, and ids", async () => {
    const h = harness();
    const args = { command: "npm run build -- --verbose", keepAlive: true };
    const { facts } = await drive(h, [
      {
        type: "tool_execution_start",
        toolCallId: "tc-1",
        toolName: "bash",
        args,
      },
      {
        type: "tool_execution_end",
        toolCallId: "tc-1",
        toolName: "bash",
        result: {
          content: [
            { type: "text", text: "build ok" },
            { type: "image", data: "zzz" },
          ],
        },
        isError: false,
      },
    ]);
    assert.equal(facts.length, 3);
    const start = facts[1] as Extract<RunFact, { type: "tool_start" }>;
    assert.equal(start.type, "tool_start");
    assert.equal(start.toolName, "bash");
    assert.equal(start.toolCallId, "tc-1");
    assert.deepEqual(start.args, args);
    const end = facts[2] as Extract<RunFact, { type: "tool_end" }>;
    assert.equal(end.type, "tool_end");
    assert.equal(end.toolName, "bash");
    assert.equal(end.isError, false);
    assert.equal(end.toolCallId, "tc-1");
    assert.deepEqual(end.content, [{ type: "text", text: "build ok" }]);
  });

  it("flags an errored tool call", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      { type: "tool_execution_start", toolName: "bash", args: {} },
      {
        type: "tool_execution_end",
        toolName: "bash",
        result: { content: "boom" },
        isError: true,
      },
    ]);
    const end = facts[2] as Extract<RunFact, { type: "tool_end" }>;
    assert.equal(end.isError, true);
    assert.deepEqual(end.content, [{ type: "text", text: "boom" }]);
  });

  it("records a tool end whose result carries no text as an empty content list", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      { type: "tool_execution_start", toolName: "bash", args: {} },
      { type: "tool_execution_end", toolName: "bash", result: {} },
    ]);
    const end = facts[2] as Extract<RunFact, { type: "tool_end" }>;
    assert.deepEqual(end.content, []);
  });

  it("records assistant messages with their content parts and usage", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "planning" },
            { type: "text", text: "first" },
          ],
          stopReason: "toolUse",
          usage: { input: 1000, output: 500, cacheRead: 20, totalTokens: 1520 },
        },
      },
    ]);
    const message = facts[1] as Extract<RunFact, { type: "message_end" }>;
    assert.deepEqual(message.content, [
      { type: "thinking", thinking: "planning" },
      { type: "text", text: "first" },
    ]);
    assert.deepEqual(message.usage, {
      input: 1000,
      output: 500,
      cacheRead: 20,
      totalTokens: 1520,
    });
  });

  it("records no usage when the provider reports none", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first" }],
          stopReason: "stop",
        },
      },
    ]);
    const message = facts[1] as Extract<RunFact, { type: "message_end" }>;
    assert.equal(message.usage, undefined);
    assert.equal(deriveCounters(facts).tokens, undefined);
  });

  it("records no usage for a non-numeric or empty usage envelope", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first" }],
          stopReason: "stop",
          usage: {},
        },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second" }],
          stopReason: "stop",
          usage: { input: "1000", output: null },
        },
      },
    ]);
    for (const fact of facts) {
      if (fact.type === "user_message") continue;
      const message = fact as Extract<RunFact, { type: "message_end" }>;
      assert.equal(message.usage, undefined);
    }
  });

  it("reports the latest context length through the log's view projection", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first" }],
          stopReason: "toolUse",
          usage: { input: 1000, cacheRead: 500, output: 200 },
        },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second" }],
          stopReason: "stop",
          usage: { input: 1200, cacheRead: 300, output: 90 },
        },
      },
    ]);
    assert.deepEqual(deriveCounters(facts), {
      turnCount: 2,
      toolCallCount: 0,
      tokens: 1500,
    });
  });

  it("appends one user_message fact per echoed user message", async () => {
    const h = harness();
    const { facts } = await drive(h, [
      {
        type: "message_end",
        message: rawMessage({ role: "user", text: "and now the tests" }),
      },
      { type: "agent_end" },
    ]);
    assert.deepEqual(
      facts.map((fact) => fact.type),
      ["user_message", "user_message"],
    );
    assert.deepEqual(
      facts.map((fact) => (fact.type === "user_message" ? fact.text : "")),
      ["t", "and now the tests"],
    );
  });

  it("appends no user fact when the host never echoes the prompt", async () => {
    const h = harness();
    const log = createRunLog();
    h.s.setPromptBehavior({
      kind: "resolves",
      echoPrompt: false,
      emitOnPrompt: [
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "done",
            stopReason: "stop",
          }),
        },
      ],
    });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal, log },
    );
    assert.deepEqual(
      log.facts().map((fact) => fact.type),
      ["message_end"],
      "no user message event, no user fact",
    );
  });

  it("appends no user fact when the prompt never reaches the session", async () => {
    const h = harness();
    const log = createRunLog();
    const controller = new AbortController();
    controller.abort();
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: controller.signal, log },
    );
    assert.deepEqual(log.facts(), []);
    assert.deepEqual(h.s.prompts, []);
  });

  it("fires the log listeners as facts arrive", async () => {
    const h = harness();
    const log = createRunLog();
    const seen: string[] = [];
    log.onFact((fact) => seen.push(fact.type));
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: okEvents("text"),
    });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal, log },
    );
    assert.deepEqual(seen, ["user_message", "message_end"]);
  });

  it("survives a throwing log listener on every event it appends", async () => {
    initLogger("pi");
    const h = harness();
    const log = createRunLog();
    let notified = 0;
    log.onFact(() => {
      notified += 1;
      throw new Error("overlay projection boom");
    });
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: [
        { type: "tool_execution_start", toolName: "bash", args: {} },
        {
          type: "tool_execution_end",
          toolName: "bash",
          result: { content: "build ok" },
          isError: false,
        },
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "done",
            stopReason: "stop",
          }),
        },
        { type: "agent_end" },
      ],
    });
    const result = await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal, log },
    );
    assert.equal(result.kind, "ok", "the run must finish normally");
    assert.equal(notified, 4);
    assert.deepEqual(
      log.facts().map((fact) => fact.type),
      ["user_message", "tool_start", "tool_end", "message_end"],
    );
  });

  it("runs without a fact log when the caller has no registry run", async () => {
    const h = harness();
    const { reports } = await drive(
      h,
      [
        { type: "tool_execution_start", toolName: "bash", args: {} },
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "answer",
            stopReason: "stop",
          }),
        },
      ],
      { log: false },
    );
    assert.ok(
      reports.some((r) => r.done === false),
      "expected a running report",
    );
  });
});

function partialEvent(text: string): PiSessionEvent {
  return {
    type: "message_update",
    message: rawMessage({ role: "assistant", text }),
    assistantMessageEvent: { type: "text_delta", delta: text.slice(-1) },
  };
}

function partialPartsEvent(
  content: unknown[],
  deltaType: string,
): PiSessionEvent {
  return {
    type: "message_update",
    message: { role: "assistant", content },
    assistantMessageEvent: { type: deltaType, delta: "" },
  };
}

function piThinking(thinking: string): unknown {
  return { type: "thinking", thinking };
}

function piText(text: string): unknown {
  return { type: "text", text };
}

async function driveStreaming(
  h: ReturnType<typeof harness>,
  events: PiSessionEvent[],
): Promise<{
  log: RunLog;
  delivered: LogEvent[];
  partials: Array<readonly MessagePart[]>;
}> {
  const log = createRunLog();
  const delivered: LogEvent[] = [];
  log.subscribe((event) => delivered.push(event));
  h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: events });
  await h.driver.run(
    { agent: "beaver", prompt: "t", model: "p/m" },
    { signal: new AbortController().signal, log },
  );
  return {
    log,
    delivered,
    partials: delivered.flatMap((event) =>
      event.kind === "partial" ? [event.parts] : [],
    ),
  };
}

function streamShape(event: LogEvent): string {
  if (event.kind === "fact") return `fact:${event.fact.type}`;
  if (event.parts.length === 0) return "partial:none";
  const first = event.parts[0];
  const body =
    first === undefined ? "" : first.type === "text" ? first.text : "…thinks";
  return `partial:${body}`;
}

describe("pi subagent driver — streaming partials", () => {
  it("pushes each assistant message_update onto the log's forming head", async () => {
    const h = harness();
    const { log, delivered, partials } = await driveStreaming(h, [
      partialEvent("Hel"),
      partialEvent("Hello"),
      partialEvent("Hello there"),
      {
        type: "message_end",
        message: rawMessage({
          role: "assistant",
          text: "Hello there",
          stopReason: "stop",
        }),
      },
    ]);
    assert.deepEqual(partials, [
      [{ type: "text", text: "Hel" }],
      [{ type: "text", text: "Hello" }],
      [{ type: "text", text: "Hello there" }],
      [],
    ]);
    assert.deepEqual(
      delivered.map(streamShape),
      [
        "fact:user_message",
        "partial:Hel",
        "partial:Hello",
        "partial:Hello there",
        "partial:none",
        "fact:message_end",
      ],
      "the retirement sits immediately before the fact that finalizes it",
    );
    assert.deepEqual(
      log.facts().map((f) => f.type),
      ["user_message", "message_end"],
    );
    assert.deepEqual(log.partial(), [], "the finalize retired the partial");
  });

  it("retires the partial through the stream, not through a driver call", async () => {
    const h = harness();
    const log = createRunLog();
    const partialAtFact: Array<readonly MessagePart[]> = [];
    log.onFact((_fact, source) => partialAtFact.push(source.partial()));
    h.s.setPromptBehavior({
      kind: "resolves",
      emitOnPrompt: [
        partialEvent("half a mess"),
        partialEvent("half a message"),
        {
          type: "message_end",
          message: rawMessage({
            role: "assistant",
            text: "half a message",
            stopReason: "stop",
          }),
        },
      ],
    });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal, log },
    );
    assert.deepEqual(
      partialAtFact,
      [[], []],
      "the fact deliveries see no outstanding partial: the prompt's had none " +
        "yet, the message's was retired in the same dispatch",
    );
  });

  it("drops a dangling partial when the stream never finalizes the message", async () => {
    const h = harness();
    const { log, partials } = await driveStreaming(h, [
      partialEvent("streamed but never finished"),
    ]);
    assert.deepEqual(
      partials,
      [[{ type: "text", text: "streamed but never finished" }], []],
      "the run's teardown clears the dangling partial",
    );
    assert.deepEqual(log.partial(), []);
    assert.deepEqual(
      log.facts().map((f) => f.type),
      ["user_message"],
      "a partial never becomes a fact",
    );
  });

  it("agent_end closes the stream without leaving a partial", async () => {
    const h = harness();
    const { log } = await driveStreaming(h, [
      partialEvent("streaming"),
      { type: "agent_end" },
    ]);
    assert.deepEqual(log.partial(), []);
  });

  it("ignores update events of non-assistant messages", async () => {
    const h = harness();
    const { log, partials } = await driveStreaming(h, [
      {
        type: "message_update",
        message: rawMessage({ role: "user", text: "x" }),
      },
      {
        type: "message_update",
        message: { role: "toolResult", content: "y" },
      },
    ]);
    assert.deepEqual(partials, []);
    assert.deepEqual(log.partial(), []);
  });

  it("streams thinking deltas onto the partial as thinking parts", async () => {
    const h = harness();
    const { log, partials } = await driveStreaming(h, [
      partialPartsEvent([piThinking("Let me")], "thinking_delta"),
      partialPartsEvent([piThinking("Let me think")], "thinking_delta"),
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [piThinking("Let me think")],
          stopReason: "stop",
        },
      },
    ]);
    assert.deepEqual(partials, [
      [{ type: "thinking", thinking: "Let me" }],
      [{ type: "thinking", thinking: "Let me think" }],
      [],
    ]);
    assert.deepEqual((log.facts()[1] as { content: MessagePart[] }).content, [
      { type: "thinking", thinking: "Let me think" },
    ]);
  });

  it("preserves text/thinking interleaving from the partial message", async () => {
    const h = harness();
    const { partials } = await driveStreaming(h, [
      partialPartsEvent([piThinking("think-1")], "thinking_delta"),
      partialPartsEvent([piThinking("think-1"), piText("say-1")], "text_delta"),
      partialPartsEvent(
        [piThinking("think-1"), piText("say-1"), piThinking("think-2")],
        "thinking_delta",
      ),
    ]);
    assert.deepEqual(partials[partials.length - 2], [
      { type: "thinking", thinking: "think-1" },
      { type: "text", text: "say-1" },
      { type: "thinking", thinking: "think-2" },
    ]);
  });

  it("drops tool-call parts from a streamed partial", async () => {
    const h = harness();
    const { partials } = await driveStreaming(h, [
      partialPartsEvent(
        [piText("calling"), { type: "toolCall", id: "t1", name: "bash" }],
        "toolcall_delta",
      ),
    ]);
    assert.deepEqual(partials[0], [{ type: "text", text: "calling" }]);
  });
});

describe("pi subagent driver — subagent skill discovery", () => {
  function skillHarness(
    skill: Pick<
      PiSubagentDriverOptions,
      "skillPermissions" | "getProfileSkills" | "collectSkillPaths"
    > = {},
  ) {
    const s = mockSession();
    const factoryCalls: Array<PiCreateSessionOptions> = [];
    const loaderCalls: PiResourceLoaderOptions[] = [];
    const driver = createPiSubagentDriver({
      createSession: async (opts) => {
        factoryCalls.push(opts);
        return { session: s.session };
      },
      createSessionManager: async () => mockSessionManager(),
      resolveModel: async (model) =>
        model === "p/m"
          ? {
              model: { provider: "p", id: "m" },
              modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
            }
          : undefined,
      ...skill,
      createResourceLoader: async (options) => {
        loaderCalls.push(options);
        return options;
      },
    });
    return { driver, s, factoryCalls, loaderCalls };
  }

  async function run(
    h: ReturnType<typeof skillHarness>,
    agent = "beaver",
  ): Promise<SubagentResult> {
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    return h.driver.run(
      { agent, prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
  }

  const ALLOW_ONLY_WIKI: SkillPermissionRule[] = [
    { pattern: "*", action: "deny" },
    { pattern: "wiki-query", action: "allow" },
  ];

  it("passes a resource loader carrying the filtered skill paths", async () => {
    const h = skillHarness({
      skillPermissions: { beaver: ALLOW_ONLY_WIKI },
      getProfileSkills: () => ["wiki-query", "grill", "beaver-tdd"],
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    const result = await run(h);

    assert.equal(result.kind, "ok");
    assert.equal(h.loaderCalls.length, 1);
    assert.deepEqual(h.loaderCalls[0], {
      skillPaths: ["/skills/wiki-query"],
      cwd: process.cwd(),
    });
    assert.deepEqual(h.factoryCalls[0].resourceLoader, {
      skillPaths: ["/skills/wiki-query"],
      cwd: process.cwd(),
    });
  });

  it("excludes skills denied by the subagent's own glob rules", async () => {
    const h = skillHarness({
      skillPermissions: {
        beaver: [{ pattern: "beaver-*", action: "deny" }],
      },
      getProfileSkills: () => ["wiki-query", "beaver-tdd"],
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    await run(h);
    assert.deepEqual(h.loaderCalls[0].skillPaths, ["/skills/wiki-query"]);
  });

  it("applies the rules of the target subagent, not another agent's", async () => {
    const skillPermissions: SkillPermissionMap = {
      beaver: ALLOW_ONLY_WIKI,
      kiwi: [],
    };
    const profile = ["wiki-query", "grill", "beaver-tdd"];

    const beaver = skillHarness({
      skillPermissions,
      getProfileSkills: () => profile,
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    await run(beaver, "beaver");
    assert.deepEqual(beaver.loaderCalls[0].skillPaths, ["/skills/wiki-query"]);

    const kiwi = skillHarness({
      skillPermissions,
      getProfileSkills: () => profile,
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    await run(kiwi, "kiwi");
    assert.deepEqual(kiwi.loaderCalls[0].skillPaths, [
      "/skills/wiki-query",
      "/skills/grill",
      "/skills/beaver-tdd",
    ]);
  });

  it("reads the profile skills lazily, honoring a later profile", async () => {
    let profile = ["wiki-query"];
    const h = skillHarness({
      skillPermissions: { beaver: [] },
      getProfileSkills: () => profile,
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    await run(h);
    assert.deepEqual(h.loaderCalls[0].skillPaths, ["/skills/wiki-query"]);

    profile = ["grill"];
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    await h.driver.run(
      { agent: "beaver", prompt: "t", model: "p/m" },
      { signal: new AbortController().signal },
    );
    assert.deepEqual(h.loaderCalls[1].skillPaths, ["/skills/grill"]);
  });

  it("omits the resource loader when no skill survives the filter", async () => {
    const h = skillHarness({
      skillPermissions: { beaver: [{ pattern: "*", action: "deny" }] },
      getProfileSkills: () => ["wiki-query"],
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    await run(h);
    assert.equal(h.loaderCalls.length, 0, "no loader must be built");
    assert.equal(h.factoryCalls[0].resourceLoader, undefined);
  });

  it("omits the resource loader when the resolver finds no directory", async () => {
    const h = skillHarness({
      skillPermissions: {},
      getProfileSkills: () => ["wiki-query"],
      collectSkillPaths: () => [],
    });
    await run(h);
    assert.equal(h.loaderCalls.length, 0);
    assert.equal(h.factoryCalls[0].resourceLoader, undefined);
  });

  it("omits the resource loader when the wiring supplies no profile skills", async () => {
    const h = skillHarness({
      skillPermissions: { beaver: ALLOW_ONLY_WIKI },
      collectSkillPaths: (names) => names.map((n) => `/skills/${n}`),
    });
    await run(h);
    assert.equal(h.loaderCalls.length, 0);
    assert.equal(h.factoryCalls[0].resourceLoader, undefined);
  });

  it("omits the resource loader when the wiring supplies no path resolver", async () => {
    const h = skillHarness({
      skillPermissions: { beaver: ALLOW_ONLY_WIKI },
      getProfileSkills: () => ["wiki-query"],
    });
    await run(h);
    assert.equal(h.loaderCalls.length, 0);
    assert.equal(h.factoryCalls[0].resourceLoader, undefined);
  });
});

describe("pi subagent driver — child extension identity", () => {
  it("hands the delegated agent to the child extension factory", async () => {
    const agents: string[] = [];
    const s = mockSession();
    s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });
    const driver = createPiSubagentDriver({
      createSession: async () => ({ session: s.session }),
      createSessionManager: async () => mockSessionManager("child-ident"),
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
      }),
      createChildExtension: (_onClose, agent) => {
        agents.push(agent);
        return async () => {};
      },
      createResourceLoader: async (options) => {
        await options.extensionFactory?.(undefined as never);
        return { inline: true };
      },
    });

    await driver.run(
      { agent: "lynx", prompt: "do it", model: "p/m" },
      { signal: new AbortController().signal },
    );

    assert.deepEqual(agents, ["lynx"]);
  });
});

describe("pi subagent driver — sub-session cleanup", () => {
  function cleanupHarness(
    makeClose: (
      run: number,
      s: ReturnType<typeof mockSession>,
    ) => () => Promise<CleanupReport> = () => async () => ({ errors: [] }),
  ) {
    const s = mockSession();
    const loaderCalls: PiResourceLoaderOptions[] = [];
    const managerIds = ["child-1", "child-2", "child-3"];
    let runIndex = 0;
    let managerIndex = 0;
    const driver = createPiSubagentDriver({
      createSession: async () => ({ session: s.session }),
      createSessionManager: async () => {
        const id = managerIds[managerIndex++] ?? "child-n";
        return mockSessionManager(id);
      },
      resolveModel: async (model) =>
        model === "p/m"
          ? {
              model: { provider: "p", id: "m" },
              modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
            }
          : undefined,
      entryPath: "/zoo/src/pi.ts",
      createChildExtension: (onClose) => {
        const close = makeClose(runIndex++, s);
        return async () => {
          onClose(close);
        };
      },
      createResourceLoader: async (options) => {
        loaderCalls.push(options);
        await options.extensionFactory?.(undefined as never);
        return { inline: true };
      },
    });
    return { driver, s, loaderCalls };
  }

  function run(
    h: ReturnType<typeof cleanupHarness>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<SubagentResult> {
    return h.driver.run(
      { agent: "beaver", prompt: "do it", model: "p/m" },
      { signal },
    );
  }

  it("stops the child's extension scope before disposing the session", async () => {
    const order: string[] = [];
    const h = cleanupHarness((_run, s) => async () => {
      order.push(`close:disposed=${s.disposed}`);
      return { errors: [] };
    });
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

    const result = await run(h);

    assert.equal(result.kind, "ok");
    assert.deepEqual(order, ["close:disposed=0"]);
    assert.equal(h.s.disposed, 1);
  });

  it("logs every error of the close report", async () => {
    const h = cleanupHarness(() => async () => ({
      errors: [
        {
          scope: "session",
          sessionID: "child-1",
          service: "worker",
          error: new Error("worker failed"),
        },
        {
          scope: "extension",
          service: "fleet",
          error: new Error("fleet failed"),
        },
      ],
    }));
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

    const result = await run(h);

    assert.equal(result.kind, "ok");
    const failures = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.equal(failures.length, 2);
    assert.deepEqual(
      failures.map((entry) => entry.service),
      ["worker", "fleet"],
    );
    assert.deepEqual(
      failures.map((entry) => entry.sessionId),
      ["child-1", "child-1"],
    );
    assert.equal(h.s.disposed, 1);
  });

  it("disposes the session even when the close throws", async () => {
    const h = cleanupHarness(() => async () => {
      throw new Error("close exploded");
    });
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

    const result = await run(h);

    assert.equal(result.kind, "ok");
    assert.equal(h.s.disposed, 1);
    const failures = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.equal(failures.length, 1);
    assert.equal(failures[0].sessionId, "child-1");
    assert.match(String(failures[0].error), /close exploded/);
  });

  it("runs without a child extension (no close to call)", async () => {
    const s = mockSession();
    const driver = createPiSubagentDriver({
      createSession: async () => ({ session: s.session }),
      createSessionManager: async () => mockSessionManager(),
      resolveModel: async (model) =>
        model === "p/m"
          ? {
              model: { provider: "p", id: "m" },
              modelRuntime: { getModel: () => ({ provider: "p", id: "m" }) },
            }
          : undefined,
    });
    s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

    const result = await driver.run(
      { agent: "beaver", prompt: "do it", model: "p/m" },
      { signal: new AbortController().signal },
    );

    assert.equal(result.kind, "ok");
    assert.equal(s.disposed, 1);
  });

  it("gives every run its own close", async () => {
    const closed: number[] = [];
    const h = cleanupHarness((runIndex) => async () => {
      closed.push(runIndex);
      return { errors: [] };
    });
    h.s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

    await run(h);
    await run(h);

    assert.deepEqual(closed, [0, 1]);
  });

  it("routes concurrent sub-sessions to their own close", async () => {
    const events: string[] = [];
    const sessions: Array<ReturnType<typeof mockSession>> = [];
    let runIndex = 0;
    const driver = createPiSubagentDriver({
      createSession: async () => {
        const s = mockSession();
        s.setPromptBehavior({
          kind: "hang",
          emitOnPrompt: okEvents(`run-${runIndex}`),
        });
        sessions.push(s);
        return { session: s.session };
      },
      createSessionManager: async () =>
        mockSessionManager(`child-${sessions.length}`),
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => undefined },
      }),
      createChildExtension: (onClose) => {
        const run = runIndex++;
        return async () => {
          onClose(async () => {
            events.push(`close:${run}`);
            return { errors: [] };
          });
        };
      },
      createResourceLoader: async (options) => {
        await options.extensionFactory?.(undefined as never);
        return { inline: true };
      },
    });
    const signal = new AbortController().signal;
    const start = (): Promise<SubagentResult> =>
      driver.run(
        { agent: "beaver", prompt: "do it", model: "p/m" },
        { signal },
      );

    const first = start();
    const second = start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sessions.length, 2);
    sessions[0].session.abort();
    sessions[1].session.abort();
    const results = await Promise.all([first, second]);

    assert.deepEqual(
      results.map((result) => result.kind),
      ["ok", "ok"],
    );
    assert.deepEqual([...events].sort(), ["close:0", "close:1"]);
    assert.deepEqual(
      sessions.map((s) => s.disposed),
      [1, 1],
    );
  });

  it("stops the child's scope on the pre-aborted path", async () => {
    let closes = 0;
    const h = cleanupHarness(() => async () => {
      closes += 1;
      return { errors: [] };
    });
    h.s.setPromptBehavior({ kind: "resolves" });
    const controller = new AbortController();
    controller.abort();

    const result = await run(h, controller.signal);

    assert.equal(result.kind, "aborted");
    assert.equal(closes, 1);
    assert.equal(h.s.disposed, 1);
  });

  it("stops the child's scope when session creation fails", async () => {
    let closes = 0;
    const s = mockSession();
    const driver = createPiSubagentDriver({
      createSession: async () => {
        throw new Error("sdk exploded");
      },
      createSessionManager: async () => mockSessionManager(),
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => undefined },
      }),
      createChildExtension: (onClose) => {
        return async () => {
          onClose(async () => {
            closes += 1;
            return { errors: [] };
          });
        };
      },
      createResourceLoader: async (options) => {
        await options.extensionFactory?.(undefined as never);
        return { inline: true };
      },
    });

    const result = await driver.run(
      { agent: "beaver", prompt: "do it", model: "p/m" },
      { signal: new AbortController().signal },
    );

    assert.equal(result.kind, "error");
    assert.equal(closes, 1);
    assert.equal(s.disposed, 0);
  });
});

describe("pi subagent driver — inline extension loader", () => {
  it("builds the loader for the inline extension even with no skill", async () => {
    const loaderCalls: PiResourceLoaderOptions[] = [];
    const s = mockSession();
    const driver = createPiSubagentDriver({
      createSession: async () => ({ session: s.session }),
      createSessionManager: async () => mockSessionManager(),
      resolveModel: async () => ({
        model: { provider: "p", id: "m" },
        modelRuntime: { getModel: () => undefined },
      }),
      entryPath: "/zoo/src/pi.ts",
      createChildExtension: () => () => {},
      createResourceLoader: async (options) => {
        loaderCalls.push(options);
        return { inline: true };
      },
    });
    s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

    await driver.run(
      { agent: "beaver", prompt: "do it", model: "p/m" },
      { signal: new AbortController().signal },
    );

    assert.equal(loaderCalls.length, 1, "the loader is built without skills");
    assert.deepEqual(loaderCalls[0].skillPaths, []);
    assert.equal(loaderCalls[0].cwd, process.cwd());
    assert.equal(loaderCalls[0].excludeExtensionPath, "/zoo/src/pi.ts");
    assert.equal(typeof loaderCalls[0].extensionFactory, "function");
  });

  it("drops only the entry from a snapshot and keeps every other field", () => {
    const entry = "/zoo/src/pi.ts";
    const snapshot = {
      defaultTools: ["bash"],
      extensions: [entry, "/e2e/probe-entry.ts", "-builtin:mcp"],
    };

    const filtered = filterExtensionEntry(snapshot, entry);

    assert.deepEqual(filtered.extensions, [
      "/e2e/probe-entry.ts",
      "-builtin:mcp",
    ]);
    assert.deepEqual(filtered.defaultTools, ["bash"]);
    assert.deepEqual(snapshot.extensions, [
      entry,
      "/e2e/probe-entry.ts",
      "-builtin:mcp",
    ]);
  });

  it("leaves a snapshot without extensions unchanged", () => {
    const snapshot = { defaultTools: ["bash"] };

    assert.deepEqual(
      filterExtensionEntry(snapshot, "/zoo/src/pi.ts"),
      snapshot,
    );
  });

  it("matches the entry through a symlinked path", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zoo-entry-"));
    try {
      const real = path.join(root, "pi.ts");
      fs.writeFileSync(real, "export default (): void => {};\n");
      const link = path.join(root, "link.ts");
      fs.symlinkSync(real, link);
      const other = path.join(root, "other.ts");
      const snapshot = { extensions: [link, other] };

      const filtered = filterExtensionEntry(snapshot, real);

      assert.deepEqual(filtered.extensions, [other]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters the global and project snapshots independently", () => {
    const entry = "/zoo/src/pi.ts";
    const snapshots = {
      merged: { extensions: [entry, "/global/other.ts", "/project/other.ts"] },
      global: { extensions: [entry, "/global/other.ts"] },
      project: { extensions: [entry, "/project/other.ts"] },
    };
    const manager = fakeSettingsManager(snapshots);

    withoutExtensionEntry(manager, entry);

    assert.deepEqual(manager.getGlobalSettings().extensions, [
      "/global/other.ts",
    ]);
    assert.deepEqual(manager.getProjectSettings().extensions, [
      "/project/other.ts",
    ]);
    assert.deepEqual(manager.getSettings().extensions, [
      "/global/other.ts",
      "/project/other.ts",
    ]);
  });

  it("keeps filtering after the manager reloads its snapshots", async () => {
    const entry = "/zoo/src/pi.ts";
    const manager = fakeSettingsManager({
      merged: { extensions: [entry] },
      global: { extensions: [entry] },
      project: { extensions: [entry] },
    });
    withoutExtensionEntry(manager, entry);

    await manager.reload();

    assert.deepEqual(manager.getGlobalSettings().extensions, []);
    assert.deepEqual(manager.getProjectSettings().extensions, []);
  });
});

describe("pi subagent driver — default child loader", () => {
  it("excludes the host entry before its factory runs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zoo-child-loader-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const markers = path.join(root, "markers.txt");
    const extensionFile = (name: string): string => {
      const file = path.join(root, name);
      fs.writeFileSync(
        file,
        `import { appendFileSync } from "node:fs";\n` +
          `export default function () {\n` +
          `  appendFileSync(${JSON.stringify(markers)}, ${JSON.stringify(name)} + "\\n");\n` +
          `}\n`,
      );
      return file;
    };
    const entry = extensionFile("zoo-entry.js");
    const other = extensionFile("probe-entry.js");
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      `${JSON.stringify({ defaultTools: [], extensions: [entry, other] })}\n`,
    );
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const s = mockSession();
      const loaders: unknown[] = [];
      const driver = createPiSubagentDriver({
        createSession: async (options) => {
          loaders.push(options.resourceLoader);
          return { session: s.session };
        },
        createSessionManager: async () => mockSessionManager(),
        resolveModel: async () => ({
          model: { provider: "p", id: "m" },
          modelRuntime: { getModel: () => undefined },
        }),
        entryPath: entry,
        createChildExtension: () => async () => {},
      });
      s.setPromptBehavior({ kind: "resolves", emitOnPrompt: okEvents() });

      const result = await driver.run(
        { agent: "beaver", prompt: "do it", model: "p/m" },
        { signal: new AbortController().signal },
      );

      assert.equal(result.kind, "ok");
      assert.equal(loaders.length, 1, "the run built its own loader");
      const loader = loaders[0] as {
        getExtensions(): {
          extensions: Array<{ path: string }>;
          errors: Array<{ path: string; error: string }>;
        };
      };
      const loaded = loader.getExtensions();
      const paths = loaded.extensions.map((extension) => extension.path);
      assert.deepEqual(loaded.errors, []);
      assert.ok(
        paths.includes(other),
        `the other extension loads: ${JSON.stringify(paths)}`,
      );
      assert.ok(
        paths.includes("<inline:zookeeper>"),
        `the inline factory loads: ${JSON.stringify(paths)}`,
      );
      assert.ok(
        !paths.includes(entry),
        `the host entry stays out: ${JSON.stringify(paths)}`,
      );
      assert.equal(fs.readFileSync(markers, "utf8"), "probe-entry.js\n");
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
