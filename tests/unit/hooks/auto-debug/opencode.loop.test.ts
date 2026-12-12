import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { _resetOpenCodeProcessStateForTesting } from "../../../../src/adapters/opencode/process.js";
import type {
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "../../../../src/adapters/opencode/types.js";
import { CONTINUATION_PROMPT } from "../../../../src/hooks/todo-continuation/decide.js";
import { buildPlugin } from "../../../../src/opencode.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";
import {
  type CaseFixture,
  createCaseFixture,
  requireZdebugBinary,
} from "../../../testkits/auto-debug.js";
import { createFakeOpenCodeContext } from "../../../testkits/opencode-v2.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const MODEL_REF = { providerID: "anthropic", id: "claude-sonnet-4" } as never;

const ACTIVE_TODOS = [
  {
    schema: 2,
    op: "init",
    phases: [
      {
        name: "Default",
        tasks: [
          { content: "Wire source", status: "in_progress" },
          { content: "Update tests", status: "pending" },
        ],
      },
    ],
  },
];

function userMsg(text: string, id = "u1"): SessionMessageInfo {
  return { id: id as never, type: "user", text, time: { created: 1 } };
}

function assistantMsg(
  content: Extract<SessionMessageInfo, { type: "assistant" }>["content"],
  error?: Extract<SessionMessageInfo, { type: "assistant" }>["error"],
): SessionMessageInfo {
  return {
    id: "a1" as never,
    type: "assistant",
    agent: "dolphin" as never,
    model: MODEL_REF,
    time: { created: 2 },
    content,
    ...(error ? { error } : {}),
  };
}

function toolPart(
  name: string,
  status: "running" | "completed" | "error" | "streaming",
): SessionMessageAssistantTool {
  if (status === "running") {
    return {
      type: "tool" as const,
      id: "t1" as never,
      name,
      state: { status: "running" as const, input: {}, metadata: {} },
      time: { created: 2, ran: 2 },
    };
  }
  if (status === "streaming") {
    return {
      type: "tool" as const,
      id: "t1" as never,
      name,
      state: { status: "streaming" as const, input: "{}" },
      time: { created: 2 },
    };
  }
  if (status === "error") {
    return {
      type: "tool" as const,
      id: "t1" as never,
      name,
      state: {
        status: "error" as const,
        input: {},
        error: { type: "tool.execution", message: "boom" },
      },
      time: { created: 2, ran: 2, completed: 3 },
    };
  }
  return {
    type: "tool" as const,
    id: "t1" as never,
    name,
    state: {
      status: "completed" as const,
      input: {},
      content: [{ type: "text" as const, text: "done" }],
    },
    time: { created: 2, ran: 2, completed: 3 },
  };
}

const WORKED_TURN: SessionMessageInfo[] = [
  userMsg("Implement."),
  assistantMsg([
    toolPart("write", "completed"),
    { type: "text", text: "Done." },
  ]),
];

const WAKE_ECHO: SessionMessageInfo = {
  id: "u-echo" as never,
  type: "user",
  text: CONTINUATION_PROMPT,
  metadata: { zooContinuation: true },
  time: { created: 3 },
};

const CONTINUATION_PROFILE = {
  agents: ["dolphin"],
  skills: [],
  hooks: ["todo-continuation"],
  tools: [],
  commands: [],
};

function rawConfig(hooks = ["todo-continuation"]) {
  return {
    mode: "poly",
    profile: { ...CONTINUATION_PROFILE, hooks },
    agents: { dolphin: { mode: "primary" } },
  };
}

function runtimeConfig(maxWakes = 3) {
  return {
    continuation: { max_wakes: maxWakes },
  };
}

interface PromptCall {
  sessionID: string;
  id?: string | null;
  text: string;
  delivery?: "steer" | "queue" | null;
  metadata?: Record<string, unknown>;
}

function makeFakeContext(
  opts: {
    directory?: string;
    todos?: unknown;
    messages?: SessionMessageInfo[];
    onContext?: () => Promise<unknown>;
    onPrompt?: (input: PromptCall) => Promise<unknown>;
  } = {},
) {
  const calls: PromptCall[] = [];
  let transcript = opts.messages ?? WORKED_TURN;
  const fake = createFakeOpenCodeContext({
    directory: opts.directory ?? "/workspace",
    agents: { dolphin: { mode: "primary" } },
    storage: {
      get: async (key) =>
        key.startsWith("todo/") ? (opts.todos ?? ACTIVE_TODOS) : undefined,
    },
    session: {
      context: (opts.onContext ?? (async () => transcript)) as never,
      prompt: async (input) => {
        calls.push(input);
        return opts.onPrompt ? opts.onPrompt(input) : {};
      },
    },
  });
  return {
    fake,
    calls,
    setTranscript: (messages: SessionMessageInfo[]) => {
      transcript = messages;
    },
  };
}

async function bindAgent(
  fake: ReturnType<typeof createFakeOpenCodeContext>,
  agent: string,
  sessionID = "s1",
): Promise<void> {
  await fake.emitEvent({
    type: "session.agent.selected",
    data: { sessionID, agent },
  });
}

const IDLE_TERMINAL_EVENTS = new Set([
  "wake_injected",
  "wake_inject_failed",
  "cause_unobservable",
  "settle_interlock",
  "settle_silent",
  "settle_cancelled",
]);

async function waitForIdleDone(beforeLogCount: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const recent = _getBufferForTesting().slice(beforeLogCount);
    if (recent.some((entry) => IDLE_TERMINAL_EVENTS.has(String(entry.event)))) {
      return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function idle(
  fake: ReturnType<typeof createFakeOpenCodeContext>,
  sessionID = "s1",
  wait = true,
): Promise<void> {
  const before = _getBufferForTesting().length;
  await fake.emitEvent({
    type: "session.execution.succeeded",
    data: { sessionID },
  });
  if (wait) {
    await waitForIdleDone(before);
  }
}

function loggedEvent(event: string): boolean {
  return _getBufferForTesting().some((entry) => entry.event === event);
}

let origZooDebug: string | undefined;

before(() => {
  origZooDebug = process.env.ZOO_DEBUG;
  process.env.ZOO_DEBUG = "1";
});

after(() => {
  if (origZooDebug === undefined) delete process.env.ZOO_DEBUG;
  else process.env.ZOO_DEBUG = origZooDebug;
});

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
});

describe("session.execution.* — host gates and settle-cause classification", () => {
  it("wakes orchestrator with reminder text and skips non-orchestrator or disabled hook", async () => {
    const { fake, calls } = makeFakeContext();
    const plugin = await buildPlugin(fake.ctx, runtimeConfig(), rawConfig());
    try {
      await bindAgent(fake, "dolphin");
      await idle(fake);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].sessionID, "s1");
      assert.ok(calls[0].text.startsWith(CONTINUATION_PROMPT));
      assert.ok(calls[0].text.includes("Wire source"));
      assert.equal(calls[0].delivery, "queue");
      assert.deepEqual(calls[0].metadata, { zooContinuation: true });
    } finally {
      await plugin.cleanup();
    }

    const sub = makeFakeContext();
    const p2 = await buildPlugin(sub.fake.ctx, runtimeConfig(), rawConfig());
    try {
      await bindAgent(sub.fake, "beaver");
      await idle(sub.fake, "s1", false);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sub.calls.length, 0);
    } finally {
      await p2.cleanup();
    }

    const noHook = makeFakeContext();
    const p3 = await buildPlugin(
      noHook.fake.ctx,
      runtimeConfig(3),
      rawConfig([]),
    );
    try {
      await bindAgent(noHook.fake, "dolphin");
      await idle(noHook.fake, "s1", false);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(noHook.calls.length, 0);
    } finally {
      await p3.cleanup();
    }
  });

  for (const continuation of [
    undefined,
    {},
    { max_wakes: 0 },
    { max_wakes: "3" },
  ]) {
    it(`stays inert for invalid continuation=${JSON.stringify(continuation)}`, async () => {
      const { fake, calls } = makeFakeContext();
      const plugin = await buildPlugin(
        fake.ctx,
        continuation === undefined ? {} : { continuation },
        rawConfig(),
      );
      try {
        await bindAgent(fake, "dolphin");
        await idle(fake, "s1", false);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(calls.length, 0);
      } finally {
        await plugin.cleanup();
      }
    });
  }

  for (const [label, status, expectedCalls] of [
    ["pending question silences", "running", 0],
    ["completed question wakes", "completed", 1],
  ] as const) {
    it(`awaiting-input classification: ${label}`, async () => {
      const { fake, calls } = makeFakeContext({
        messages: [
          assistantMsg([
            toolPart("question", status),
            ...(status === "completed" ? [toolPart("write", "completed")] : []),
          ]),
        ],
      });
      const plugin = await buildPlugin(fake.ctx, runtimeConfig(), rawConfig());
      try {
        await bindAgent(fake, "dolphin");
        await idle(fake);
        assert.equal(calls.length, expectedCalls);
      } finally {
        await plugin.cleanup();
      }
    });
  }

  it("silences interrupted event, aborted assistant message, and context read errors", async () => {
    const e1 = makeFakeContext();
    const p1 = await buildPlugin(e1.fake.ctx, runtimeConfig(), rawConfig());
    try {
      await bindAgent(e1.fake, "dolphin");
      const before = _getBufferForTesting().length;
      await e1.fake.emitEvent({
        type: "session.execution.interrupted",
        data: { sessionID: "s1", reason: "user" },
      });
      await waitForIdleDone(before);
      assert.equal(e1.calls.length, 0);
    } finally {
      await p1.cleanup();
    }

    const e2 = makeFakeContext({
      messages: [assistantMsg([], { type: "aborted", message: "Stopped" })],
    });
    const p2 = await buildPlugin(e2.fake.ctx, runtimeConfig(), rawConfig());
    try {
      await bindAgent(e2.fake, "dolphin");
      await idle(e2.fake);
      assert.equal(e2.calls.length, 0);
    } finally {
      await p2.cleanup();
    }

    const e3 = makeFakeContext({
      onContext: async () => {
        throw new Error("boom");
      },
    });
    const p3 = await buildPlugin(e3.fake.ctx, runtimeConfig(), rawConfig());
    try {
      await bindAgent(e3.fake, "dolphin");
      await idle(e3.fake);
      assert.equal(e3.calls.length, 0);
    } finally {
      await p3.cleanup();
    }
  });

  it("logs wake_inject_failed when host rejects prompt", async () => {
    const { fake, calls } = makeFakeContext({
      onPrompt: async () => {
        throw new Error("boom");
      },
    });
    const plugin = await buildPlugin(fake.ctx, runtimeConfig(), rawConfig());
    try {
      await bindAgent(fake, "dolphin");
      await idle(fake);
      assert.equal(calls.length, 1);
      assert.equal(loggedEvent("wake_inject_failed"), true);
    } finally {
      await plugin.cleanup();
    }
  });
});

describe("session.execution.* — echo filtering, progress lock, and budget reset", () => {
  async function feedInboxMessage(
    fake: ReturnType<typeof createFakeOpenCodeContext>,
    inboxID: string | undefined,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await fake.emitEvent({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "s1",
        inboxID,
        item: {
          type: "user",
          payload: metadata ? { metadata } : {},
        },
      },
    });
  }

  it("ignores wake echo inboxID and resets budget + lock only on real user message", async () => {
    const { fake, calls, setTranscript } = makeFakeContext();
    const plugin = await buildPlugin(fake.ctx, runtimeConfig(1), rawConfig());
    try {
      await bindAgent(fake, "dolphin");

      await idle(fake);
      assert.equal(calls.length, 1);
      const echoID = calls[0].id ?? undefined;
      assert.ok(echoID);

      await feedInboxMessage(fake, echoID, { zooContinuation: true });
      setTranscript([
        ...WORKED_TURN,
        WAKE_ECHO,
        assistantMsg([{ type: "text", text: "All done." }]),
      ]);
      await idle(fake);
      assert.equal(calls.length, 1);

      await feedInboxMessage(fake, "msg_user_real");
      setTranscript([
        userMsg("keep going", "u2"),
        assistantMsg([{ type: "text", text: "Nothing left." }]),
      ]);
      await idle(fake);
      assert.equal(calls.length, 2);
    } finally {
      await plugin.cleanup();
    }
  });

  it("releases awaiting-progress lock on read-only tool call without double-spending budget", async () => {
    const { fake, calls, setTranscript } = makeFakeContext();
    const plugin = await buildPlugin(fake.ctx, runtimeConfig(2), rawConfig());
    try {
      await bindAgent(fake, "dolphin");

      await idle(fake);
      await feedInboxMessage(fake, calls[0].id ?? undefined, {
        zooContinuation: true,
      });

      setTranscript([
        ...WORKED_TURN,
        WAKE_ECHO,
        assistantMsg([{ type: "text", text: "Complete." }]),
      ]);
      await idle(fake);
      assert.equal(calls.length, 1);

      setTranscript([
        ...WORKED_TURN,
        WAKE_ECHO,
        assistantMsg([
          toolPart("read", "completed"),
          { type: "text", text: "Checked." },
        ]),
      ]);
      await idle(fake);
      assert.equal(calls.length, 2);
      assert.ok(calls[1].text.startsWith(CONTINUATION_PROMPT));
    } finally {
      await plugin.cleanup();
    }
  });
});

function autoDebugRuntimeConfig(maxWakes = 3) {
  return {
    autodebug: { max_wakes: maxWakes },
  };
}

function autoDebugRawConfig() {
  return {
    mode: "poly",
    profile: {
      agents: ["dolphin"],
      skills: [],
      hooks: ["auto-debug"],
      tools: [],
      commands: [],
    },
    agents: { dolphin: { mode: "primary" } },
  };
}

describe("session.execution.* — auto-debug end to end", () => {
  let origPath: string | undefined;

  before(() => {
    origPath = process.env.PATH;
    process.env.PATH = `${dirname(requireZdebugBinary())}:${origPath ?? ""}`;
  });

  after(() => {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
  });

  async function pluginFor(fixture: CaseFixture, maxWakes = 3) {
    const { fake, calls } = makeFakeContext({ directory: fixture.workspace });
    const plugin = await buildPlugin(
      fake.ctx,
      autoDebugRuntimeConfig(maxWakes),
      autoDebugRawConfig(),
    );
    return { plugin, fake, calls };
  }

  for (const [label, verifyCommand, expectedCalls] of [
    ["converges silently on exit 0", "exit 0", 0],
    ["wakes with re-run verdict on exit 1", "exit 1", 1],
    ["silences verify-error on exit 3", "exit 3", 0],
  ] as const) {
    it(label, async () => {
      const fixture = await createCaseFixture({ verifyCommand });
      try {
        const { plugin, fake, calls } = await pluginFor(fixture);
        try {
          await bindAgent(fake, "dolphin");
          await idle(fake);
          assert.equal(calls.length, expectedCalls);
          if (expectedCalls > 0) {
            assert.ok(calls[0].text.includes("判据重跑结果"));
            assert.ok(calls[0].text.includes(".zoo/debug/CASE-1/summary.md"));
          }
        } finally {
          await plugin.cleanup();
        }
      } finally {
        fixture.dispose();
      }
    });
  }

  it("stops waking once auto-debug budget is spent and honors abort interlock", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
    try {
      const { plugin, fake, calls } = await pluginFor(fixture, 1);
      try {
        await bindAgent(fake, "dolphin");
        await idle(fake);
        assert.equal(calls.length, 1);
        await idle(fake);
        assert.equal(calls.length, 1);
      } finally {
        await plugin.cleanup();
      }

      const aborted = await pluginFor(fixture);
      try {
        await bindAgent(aborted.fake, "dolphin");
        const before = _getBufferForTesting().length;
        await aborted.fake.emitEvent({
          type: "session.execution.interrupted",
          data: { sessionID: "s1", reason: "user" },
        });
        await waitForIdleDone(before);
        assert.equal(aborted.calls.length, 0);
      } finally {
        await aborted.plugin.cleanup();
      }
    } finally {
      fixture.dispose();
    }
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

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withFakeZdebug(
  scriptBody: string,
  fn: (binDir: string) => Promise<void>,
): Promise<void> {
  const binDir = makeTmpDir("zoo-oc-fake-zdebug");
  const scriptPath = join(binDir, "zdebug");
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}`, "utf8");
  chmodSync(scriptPath, 0o755);
  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}:${origPath ?? ""}`;
  try {
    await fn(binDir);
  } finally {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    rmSync(binDir, { recursive: true, force: true });
  }
}

const OPEN_CASE_REPORT = {
  ok: true,
  result: {
    case_id: "CASE-1",
    lifecycle: "OPEN",
    verify: { experiment: "EX-001", timeout_ms: 60_000 },
  },
};

describe("session.execution.* — settle cancellation", () => {
  it("drops the settle when session.deleted cancels mid-strategy", async () => {
    const workspace = makeTmpDir("zoo-loop-cancel");
    mkdirSync(join(workspace, ".zoo", "debug", "CASE-1"), { recursive: true });
    try {
      await withFakeZdebug(
        `
const fs = require("node:fs");
const path = require("node:path");
const binDir = path.dirname(process.argv[1]);
fs.appendFileSync(path.join(binDir, "calls.log"), JSON.stringify(process.argv.slice(2)) + "\\n");
fs.writeFileSync(path.join(binDir, "started"), "1");
process.on("SIGTERM", () => {});
const timer = setInterval(() => {
  if (fs.existsSync(path.join(binDir, "release"))) {
    clearInterval(timer);
    process.stdout.write(${JSON.stringify(JSON.stringify(OPEN_CASE_REPORT))});
    process.exit(0);
  }
}, 5);
`,
        async (binDir) => {
          const { fake, calls } = makeFakeContext({ directory: workspace });
          const plugin = await buildPlugin(
            fake.ctx,
            autoDebugRuntimeConfig(),
            autoDebugRawConfig(),
          );
          try {
            await bindAgent(fake, "dolphin");

            const settling = idle(fake, "s1", false);
            await waitForFile(join(binDir, "started"));

            let stopped = false;
            const stopping = fake
              .emitEvent({
                type: "session.deleted",
                data: { sessionID: "s1" },
              })
              .then(() => {
                stopped = true;
              });
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.equal(stopped, false);

            writeFileSync(join(binDir, "release"), "1");
            await settling;
            await stopping;
            const execCalls = readFileSync(join(binDir, "calls.log"), "utf8")
              .trim()
              .split("\n");
            assert.equal(execCalls.length, 1);
            assert.equal(calls.length, 0);
          } finally {
            await plugin.cleanup();
          }
        },
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  for (const [label, rejectDelivery] of [
    ["completes after stop", false],
    ["rejects after stop", true],
  ] as const) {
    it(`handles delivery that ${label} without repeating or logging failure`, async () => {
      const entered = deferred<void>();
      const gate = deferred<void>();
      const { fake, calls } = makeFakeContext({
        onPrompt: async () => {
          entered.resolve();
          await gate.promise;
          return {};
        },
      });
      const plugin = await buildPlugin(fake.ctx, runtimeConfig(1), rawConfig());
      try {
        await bindAgent(fake, "dolphin");

        const settling = idle(fake, "s1", false);
        await entered.promise;

        let stopped = false;
        const stopping = fake
          .emitEvent({
            type: "session.deleted",
            data: { sessionID: "s1" },
          })
          .then(() => {
            stopped = true;
          });
        await flushMicrotasks();
        assert.equal(stopped, false);

        if (rejectDelivery) {
          gate.reject(new Error("the delivery was cancelled"));
        } else {
          gate.resolve();
        }
        await settling;
        await stopping;

        assert.equal(calls.length, 1);
        assert.equal(loggedEvent("wake_inject_failed"), false);
      } finally {
        await plugin.cleanup();
      }
    });
  }
});
