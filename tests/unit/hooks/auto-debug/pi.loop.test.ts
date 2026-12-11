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
import {
  _resetPiProcessStateForTesting,
  createPiProcessState,
} from "../../../../src/adapters/pi/process.js";
import type { PiBoundaryResult } from "../../../../src/adapters/pi/types.js";
import { CONTINUATION_PROMPT } from "../../../../src/hooks/todo-continuation/decide.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";
import {
  type CaseFixture,
  createCaseFixture,
  requireZdebugBinary,
} from "../../../testkits/auto-debug.js";
import {
  mockApi,
  piScope,
  startPi,
  startPiRuntime,
} from "../../../testkits/pi-wiring.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

afterEach(() => {
  _resetForTesting();
  _resetPiProcessStateForTesting();
});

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

function runEnded(messages: unknown[]) {
  return { type: "agent_end", messages };
}

const TOOL_CALL = {
  type: "toolCall",
  id: "call-bash",
  name: "bash",
  arguments: {},
};
const RUN_ENDED = runEnded([
  { role: "assistant", stopReason: "stop", content: [TOOL_CALL] },
]);
const TEXT_ONLY_RUN = runEnded([
  { role: "user", content: "continue" },
  {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "Done." }],
  },
]);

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

const PROFILE = {
  agents: ["dolphin"],
  skills: [],
  hooks: ["todo-continuation"],
  tools: [],
  commands: [],
};

const RAW_AGENTS = {
  mode: "poly",
  profile: PROFILE,
  agents: { dolphin: { mode: "primary" } },
};

const RUNTIME = {
  continuation: { max_wakes: 3 },
};

const RUNTIME_LIMIT_1 = { continuation: { max_wakes: 1 } };
const RUNTIME_LIMIT_2 = { continuation: { max_wakes: 2 } };

describe("startPi — host settle wiring and interlocks", () => {
  it("returns wake boundary entry with continue=true and preserves prior entries", async () => {
    const handlers = await startPi(
      piScope(RUNTIME, RAW_AGENTS),
      mockApi() as any,
    );
    assert.equal(handlers.hasSettledHandlers, true);

    const ctx = settleCtx("sess-1", ACTIVE_BRANCH);
    const result = await settle(handlers, RUN_ENDED, ctx);
    assert.equal(result.continue, true);
    const [entry] = wakes(result);
    assert.equal(entry.type, "custom_message");
    assert.equal(entry.customType, "zoo-loop-wake");
    assert.equal(entry.display, true);
    assert.ok(entry.content.startsWith(CONTINUATION_PROMPT));
    assert.ok(entry.content.includes("Wire source"));

    const prior = { type: "custom", customType: "other-ext", data: 1 };
    const chained = await handlers.beforeSettle(
      { type: "agent_before_settle", outcome: "completed", entries: [prior] },
      ctx,
    );
    assert.deepEqual(chained.entries?.[0], prior);
    assert.equal(wakes(chained).length, 2);
  });

  for (const [label, outcome, stopReason] of [
    ["aborted", "aborted", "aborted"],
    ["error", "error", "stop"],
  ] as const) {
    it(`stays silent on ${label} outcome`, async () => {
      const handlers = await startPi(
        piScope(RUNTIME, RAW_AGENTS),
        mockApi() as any,
      );
      const result = await settle(
        handlers,
        { type: "agent_end", messages: [{ role: "assistant", stopReason }] },
        settleCtx(`sess-${label}`, ACTIVE_BRANCH),
        outcome,
      );
      assert.equal(wakes(result).length, 0);
    });
  }

  it("stays silent for unidentifiable session or stale ctx without logging settle_failed", async () => {
    const handlers = await startPi(
      piScope(RUNTIME, RAW_AGENTS),
      mockApi() as any,
    );
    const emptyId = await settle(
      handlers,
      RUN_ENDED,
      settleCtx("", ACTIVE_BRANCH),
    );
    assert.equal(wakes(emptyId).length, 0);

    const staleCtx = {
      get sessionManager(): never {
        throw new Error("stale ctx");
      },
    };
    assert.equal(wakes(await settle(handlers, RUN_ENDED, staleCtx)).length, 0);
    assert.deepEqual(
      _getBufferForTesting().filter((e) => e.event === "settle_failed"),
      [],
    );
  });

  it("tracks uiPromptStart per session and resets stale depth on sessionStart without resetting budget", async () => {
    const handlers = await startPi(
      piScope(RUNTIME_LIMIT_1, RAW_AGENTS),
      mockApi() as any,
    );
    const prompting = settleCtx("sess-a", ACTIVE_BRANCH);
    const idle = settleCtx("sess-b", ACTIVE_BRANCH);

    await handlers.agentEnd(RUN_ENDED, prompting);
    await handlers.agentEnd(RUN_ENDED, idle);
    await handlers.uiPromptStart({ type: "ui_prompt_start" }, prompting);

    assert.equal(
      wakes(
        await handlers.beforeSettle(
          { type: "agent_before_settle", outcome: "completed" },
          idle,
        ),
      ).length,
      1,
    );
    assert.equal(
      wakes(
        await handlers.beforeSettle(
          { type: "agent_before_settle", outcome: "completed" },
          prompting,
        ),
      ).length,
      0,
    );

    await handlers.sessionStart({ type: "session_start" }, prompting);
    assert.equal(wakes(await settle(handlers, RUN_ENDED, prompting)).length, 1);

    await handlers.sessionStart({ type: "session_start" }, prompting);
    assert.equal(wakes(await settle(handlers, RUN_ENDED, prompting)).length, 0);
  });

  it("resets budget and lock on user messageType, but keeps budget spent on custom", async () => {
    const handlers = await startPi(
      piScope(RUNTIME_LIMIT_1, RAW_AGENTS),
      mockApi() as any,
    );
    const c = settleCtx("sess-turn", ACTIVE_BRANCH);

    assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 1);
    assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 0);

    await handlers.beforeAgentStart(
      { messageType: "custom", systemPrompt: "base" },
      c,
    );
    assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 0);

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      c,
    );
    assert.equal(wakes(await settle(handlers, TEXT_ONLY_RUN, c)).length, 1);
  });

  it("scopes activity after last user boundary and drives awaiting-progress lock", async () => {
    const handlers = await startPi(
      piScope(RUNTIME_LIMIT_2, RAW_AGENTS),
      mockApi() as any,
    );
    const c = settleCtx("sess-activity", ACTIVE_BRANCH);

    assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 1);
    const textTailAfterWork = runEnded([
      { role: "user", content: "do work" },
      { role: "assistant", stopReason: "stop", content: [TOOL_CALL] },
      { role: "user", content: "anything left?" },
      {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Complete." }],
      },
    ]);
    assert.equal(wakes(await settle(handlers, textTailAfterWork, c)).length, 0);

    const readTurn = runEnded([
      { role: "user", content: "continue" },
      {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "toolCall", id: "c2", name: "read", arguments: {} }],
      },
    ]);
    assert.equal(wakes(await settle(handlers, readTurn, c)).length, 1);
  });

  for (const [label, runtime, raw] of [
    [
      "no settled hooks",
      RUNTIME,
      { ...RAW_AGENTS, profile: { ...PROFILE, hooks: [] } },
    ],
    ["missing continuation config", {}, RAW_AGENTS],
  ] as const) {
    it(`is inert when ${label}`, async () => {
      const handlers = await startPi(piScope(runtime, raw), mockApi() as any);
      assert.equal(handlers.hasSettledHandlers, false);
      const c = settleCtx("sess-off", ACTIVE_BRANCH);
      await handlers.beforeAgentStart(
        { messageType: "user", systemPrompt: "base" },
        c,
      );
      await handlers.sessionStart({ type: "session_start" }, c);
      assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 0);
    });
  }

  it("releases scope on sessionShutdown and skips judge in subagent runtime", async () => {
    const main = await startPi(piScope(RUNTIME, RAW_AGENTS), mockApi() as any);
    const c = settleCtx("sess-shutdown", ACTIVE_BRANCH);
    assert.equal(wakes(await settle(main, RUN_ENDED, c)).length, 1);
    await main.sessionShutdown({ type: "session_shutdown", reason: "quit" });
    assert.deepEqual(await settle(main, RUN_ENDED, c), {});

    const child = (
      await startPiRuntime(
        piScope(RUNTIME, RAW_AGENTS),
        mockApi() as any,
        undefined,
        createPiProcessState(),
        { kind: "subagent", agent: "lynx" },
      )
    ).publication;
    assert.equal(child.hasSettledHandlers, true);
    assert.deepEqual(
      await settle(child, RUN_ENDED, settleCtx("sess-sub", ACTIVE_BRANCH)),
      {},
    );
  });
});

function autoDebugRuntime(maxWakes = 3) {
  return {
    autodebug: { max_wakes: maxWakes },
  };
}

function autoDebugRaw() {
  return {
    mode: "poly",
    profile: {
      agents: ["dolphin"],
      skills: [],
      hooks: ["auto-debug"],
      tools: [],
      commands: [],
    },
    agents: RAW_AGENTS.agents,
  };
}

describe("startPi — auto-debug end to end", () => {
  let origPath: string | undefined;

  before(() => {
    origPath = process.env.PATH;
    process.env.PATH = `${dirname(requireZdebugBinary())}:${origPath ?? ""}`;
  });

  after(() => {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
  });

  async function handlersFor(fixture: CaseFixture, maxWakes = 3) {
    return startPi(
      piScope(autoDebugRuntime(maxWakes), autoDebugRaw()),
      mockApi() as any,
      { directory: fixture.workspace },
    );
  }

  for (const [label, verifyCommand, expectedWakes] of [
    ["converges silently on exit 0", "exit 0", 0],
    ["wakes with re-run verdict on exit 1", "exit 1", 1],
    ["silences verify-error on exit 3", "exit 3", 0],
  ] as const) {
    it(label, async () => {
      const fixture = await createCaseFixture({ verifyCommand });
      try {
        const handlers = await handlersFor(fixture);
        const result = await settle(handlers, RUN_ENDED, settleCtx("ad-e2e"));
        const entries = wakes(result);
        assert.equal(entries.length, expectedWakes);
        if (expectedWakes > 0) {
          assert.equal(entries[0].customType, "zoo-loop-wake");
          assert.ok(entries[0].content.includes("判据重跑结果"));
          assert.ok(
            entries[0].content.includes(".zoo/debug/CASE-1/summary.md"),
          );
          assert.equal(result.continue, true);
        }
      } finally {
        fixture.dispose();
      }
    });
  }

  it("stops waking once auto-debug budget is spent and honors abort interlock", async () => {
    const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
    try {
      const handlers = await handlersFor(fixture, 1);
      const c = settleCtx("ad-budget");
      assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 1);
      assert.equal(wakes(await settle(handlers, RUN_ENDED, c)).length, 0);

      const aborted = await settle(
        handlers,
        {
          type: "agent_end",
          messages: [{ role: "assistant", stopReason: "aborted" }],
        },
        settleCtx("ad-aborted"),
        "aborted",
      );
      assert.equal(wakes(aborted).length, 0);
    } finally {
      fixture.dispose();
    }
  });
});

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
  const binDir = makeTmpDir("zoo-pi-fake-zdebug");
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

describe("startPi — settle cancellation", () => {
  it("commits no entry when sessionShutdown cancels mid-strategy", async () => {
    const workspace = makeTmpDir("zoo-pi-loop-cancel");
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
          const handlers = await startPi(
            piScope(autoDebugRuntime(), autoDebugRaw()),
            mockApi() as any,
            { directory: workspace },
          );
          const ctx = settleCtx("ad-cancel");
          const settling = settle(handlers, RUN_ENDED, ctx);
          await waitForFile(join(binDir, "started"));

          let stopped = false;
          const stopping = handlers
            .sessionShutdown(
              { type: "session_shutdown", reason: "quit" },
              ctx as any,
            )
            .then(() => {
              stopped = true;
            });
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(stopped, false);

          writeFileSync(join(binDir, "release"), "1");
          const boundary = await settling;
          await stopping;

          const calls = readFileSync(join(binDir, "calls.log"), "utf8")
            .trim()
            .split("\n");
          assert.deepEqual(wakes(boundary), []);
          assert.equal(calls.length, 1);
        },
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("commits the wake of a settle nothing cancelled", async () => {
    const workspace = makeTmpDir("zoo-pi-loop-commit");
    mkdirSync(join(workspace, ".zoo", "debug", "CASE-1"), { recursive: true });
    try {
      await withFakeZdebug(
        `
const args = process.argv.slice(2);
const out = args[1] === "status"
  ? ${JSON.stringify(OPEN_CASE_REPORT)}
  : { ok: true, result: { attempt_id: "AT-002", exit_code: 1 } };
process.stdout.write(JSON.stringify(out));
`,
        async () => {
          const handlers = await startPi(
            piScope(autoDebugRuntime(), autoDebugRaw()),
            mockApi() as any,
            { directory: workspace },
          );
          const boundary = await settle(
            handlers,
            RUN_ENDED,
            settleCtx("ad-commit"),
          );
          assert.equal(wakes(boundary).length, 1);
        },
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
