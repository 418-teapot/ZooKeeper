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
import { makeTmpDir } from "../../../testkits/tmp.js";

const ACTIVE_TODOS = [
  { content: "Wire source", status: "in_progress", priority: "high", id: "1" },
  { content: "Update tests", status: "pending", priority: "medium", id: "2" },
];

const WORKED_TURN = [
  { info: { role: "user" }, parts: [{ type: "text", text: "Implement." }] },
  {
    info: { role: "assistant" },
    parts: [
      { type: "tool", tool: "write", state: { status: "completed" } },
      { type: "text", text: "Done." },
    ],
  },
];

const WAKE_ECHO = {
  info: { role: "user" },
  parts: [{ type: "text", text: CONTINUATION_PROMPT }],
};

const RAW_AGENTS = { agent: { dolphin: { mode: "primary" } } };
const CONTINUATION_PROFILE = {
  agents: ["dolphin"],
  skills: [],
  hooks: ["todo-continuation"],
  tools: [],
  commands: [],
};

function zooConfig(maxWakes = 3, hooks = ["todo-continuation"]) {
  return {
    mode: { poly: { ...CONTINUATION_PROFILE, hooks } },
    continuation: { max_wakes: maxWakes },
  };
}

type PromptCall = {
  path: { id: string };
  body: {
    agent?: string;
    messageID?: string;
    parts: Array<{ type: string; text: string }>;
  };
};

function makeClient(
  opts: {
    todos?: Array<Record<string, unknown>>;
    messages?: Array<Record<string, unknown>>;
    onMessages?: () => Promise<unknown>;
    onPrompt?: (input: PromptCall) => Promise<unknown>;
  } = {},
) {
  const calls: PromptCall[] = [];
  let transcript = opts.messages ?? WORKED_TURN;
  const client = {
    config: { get: async () => ({ data: RAW_AGENTS }) },
    session: {
      todo: async () => ({ data: opts.todos ?? ACTIVE_TODOS }),
      messages: opts.onMessages ?? (async () => ({ data: transcript })),
      promptAsync: async (input: PromptCall) => {
        calls.push(input);
        return opts.onPrompt ? opts.onPrompt(input) : {};
      },
    },
  };
  return {
    client,
    calls,
    setTranscript: (messages: Array<Record<string, unknown>>) => {
      transcript = messages;
    },
  };
}

async function bindAgent(
  plugin: Record<string, any>,
  agent: string,
  sessionID = "s1",
): Promise<void> {
  await plugin.event({
    event: {
      type: "message.updated",
      properties: { info: { agent, sessionID } },
    },
  });
}

async function idle(
  plugin: Record<string, any>,
  sessionID = "s1",
): Promise<void> {
  await plugin.event({
    event: { type: "session.idle", properties: { sessionID } },
  });
}

function loggedEvent(event: string): boolean {
  return _getBufferForTesting().some((entry) => entry.event === event);
}

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
});

describe("session.idle — host gates and settle-cause classification", () => {
  it("wakes orchestrator with reminder text and skips non-orchestrator or disabled hook", async () => {
    const { client, calls } = makeClient();
    const plugin = await buildPlugin({ client }, zooConfig(), RAW_AGENTS);
    await bindAgent(plugin, "dolphin");
    await idle(plugin);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path.id, "s1");
    assert.equal(calls[0].body.agent, "dolphin");
    assert.ok(calls[0].body.parts[0].text.startsWith(CONTINUATION_PROMPT));
    assert.ok(calls[0].body.parts[0].text.includes("Wire source"));

    const sub = makeClient();
    const p2 = await buildPlugin(
      { client: sub.client },
      zooConfig(),
      RAW_AGENTS,
    );
    await bindAgent(p2, "beaver");
    await idle(p2);
    assert.equal(sub.calls.length, 0);

    const noHook = makeClient();
    const p3 = await buildPlugin(
      { client: noHook.client },
      zooConfig(3, []),
      RAW_AGENTS,
    );
    await bindAgent(p3, "dolphin");
    await idle(p3);
    assert.equal(noHook.calls.length, 0);
  });

  for (const continuation of [
    undefined,
    {},
    { max_wakes: 0 },
    { max_wakes: "3" },
  ]) {
    it(`stays inert for invalid continuation=${JSON.stringify(continuation)}`, async () => {
      const { client, calls } = makeClient();
      const plugin = await buildPlugin(
        { client },
        {
          mode: { poly: CONTINUATION_PROFILE },
          ...(continuation === undefined ? {} : { continuation }),
        },
        RAW_AGENTS,
      );
      await bindAgent(plugin, "dolphin");
      await idle(plugin);
      assert.equal(calls.length, 0);
    });
  }

  for (const [label, status, expectedCalls] of [
    ["pending question silences", "pending", 0],
    ["completed question wakes", "completed", 1],
  ] as const) {
    it(`awaiting-input classification: ${label}`, async () => {
      const { client, calls } = makeClient({
        messages: [
          {
            info: { role: "assistant" },
            parts: [
              { type: "tool", tool: "question", state: { status } },
              ...(status === "completed"
                ? [
                    {
                      type: "tool",
                      tool: "write",
                      state: { status: "completed" },
                    },
                  ]
                : []),
            ],
          },
        ],
      });
      const plugin = await buildPlugin({ client }, zooConfig(), RAW_AGENTS);
      await bindAgent(plugin, "dolphin");
      await idle(plugin);
      assert.equal(calls.length, expectedCalls);
    });
  }

  it("silences aborted session.error, AbortError assistant message, and transcript read errors", async () => {
    const e1 = makeClient();
    const p1 = await buildPlugin(
      { client: e1.client },
      zooConfig(),
      RAW_AGENTS,
    );
    await bindAgent(p1, "dolphin");
    await p1.event({
      event: {
        type: "session.error",
        properties: { sessionID: "s1", error: { name: "MessageAbortedError" } },
      },
    });
    await idle(p1);
    assert.equal(e1.calls.length, 0);

    const e2 = makeClient({
      messages: [
        {
          info: { role: "assistant", error: { name: "AbortError" } },
          parts: [],
        },
      ],
    });
    const p2 = await buildPlugin(
      { client: e2.client },
      zooConfig(),
      RAW_AGENTS,
    );
    await bindAgent(p2, "dolphin");
    await idle(p2);
    assert.equal(e2.calls.length, 0);

    const e3 = makeClient({
      onMessages: async () => {
        throw new Error("boom");
      },
    });
    const p3 = await buildPlugin(
      { client: e3.client },
      zooConfig(),
      RAW_AGENTS,
    );
    await bindAgent(p3, "dolphin");
    await idle(p3);
    assert.equal(e3.calls.length, 0);
  });

  it("logs wake_inject_failed when host rejects promptAsync", async () => {
    const { client, calls } = makeClient({
      onPrompt: async () => {
        throw new Error("boom");
      },
    });
    const plugin = await buildPlugin({ client }, zooConfig(), RAW_AGENTS);
    await bindAgent(plugin, "dolphin");
    await idle(plugin);
    assert.equal(calls.length, 1);
    assert.equal(loggedEvent("wake_inject_failed"), true);
  });
});

describe("session.idle — echo filtering, progress lock, and budget reset", () => {
  async function feedUserMessage(
    plugin: Record<string, any>,
    messageID: string | undefined,
  ): Promise<void> {
    await plugin.event({
      event: {
        type: "message.updated",
        properties: {
          info: {
            id: messageID,
            role: "user",
            sessionID: "s1",
            agent: "dolphin",
          },
        },
      },
    });
  }

  it("ignores wake echo messageID and resets budget + lock only on real user message", async () => {
    const { client, calls, setTranscript } = makeClient();
    const plugin = await buildPlugin({ client }, zooConfig(1), RAW_AGENTS);
    await bindAgent(plugin, "dolphin");

    await idle(plugin);
    assert.equal(calls.length, 1);
    const echoID = calls[0].body.messageID;
    assert.ok(echoID);

    await feedUserMessage(plugin, echoID);
    setTranscript([
      ...WORKED_TURN,
      WAKE_ECHO,
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "All done." }],
      },
    ]);
    await idle(plugin);
    assert.equal(calls.length, 1);

    await feedUserMessage(plugin, "msg_user_real");
    setTranscript([
      { info: { role: "user" }, parts: [{ type: "text", text: "keep going" }] },
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "Nothing left." }],
      },
    ]);
    await idle(plugin);
    assert.equal(calls.length, 2);
  });

  it("releases awaiting-progress lock on read-only tool call without double-spending budget", async () => {
    const { client, calls, setTranscript } = makeClient();
    const plugin = await buildPlugin({ client }, zooConfig(2), RAW_AGENTS);
    await bindAgent(plugin, "dolphin");

    await idle(plugin);
    await feedUserMessage(plugin, calls[0].body.messageID);

    setTranscript([
      ...WORKED_TURN,
      WAKE_ECHO,
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "Complete." }],
      },
    ]);
    await idle(plugin);
    assert.equal(calls.length, 1);

    setTranscript([
      ...WORKED_TURN,
      WAKE_ECHO,
      {
        info: { role: "assistant" },
        parts: [
          { type: "tool", tool: "read", state: { status: "completed" } },
          { type: "text", text: "Checked." },
        ],
      },
    ]);
    await idle(plugin);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].body.parts[0].text.startsWith(CONTINUATION_PROMPT));
  });
});

function autoDebugZooConfig(maxWakes = 3) {
  return {
    mode: {
      poly: {
        agents: ["dolphin"],
        skills: [],
        hooks: ["auto-debug"],
        tools: [],
        commands: [],
      },
    },
    autodebug: { max_wakes: maxWakes },
  };
}

describe("session.idle — auto-debug end to end", () => {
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
    const { client, calls } = makeClient();
    const plugin = await buildPlugin(
      { client, directory: fixture.workspace },
      autoDebugZooConfig(maxWakes),
      RAW_AGENTS,
    );
    return { plugin, calls };
  }

  for (const [label, verifyCommand, expectedCalls] of [
    ["converges silently on exit 0", "exit 0", 0],
    ["wakes with re-run verdict on exit 1", "exit 1", 1],
    ["silences verify-error on exit 3", "exit 3", 0],
  ] as const) {
    it(label, async () => {
      const fixture = await createCaseFixture({ verifyCommand });
      try {
        const { plugin, calls } = await pluginFor(fixture);
        await bindAgent(plugin, "dolphin");
        await idle(plugin);
        assert.equal(calls.length, expectedCalls);
        if (expectedCalls > 0) {
          assert.equal(calls[0].body.agent, "dolphin");
          assert.ok(calls[0].body.parts[0].text.includes("判据重跑结果"));
          assert.ok(
            calls[0].body.parts[0].text.includes(
              ".zoo/debug/CASE-1/summary.md",
            ),
          );
        }
      } finally {
        fixture.dispose();
      }
    });
  }

  it("stops waking once auto-debug budget is spent and honors abort interlock", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
    try {
      const { plugin, calls } = await pluginFor(fixture, 1);
      await bindAgent(plugin, "dolphin");
      await idle(plugin);
      assert.equal(calls.length, 1);
      await idle(plugin);
      assert.equal(calls.length, 1);

      const aborted = await pluginFor(fixture);
      await bindAgent(aborted.plugin, "dolphin");
      await aborted.plugin.event({
        event: {
          type: "session.error",
          properties: {
            sessionID: "s1",
            error: { name: "MessageAbortedError" },
          },
        },
      });
      await idle(aborted.plugin);
      assert.equal(aborted.calls.length, 0);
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

describe("session.idle — settle cancellation", () => {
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
          const { client, calls } = makeClient();
          const plugin = await buildPlugin(
            { client, directory: workspace },
            autoDebugZooConfig(),
            RAW_AGENTS,
          );
          await bindAgent(plugin, "dolphin");

          const settling = idle(plugin);
          await waitForFile(join(binDir, "started"));

          let stopped = false;
          const stopping = plugin
            .event({
              event: {
                type: "session.deleted",
                properties: { info: { id: "s1" } },
              },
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
      const { client, calls } = makeClient({
        onPrompt: async () => {
          entered.resolve();
          await gate.promise;
          return {};
        },
      });
      const plugin = await buildPlugin({ client }, zooConfig(1), RAW_AGENTS);
      await bindAgent(plugin, "dolphin");

      const settling = idle(plugin);
      await entered.promise;

      let stopped = false;
      const stopping = plugin
        .event({
          event: {
            type: "session.deleted",
            properties: { info: { id: "s1" } },
          },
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
    });
  }
});
