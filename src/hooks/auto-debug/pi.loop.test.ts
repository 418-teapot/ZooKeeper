import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  _resetPiProcessStateForTesting,
  createPiProcessState,
} from "../../adapters/pi/process.js";
import type { PiBoundaryResult } from "../../adapters/pi/types.js";
import type { ZdebugExec } from "../../core/ports/autodebug.js";
import {
  type CaseFixture,
  createCaseFixture,
  requireZdebugBinary,
  zdebugExec,
} from "../../testkits/auto-debug.js";
import { restoreEnv, saveEnv } from "../../testkits/env.js";
import { piScope, startPi, startPiRuntime } from "../../testkits/pi-wiring.js";
import { makeTmpDir } from "../../testkits/tmp.js";
import { _getBufferForTesting, _resetForTesting } from "../../utils/logger.js";
import { CONTINUATION_PROMPT } from "../todo-continuation/decide.js";

afterEach(() => {
  _resetForTesting();
  _resetPiProcessStateForTesting();
});

function mockApi(): {
  on(event: string, handler: (...args: any[]) => unknown): void;
  registerTool(tool: unknown): void;
  registerCommand(name: string, options: unknown): void;
  appendEntry(customType: string, data?: unknown): void;
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  registerEntryRenderer(customType: string, renderer: unknown): void;
} {
  return {
    on(_event, _handler) {},
    registerTool(_tool) {},
    registerCommand(_name, _options) {},
    appendEntry(_customType, _data) {},
    getActiveTools() {
      return [];
    },
    setActiveTools(_names) {},
    registerEntryRenderer(_customType, _renderer) {},
  };
}

function settleCtx(sessionID: string, branch: unknown[] = []) {
  return {
    sessionManager: {
      getSessionId: () => sessionID,
      getBranch: () => branch,
    },
  };
}

async function settle(
  handlers: Awaited<ReturnType<typeof startPi>>,
  evt: unknown,
  ctx: unknown,
  outcome: "completed" | "aborted" | "error" = "completed",
): Promise<PiBoundaryResult> {
  await handlers.agentEnd(evt, ctx);
  return handlers.beforeSettle({ type: "agent_before_settle", outcome }, ctx);
}

interface WakeEntry {
  type: "custom_message";
  customType: string;
  display: boolean;
  content: string;
}

function wakes(result: PiBoundaryResult): WakeEntry[] {
  return (result.entries ?? []) as unknown as WakeEntry[];
}

function settleReceivedCause(): unknown {
  const received = _getBufferForTesting().filter(
    (entry) => entry.event === "settle_received",
  );
  return received.at(-1)?.cause;
}

function settleSilenceReason(): unknown {
  const silent = _getBufferForTesting().filter(
    (entry) => entry.event === "settle_silent",
  );
  return silent.at(-1)?.reason;
}

function interlockReason(): unknown {
  const interlocked = _getBufferForTesting().filter(
    (entry) => entry.event === "settle_interlock",
  );
  return interlocked.at(-1)?.reason;
}

function judgedEvents(): string[] {
  const judgeEvents = new Set<string>([
    "settle_received",
    "settle_interlock",
    "settle_silent",
    "wake_injected",
  ]);
  return _getBufferForTesting()
    .filter((entry) => judgeEvents.has(String(entry.event)))
    .map((entry) => String(entry.event));
}

function assistant(parts: unknown[], stopReason = "stop") {
  return { role: "assistant", stopReason, content: parts };
}

function textPart(text: string): unknown {
  return { type: "text", text };
}

function toolCallPart(
  name: string,
  args: Record<string, unknown> = {},
): unknown {
  return { type: "toolCall", id: `call-${name}`, name, arguments: args };
}

function askResultMessage(questions: unknown[]): unknown {
  return { role: "toolResult", toolName: "ask", details: { questions } };
}

function userMessage(content: string): unknown {
  return { role: "user", content };
}

function runEnded(messages: unknown[]) {
  return { type: "agent_end", messages };
}

const RUN_ENDED = runEnded([assistant([toolCallPart("bash")])]);

function textOnlyRun(): unknown {
  return runEnded([
    userMessage("continue"),
    assistant([textPart("Everything is already done.")]),
  ]);
}

const ACTIVE_BRANCH = [
  {
    message: {
      role: "toolResult",
      toolName: "todo",
      details: {
        op: "init",
        phases: [
          {
            name: "Implement",
            tasks: [{ content: "Wire source", status: "in_progress" }],
          },
        ],
      },
    },
  },
];

const BLOCKED_BRANCH = [
  {
    message: {
      role: "toolResult",
      toolName: "todo",
      details: {
        op: "init",
        phases: [
          {
            name: "Ship",
            tasks: [
              { content: "Wire source", status: "completed" },
              {
                content: "Await sign-off",
                status: "blocked",
                blocker: "user sign-off",
              },
            ],
          },
        ],
      },
    },
  },
];

const MIXED_BRANCH = [
  {
    message: {
      role: "toolResult",
      toolName: "todo",
      details: {
        op: "init",
        phases: [
          {
            name: "Ship",
            tasks: [
              { content: "Wire source", status: "pending" },
              {
                content: "Await sign-off",
                status: "blocked",
                blocker: "user approval",
              },
            ],
          },
        ],
      },
    },
  },
];

const RAW_AGENTS = { agent: { dolphin: { mode: "primary" } } };

const ZOO = {
  mode: {
    poly: {
      agents: ["dolphin"],
      skills: [],
      hooks: ["todo-continuation"],
      tools: [],
      commands: [],
    },
  },
  continuation: { max_wakes: 3 },
};

const ZOO_LIMIT_1 = { ...ZOO, continuation: { max_wakes: 1 } };

const ZOO_LIMIT_2 = { ...ZOO, continuation: { max_wakes: 2 } };

const ZOO_NO_CONTINUATION = { mode: { poly: { ...ZOO.mode.poly } } };

const ZOO_NO_SETTLE = {
  mode: {
    poly: {
      agents: ["dolphin"],
      skills: [],
      hooks: [],
      tools: [],
      commands: [],
    },
  },
};

describe("startPi — loop settle", () => {
  it("returns the wake as a boundary entry with continue so pi runs it", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    assert.equal(handlers.hasSettledHandlers, true);

    const result = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-1", ACTIVE_BRANCH),
    );

    assert.equal(result.continue, true);
    const entries = wakes(result);
    assert.equal(entries.length, 1);
    const entry = entries[0];
    assert.equal(entry.type, "custom_message");
    assert.equal(entry.customType, "zoo-loop-wake");
    assert.equal(entry.display, true);
    assert.ok(entry.content.startsWith(CONTINUATION_PROMPT));
    assert.ok(entry.content.includes("Wire source"));
  });

  it("preserves boundary entries earlier handlers contributed", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const ctx = settleCtx("sess-prior", ACTIVE_BRANCH);
    await handlers.agentEnd(RUN_ENDED, ctx);

    const prior = { type: "custom", customType: "other-ext", data: 1 };
    const result = await handlers.beforeSettle(
      { type: "agent_before_settle", outcome: "completed", entries: [prior] },
      ctx,
    );

    assert.equal(result.continue, true);
    assert.deepEqual(result.entries?.[0], prior);
    assert.equal(wakes(result).length, 2);
  });

  it("stays silent when the run ended awaiting user input", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = settleCtx("sess-await", ACTIVE_BRANCH);

    await handlers.uiPromptStart({ type: "ui_prompt_start" }, c);
    const result = await settle(handlers, RUN_ENDED, c);

    assert.equal(wakes(result).length, 0);
  });

  it("stays silent when the run was aborted", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = settleCtx("sess-aborted", ACTIVE_BRANCH);

    const result = await settle(
      handlers,
      {
        type: "agent_end",
        messages: [{ role: "assistant", stopReason: "aborted" }],
      },
      c,
      "aborted",
    );

    assert.equal(wakes(result).length, 0);
  });

  it("stays silent when pi reports the run as an error", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = settleCtx("sess-error", ACTIVE_BRANCH);

    const result = await settle(handlers, RUN_ENDED, c, "error");

    assert.equal(wakes(result).length, 0);
  });

  it("stays silent when the session cannot be identified", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = {
      sessionManager: {
        getSessionId: () => "",
        getBranch: () => ACTIVE_BRANCH,
      },
    };

    const result = await settle(handlers, RUN_ENDED, c);

    assert.equal(wakes(result).length, 0);
  });

  it("judges each session's own run transcript when two settle", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const awaiting = settleCtx("sess-transcript-a", ACTIVE_BRANCH);
    const working = settleCtx("sess-transcript-b", ACTIVE_BRANCH);

    await handlers.agentEnd(RUN_ENDED, awaiting);
    await handlers.agentEnd(RUN_ENDED, working);
    await handlers.uiPromptStart({ type: "ui_prompt_start" }, awaiting);

    const silent = await handlers.beforeSettle(
      { type: "agent_before_settle", outcome: "completed" },
      awaiting,
    );
    const woke = await handlers.beforeSettle(
      { type: "agent_before_settle", outcome: "completed" },
      working,
    );

    assert.equal(wakes(silent).length, 0, "A judges its own awaiting run");
    assert.equal(wakes(woke).length, 1, "B judges its own active run");
  });

  it("tracks the blocking UI prompt per session", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const prompting = settleCtx("sess-prompt-a", ACTIVE_BRANCH);
    const idle = settleCtx("sess-prompt-b", ACTIVE_BRANCH);

    await handlers.agentEnd(RUN_ENDED, prompting);
    await handlers.agentEnd(RUN_ENDED, idle);
    await handlers.uiPromptStart({ type: "ui_prompt_start" }, prompting);

    const idleResult = await handlers.beforeSettle(
      { type: "agent_before_settle", outcome: "completed" },
      idle,
    );
    const promptingResult = await handlers.beforeSettle(
      { type: "agent_before_settle", outcome: "completed" },
      prompting,
    );

    assert.equal(wakes(idleResult).length, 1, "B is not awaiting input");
    assert.equal(wakes(promptingResult).length, 0, "A is awaiting input");
  });

  it("resets a stale prompt depth on a real session start", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = settleCtx("sess-depth-reset", ACTIVE_BRANCH);

    await handlers.uiPromptStart({ type: "ui_prompt_start" }, c);
    const stale = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(stale).length, 0, "the stale count silences the settle");

    await handlers.sessionStart({ type: "session_start" }, c);
    const bound = await settle(handlers, RUN_ENDED, c);

    assert.equal(wakes(bound).length, 1, "the reset count wakes again");
  });

  it("stays silent when the reminder budget is exhausted", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_1, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-budget", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    const second = await settle(handlers, RUN_ENDED, c);

    assert.equal(wakes(first).length, 1);
    assert.equal(wakes(second).length, 0);
  });

  it("resets the budget on a real user turn, allowing another wake", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_1, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-reset", ACTIVE_BRANCH);

    await settle(handlers, RUN_ENDED, c);
    const spent = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(spent).length, 0, "second run is budget-exhausted");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      c,
    );
    const fresh = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(fresh).length, 1, "a user turn grants a fresh reminder");
  });

  it("keeps the budget spent when a custom message starts the run", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_1, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-custom", ACTIVE_BRANCH);

    await settle(handlers, RUN_ENDED, c);
    const spent = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(spent).length, 0, "second run is budget-exhausted");

    await handlers.beforeAgentStart(
      { messageType: "custom", systemPrompt: "base" },
      c,
    );
    const after = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(after).length, 0, "a custom run keeps the budget spent");
  });

  it("never propagates a stale-context error out of the judge", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const stale = {
      get sessionManager(): never {
        throw new Error("stale ctx");
      },
    };

    const result = await settle(handlers, RUN_ENDED, stale);

    assert.equal(wakes(result).length, 0);
    assert.deepEqual(
      _getBufferForTesting().filter((entry) => entry.event === "settle_failed"),
      [],
    );
  });

  it("is a no-op when the profile contributes no settle handler", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_NO_SETTLE, RAW_AGENTS),
      api as any,
    );
    assert.equal(handlers.hasSettledHandlers, false);

    const result = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-none", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 0);
  });

  it("is a no-op when no valid continuation config is present", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_NO_CONTINUATION, RAW_AGENTS),
      api as any,
    );
    assert.equal(handlers.hasSettledHandlers, false);

    const result = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-noconf", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 0);
  });

  it("keeps a session's budget across a session_start", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_1, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-resume", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(first).length, 1, "the first settle wakes");

    await handlers.sessionStart({ type: "session_start" }, c);

    const resumed = await settle(handlers, RUN_ENDED, c);
    assert.equal(
      wakes(resumed).length,
      0,
      "the spent budget is kept, so no second reminder is granted",
    );
  });

  it("stops judging a session once its scope is released", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = settleCtx("sess-shutdown", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(first).length, 1, "a live session is judged");

    await handlers.sessionShutdown({
      type: "session_shutdown",
      reason: "quit",
    });

    const after = await settle(handlers, RUN_ENDED, c);
    assert.deepEqual(after, {});
    assert.equal(wakes(after).length, 0);
    assert.deepEqual(
      _getBufferForTesting().filter((entry) => entry.event === "settle_failed"),
      [],
    );
  });

  it("does not let a sibling session spend another's budget", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_1, RAW_AGENTS),
      api as any,
    );

    const spent = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-a", ACTIVE_BRANCH),
    );
    assert.equal(wakes(spent).length, 1);
    const exhausted = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-a", ACTIVE_BRANCH),
    );
    assert.equal(wakes(exhausted).length, 0, "sess-a spent its allowance");

    const sibling = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-b", ACTIVE_BRANCH),
    );
    assert.equal(wakes(sibling).length, 1, "sess-b keeps its own allowance");
  });

  it("performs no loop bookkeeping when the feature is disabled", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_NO_SETTLE, RAW_AGENTS),
      api as any,
    );
    assert.equal(handlers.hasSettledHandlers, false);

    const c = settleCtx("sess-keep", ACTIVE_BRANCH);
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      c,
    );
    await handlers.sessionStart({ type: "session_start" }, c);
    const result = await settle(handlers, RUN_ENDED, c);

    assert.equal(wakes(result).length, 0);
    assert.deepEqual(judgedEvents(), [], "no settle judge ran");
  });

  it("performs no loop bookkeeping when max_wakes is absent", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_NO_CONTINUATION, RAW_AGENTS),
      api as any,
    );
    assert.equal(handlers.hasSettledHandlers, false);

    const c = settleCtx("sess-keep", ACTIVE_BRANCH);
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      c,
    );
    await handlers.sessionStart({ type: "session_start" }, c);
    const result = await settle(handlers, RUN_ENDED, c);

    assert.equal(wakes(result).length, 0);
    assert.deepEqual(judgedEvents(), [], "no settle judge ran");
  });

  it("skips the judge in a sub-session runtime", async () => {
    const main = await startPi(piScope(ZOO, RAW_AGENTS), mockApi() as any);
    const mainResult = await settle(
      main,
      RUN_ENDED,
      settleCtx("sess-orchestrator", ACTIVE_BRANCH),
    );
    assert.equal(wakes(mainResult).length, 1, "the main runtime wakes");

    const child = (
      await startPiRuntime(
        piScope(ZOO, RAW_AGENTS),
        mockApi() as any,
        undefined,
        createPiProcessState(),
        { kind: "subagent", agent: "lynx" },
      )
    ).publication;
    assert.equal(child.hasSettledHandlers, true);

    const childResult = await settle(
      child,
      RUN_ENDED,
      settleCtx("sess-delegated", ACTIVE_BRANCH),
    );

    assert.deepEqual(childResult, {});
    assert.equal(wakes(childResult).length, 0);
  });
});

const AUTODEBUG_ZOO_PROFILE = {
  agents: ["dolphin"],
  skills: [],
  hooks: ["auto-debug"],
  tools: [],
  commands: [],
};

function autoDebugZoo(maxWakes = 3) {
  return {
    mode: { poly: { ...AUTODEBUG_ZOO_PROFILE } },
    autodebug: {
      max_wakes: maxWakes,
    },
  };
}

describe("startPi — auto-debug end to end", () => {
  let origDebug: string | undefined;

  beforeEach(() => {
    origDebug = saveEnv("ZOO_DEBUG");
    process.env.ZOO_DEBUG = "1";
    requireZdebugBinary();
  });
  afterEach(() => {
    restoreEnv("ZOO_DEBUG", origDebug);
  });

  function silenceReason(): unknown {
    const silent = _getBufferForTesting().filter(
      (entry) =>
        entry.event === "settle_silent" && entry.handler === "autoDebug",
    );
    return silent.at(-1)?.reason;
  }

  async function handlersFor(fixture: CaseFixture, maxWakes = 3) {
    const api = mockApi();
    const handlers = await startPi(
      piScope(autoDebugZoo(maxWakes), RAW_AGENTS),
      api as any,
      { directory: fixture.workspace, zdebugExec },
    );
    return { api, handlers };
  }

  it("converges silently when the verification experiment passes", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 0" });
    try {
      const { handlers } = await handlersFor(fixture);

      const result = await settle(
        handlers,
        RUN_ENDED,
        settleCtx("ad-converged"),
      );

      assert.equal(wakes(result).length, 0);
      assert.equal(silenceReason(), "converged");
    } finally {
      fixture.dispose();
    }
  });

  it("wakes with the re-run verdict while verify still fails", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
    try {
      const { handlers } = await handlersFor(fixture);

      const result = await settle(handlers, RUN_ENDED, settleCtx("ad-wake"));

      const entries = wakes(result);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].customType, "zoo-loop-wake");
      assert.ok(
        entries[0].content.includes("判据重跑结果"),
        "wake carries the re-run verdict",
      );
      assert.ok(
        entries[0].content.includes(".zoo/debug/CASE-1/summary.md"),
        "wake points at the Case summary",
      );
      assert.equal(result.continue, true);
    } finally {
      fixture.dispose();
    }
  });

  it("silences verify-error when the criterion itself is broken", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 3" });
    try {
      const { handlers } = await handlersFor(fixture);

      const result = await settle(
        handlers,
        RUN_ENDED,
        settleCtx("ad-verify-error"),
      );

      assert.equal(wakes(result).length, 0);
      assert.equal(silenceReason(), "verify-error");
    } finally {
      fixture.dispose();
    }
  });

  it("stops waking once the auto-debug budget is spent", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
    try {
      const { handlers } = await handlersFor(fixture, 1);
      const c = settleCtx("ad-budget");

      const first = await settle(handlers, RUN_ENDED, c);
      assert.equal(wakes(first).length, 1, "the first settle wakes");

      const second = await settle(handlers, RUN_ENDED, c);
      assert.equal(
        wakes(second).length,
        0,
        "a spent budget silences the second",
      );
    } finally {
      fixture.dispose();
    }
  });

  it("honors the abort interlock before consulting the strategy", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
    try {
      const { handlers } = await handlersFor(fixture);

      const result = await settle(
        handlers,
        {
          type: "agent_end",
          messages: [{ role: "assistant", stopReason: "aborted" }],
        },
        settleCtx("ad-aborted"),
        "aborted",
      );

      assert.equal(wakes(result).length, 0);
      assert.equal(silenceReason(), undefined, "strategy never consulted");
    } finally {
      fixture.dispose();
    }
  });
});

describe("startPi — settled-turn facts", () => {
  let origDebug: string | undefined;

  beforeEach(() => {
    origDebug = saveEnv("ZOO_DEBUG");
    process.env.ZOO_DEBUG = "1";
  });
  afterEach(() => {
    restoreEnv("ZOO_DEBUG", origDebug);
  });

  it("wakes a turn that issued an edit call", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const evt = runEnded([
      userMessage("do work"),
      assistant([toolCallPart("edit", { filePath: "a.ts" })]),
    ]);

    const result = await settle(
      handlers,
      evt,
      settleCtx("sess-edit", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
  });

  it("wakes a turn whose only tool call is the todo tool", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const evt = runEnded([
      userMessage("plan work"),
      assistant([toolCallPart("todo", { op: "init" })]),
    ]);

    const result = await settle(
      handlers,
      evt,
      settleCtx("sess-todo", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
    assert.equal(settleReceivedCause(), "settled");
  });

  it("wakes a turn that delegated to a subagent, whatever the agent", async () => {
    for (const agent of ["beaver", "lynx"]) {
      const api = mockApi();
      const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
      const evt = runEnded([
        userMessage("delegate"),
        assistant([toolCallPart("subagent", { agent })]),
      ]);

      const result = await settle(
        handlers,
        evt,
        settleCtx(`sess-${agent}`, ACTIVE_BRANCH),
      );

      assert.equal(wakes(result).length, 1, `delegation to ${agent} must wake`);
    }
  });

  it("wakes a turn whose final text solicits the user's approval", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const evt = runEnded([
      userMessage("implement"),
      assistant([
        toolCallPart("bash"),
        textPart("方案已拟定，确认后我就开始实施。"),
      ]),
    ]);

    const result = await settle(
      handlers,
      evt,
      settleCtx("sess-await-text", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
    assert.equal(settleReceivedCause(), "settled");
  });

  it("leaves an ordinary final text turn unaffected", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const evt = runEnded([
      userMessage("implement"),
      assistant([toolCallPart("bash"), textPart("All changes applied.")]),
    ]);

    const result = await settle(
      handlers,
      evt,
      settleCtx("sess-plain", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
    assert.equal(settleReceivedCause(), "settled");
  });

  it("wakes when the event carries no transcript messages", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);

    const result = await settle(
      handlers,
      { type: "agent_end" },
      settleCtx("sess-empty", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
    assert.equal(settleReceivedCause(), "settled");
  });

  it("wakes when the turn has no assistant message", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const evt = runEnded([userMessage("only a prompt")]);

    const result = await settle(
      handlers,
      evt,
      settleCtx("sess-noassistant", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
  });

  it("scopes activity to the turn after the last user message", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_2, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-scope", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(first).length, 1, "the working run wakes");

    const second = await settle(
      handlers,
      runEnded([
        userMessage("do work"),
        assistant([toolCallPart("edit", { filePath: "a.ts" })]),
        userMessage("anything left?"),
        assistant([textPart("The work is complete.")]),
      ]),
      c,
    );

    assert.equal(wakes(second).length, 0, "the text-only tail keeps the lock");
    assert.equal(interlockReason(), "awaiting-activity");
  });

  it("stays silent on a text-only reply to a wake without spending budget", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_2, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-lock", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(first).length, 1, "the working run wakes and locks");

    const second = await settle(handlers, textOnlyRun(), c);
    assert.equal(wakes(second).length, 0, "the prose-only answer stays silent");
    assert.equal(interlockReason(), "awaiting-activity");

    const third = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(third).length, 1, "the text-only reply spent no budget");
  });

  it("releases the lock when the reply makes a read-only tool call", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const c = settleCtx("sess-unlock", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(first).length, 1, "the working run wakes and locks");

    const second = await settle(
      handlers,
      runEnded([
        userMessage("continue"),
        assistant([toolCallPart("read", { filePath: "a.ts" })]),
      ]),
      c,
    );

    assert.equal(
      wakes(second).length,
      1,
      "read-only activity releases the lock",
    );
    assert.ok(
      wakes(second)[0].content.startsWith(CONTINUATION_PROMPT),
      "the re-evaluated wake carries the reminder again",
    );
  });

  it("a real user turn clears the lock along with the budget", async () => {
    const api = mockApi();
    const handlers = await startPi(
      piScope(ZOO_LIMIT_1, RAW_AGENTS),
      api as any,
    );
    const c = settleCtx("sess-lock-reset", ACTIVE_BRANCH);

    const first = await settle(handlers, RUN_ENDED, c);
    assert.equal(wakes(first).length, 1, "the working run wakes and locks");

    const second = await settle(handlers, textOnlyRun(), c);
    assert.equal(wakes(second).length, 0, "the text-only reply stays silent");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      c,
    );
    const third = await settle(handlers, textOnlyRun(), c);

    assert.equal(wakes(third).length, 1, "the user turn cleared the lock too");
  });

  it("stays silent when every remaining task is blocked", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);

    const result = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-blocked", BLOCKED_BRANCH),
    );

    assert.equal(wakes(result).length, 0);
    assert.equal(settleSilenceReason(), "no-active");
  });

  it("renders the waiting-on reason when a mixed list wakes", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);

    const result = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("sess-mixed", MIXED_BRANCH),
    );

    const entries = wakes(result);
    assert.equal(entries.length, 1);
    assert.ok(
      entries[0].content.includes(
        "- [blocked] Await sign-off (waiting on: user approval)",
      ),
      "the store carries the blocker into the reminder",
    );
    assert.ok(
      entries[0].content.includes("Wire source"),
      "the active task stays in the reminder",
    );
  });

  it("does not treat an unanswered ask as a wait on the user", async () => {
    const api = mockApi();
    const handlers = await startPi(piScope(ZOO, RAW_AGENTS), api as any);
    const evt = runEnded([
      userMessage("ask me"),
      assistant([toolCallPart("bash"), toolCallPart("ask")]),
      askResultMessage([
        {
          question: "Which one?",
          result: { status: "unavailable", reason: "no-ui" },
        },
      ]),
    ]);

    const result = await settle(
      handlers,
      evt,
      settleCtx("sess-ask-noui", ACTIVE_BRANCH),
    );

    assert.equal(wakes(result).length, 1);
    assert.equal(settleReceivedCause(), "settled");
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function caseWorkspace(): string {
  const workspace = makeTmpDir("zoo-pi-loop-cancel");
  mkdirSync(join(workspace, ".zoo", "debug", "CASE-1"), { recursive: true });
  return workspace;
}

const OPEN_CASE_REPORT = {
  stdout: JSON.stringify({
    ok: true,
    result: {
      case_id: "CASE-1",
      lifecycle: "OPEN",
      verify: { experiment: "EX-001", timeout_ms: 60_000 },
    },
  }),
  stderr: "",
  exitCode: 0,
};

function loggedEvent(event: string): boolean {
  return _getBufferForTesting().some((entry) => entry.event === event);
}

describe("startPi — settle cancellation", () => {
  let origDebug: string | undefined;

  beforeEach(() => {
    origDebug = saveEnv("ZOO_DEBUG");
    process.env.ZOO_DEBUG = "1";
  });
  afterEach(() => {
    restoreEnv("ZOO_DEBUG", origDebug);
  });

  it("commits no entry for a settle the extension stop cancels", async () => {
    const workspace = caseWorkspace();
    try {
      const entered = deferred<void>();
      const gate = deferred<void>();
      const execCalls: string[][] = [];
      const exec: ZdebugExec = async (args) => {
        execCalls.push([...args]);
        entered.resolve();
        await gate.promise;
        return OPEN_CASE_REPORT;
      };
      const handlers = await startPi(
        piScope(autoDebugZoo(), RAW_AGENTS),
        mockApi() as any,
        { directory: workspace, zdebugExec: exec },
      );
      const ctx = settleCtx("ad-cancel");

      const settling = settle(handlers, RUN_ENDED, ctx);
      await entered.promise;

      let stopped = false;
      const stopping = handlers
        .sessionShutdown(
          { type: "session_shutdown", reason: "quit" },
          ctx as any,
        )
        .then(() => {
          stopped = true;
        });
      await flushMicrotasks();
      assert.equal(stopped, false, "the stop waits for the admitted settle");

      gate.resolve();
      const boundary = await settling;
      await stopping;

      assert.deepEqual(wakes(boundary), [], "no wake entry is committed");
      assert.equal(execCalls.length, 1, "the re-run never starts");
      assert.equal(loggedEvent("wake_injected"), false);
      assert.equal(loggedEvent("settle_cancelled"), true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("commits the wake of a settle nothing cancelled", async () => {
    const workspace = caseWorkspace();
    const secondRun = {
      stdout: JSON.stringify({
        ok: true,
        result: { attempt_id: "AT-002", exit_code: 1 },
      }),
      stderr: "",
      exitCode: 0,
    };
    try {
      const exec: ZdebugExec = async (args) => {
        if (args[1] === "status") return OPEN_CASE_REPORT;
        return secondRun;
      };
      const handlers = await startPi(
        piScope(autoDebugZoo(), RAW_AGENTS),
        mockApi() as any,
        { directory: workspace, zdebugExec: exec },
      );

      const boundary = await settle(
        handlers,
        RUN_ENDED,
        settleCtx("ad-commit"),
      );

      assert.equal(wakes(boundary).length, 1, "the wake is committed");
      assert.equal(loggedEvent("wake_injected"), true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
