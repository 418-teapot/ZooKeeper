import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createPiQuestionChannel } from "../../../../src/adapters/pi/ask-form.js";
import type { PiSessionWorkRunner } from "../../../../src/adapters/pi/lifecycle-wiring.js";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../../src/adapters/pi/process.js";
import { buildPiToolExecute } from "../../../../src/adapters/pi/wire.js";
import { project } from "../../../../src/core/context/lens.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import type { WorkPermit } from "../../../../src/core/lifecycle/index.js";
import type { SubagentDriver } from "../../../../src/core/subagent/driver.js";
import type {
  ToolCallContext,
  ToolContribution,
} from "../../../../src/core/unit.js";
import { formHarness } from "../../../testkits/ask-form.js";
import {
  MODES_RAW,
  mockApi,
  POLY_PROFILE,
  POLY_RUNTIME,
  piScope,
  renderZooWidget,
  resetPiTestState,
  SESSION_CTX,
  startPi,
} from "../../../testkits/pi-wiring.js";
import { cleanupPlanDir, writePlanFile } from "../../../testkits/plans.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

let piProcess: PiProcessState = createPiProcessState();

beforeEach(() => {
  piProcess = createPiProcessState();
});

afterEach(resetPiTestState);

const startInstance = (
  scope: Parameters<typeof startPi>[0],
  pi?: unknown,
  overrides?: Parameters<typeof startPi>[2],
) => startPi(scope, pi, overrides, piProcess);

const polyScope = (
  profile: Partial<typeof POLY_PROFILE>,
  raw: Record<string, unknown> = MODES_RAW,
  extraRuntime: Record<string, unknown> = {},
) =>
  piScope(
    {
      ...POLY_RUNTIME,
      ...extraRuntime,
    },
    {
      ...raw,
      mode: "poly",
      profile: { ...POLY_PROFILE, ...profile },
    },
  );

const sidCtx = (id: string) => ({ sessionManager: { getSessionId: () => id } });

const START = { type: "session_start", reason: "startup" };
const RESUME = { type: "session_start", reason: "resume" };
const BEFORE_AGENT = { messageType: "user", systemPrompt: "base" } as const;
const SHUTDOWN = { type: "session_shutdown", reason: "quit" };

const startCtx = (sessionID: string, parentSession?: string) => ({
  sessionManager: {
    getSessionId: () => sessionID,
    getHeader: () => ({ parentSession }),
  },
});

const findTool = (api: ReturnType<typeof mockApi>, name: string) =>
  api.tools.find((t: any) => t.name === name) as any;

const invokeCmd = async (
  api: ReturnType<typeof mockApi>,
  name: string,
  ctx: unknown,
  args = "",
) => {
  const cmd = api.commands.find((c) => c.name === name);
  assert.ok(cmd && typeof cmd.handler === "function", `${name} registered`);
  await (cmd.handler as (a: string, c: unknown) => Promise<void>)(args, ctx);
};

const switchCtx = (setWidget: (k: string, c: unknown) => void = () => {}) => ({
  ...sidCtx("sess-switch"),
  ui: { notify: () => {}, setWidget },
  async newSession(opts?: {
    withSession?: (c: unknown) => void | Promise<void>;
  }) {
    await opts?.withSession?.({ ui: { setWidget }, ...sidCtx("sess-new") });
    return { cancelled: false };
  },
});

const askCtx = (tui: boolean, id = "sess-ask") =>
  tui
    ? { ...sidCtx(id), mode: "tui", ui: { custom: () => {} } }
    : { ...sidCtx(id), mode: "print" };

describe("startPi — registerTool wiring", () => {
  it("registers tools with object schemas, appends nothing, and binds subagent card renderers", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_RUNTIME, MODES_RAW), api as any);
    assert.deepEqual(api.tools.map((t: any) => t.name).sort(), [
      "compress",
      "decompress",
    ]);
    assert.equal(api.appendedEntries.length, 0);

    const compress = findTool(api, "compress");
    assert.equal(compress.label, "compress");
    assert.equal(compress.parameters.type, "object");
    assert.deepEqual(compress.parameters.required, ["ranges"]);
    assert.ok(compress.parameters.properties.ranges);

    const subApi = mockApi();
    await startInstance(
      polyScope({ tools: ["compress", "decompress", "subagent"] }),
      subApi as any,
    );
    assert.deepEqual(subApi.tools.map((t: any) => t.name).sort(), [
      "compress",
      "decompress",
      "subagent",
    ]);
    const sub = findTool(subApi, "subagent");
    assert.equal(typeof sub.execute, "function");
    assert.equal(typeof sub.renderCall, "function");
    assert.equal(typeof sub.renderResult, "function");
    for (const name of ["compress", "decompress"]) {
      assert.equal(findTool(subApi, name).renderCall, undefined);
      assert.equal(findTool(subApi, name).renderResult, undefined);
    }
  });

  it("propagates execute errors, merges terminal details, and forwards signal/repaint", async () => {
    const api = mockApi();
    await startInstance(
      polyScope({
        tools: ["decompress"],
        hooks: POLY_PROFILE.hooks.filter((h) => h !== "context-pruning"),
      }),
      api as any,
    );
    await assert.rejects(
      () =>
        findTool(api, "decompress").execute(
          "call-1",
          {},
          undefined,
          undefined,
          sidCtx("sess-decompress"),
        ),
      /blockId/,
    );

    piProcess.runs.start({
      id: "call-ask",
      agent: "beaver",
      parentSession: "sess-1",
    });
    piProcess.runs.update("call-ask", { sessionPath: "/tmp/ask-run.jsonl" });
    const askApi = mockApi();
    await startInstance(polyScope({ tools: ["ask"] }), askApi as any);
    const askRes = await findTool(askApi, "ask").execute(
      "call-ask",
      { questions: [{ question: "One?", options: [{ label: "A1" }] }] },
      undefined,
      undefined,
      { ...sidCtx("sess-ask"), mode: "print" },
    );
    assert.equal(askRes.details?.sessionPath, "/tmp/ask-run.jsonl");
    assert.ok(Array.isArray(askRes.details?.questions));

    const subApi = mockApi();
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({ done: false });
        return { kind: "ok", text: "done" };
      },
    };
    await startInstance(
      polyScope({ tools: ["subagent"], hooks: [] }),
      subApi as any,
      { subagentDriver: driver },
    );
    const partials: unknown[] = [];
    const wrapped = await findTool(subApi, "subagent").execute(
      "call-1",
      { agent: "beaver", description: "实现任务", prompt: "t" },
      new AbortController().signal,
      (p: unknown) => partials.push(p),
      { ...sidCtx("sess-1"), model: { provider: "Dummy", id: "dummy-small" } },
    );
    assert.ok(wrapped.content?.some((p: any) => p.type === "text"));
    assert.deepEqual(partials, [{ content: [] }]);
  });
});

describe("startPi — registerCommand wiring", () => {
  it("registers composed commands with description/handler, and none when empty or null", async () => {
    const full = mockApi();
    await startInstance(piScope(POLY_RUNTIME, MODES_RAW), full as any);
    assert.deepEqual(full.commands.map((c) => c.name).sort(), [
      "dolphin",
      "go",
      "mola",
    ]);
    const go = full.commands.find((c) => c.name === "go");
    assert.equal(go?.description, "Approve plan and handoff to execution");
    assert.equal(typeof go?.handler, "function");

    const nullApi = mockApi();
    await startInstance(piScope({}), nullApi as any);
    assert.deepEqual(nullApi.commands, []);

    const emptyApi = mockApi();
    await startInstance(polyScope({ commands: [] }), emptyApi as any);
    assert.deepEqual(emptyApi.commands, []);
  });

  it("routes command notices and command errors through zoo-notice entries", async () => {
    const noticeApi = mockApi();
    await startInstance(
      polyScope({ commands: ["debug"] }, MODES_RAW, {
        autodebug: { max_wakes: 3 },
      }),
      noticeApi as any,
    );
    await invokeCmd(noticeApi, "debug", sidCtx("sess-notice"));
    const notice = noticeApi.appendedEntries.find(
      (e) => e.customType === "zoo-notice",
    );
    assert.ok(String((notice?.data as any)?.content).includes("用法"));

    const errApi = mockApi();
    await startInstance(piScope(POLY_RUNTIME, MODES_RAW), errApi as any, {
      directory: makeTmpDir("zoo-pi-go-failure"),
    });
    await invokeCmd(errApi, "go", sidCtx("sess-go-failure"));
    const errNotice = errApi.appendedEntries.find(
      (e) => e.customType === "zoo-notice",
    );
    assert.ok(
      String((errNotice?.data as any)?.content).includes(
        'No plan with status "planning-done" found',
      ),
    );
  });

  it("/go hands the plan off without waiting at shutdown, and /view appends zoo-view", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-go-handoff");
    writePlanFile(
      dir,
      "demo-plan.md",
      { status: "planning-done", slug: "demo-plan" },
      "body",
    );
    const sessions: any[] = [];
    let settledDuringReplace = false;
    try {
      const handlers = await startInstance(
        piScope(POLY_RUNTIME, MODES_RAW),
        api as any,
        { directory: dir },
      );
      piProcess.sessionAgents.bind("sess-go", "mola");
      const ctx = sidCtx("sess-go");
      await invokeCmd(api, "go", {
        ...ctx,
        newSession: async (options: any) => {
          sessions.push(options);
          let settled = false;
          const stopped = handlers
            .sessionShutdown({ type: "session_shutdown", reason: "new" }, ctx)
            .then(() => {
              settled = true;
            });
          await new Promise((r) => setTimeout(r, 0));
          settledDuringReplace = settled;
          await options?.withSession?.({ sendUserMessage: async () => {} });
          await stopped;
          return { cancelled: false };
        },
      });
      assert.equal(settledDuringReplace, true);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].parentSession, "sess-go");
      assert.equal(piProcess.sessionAgents.resolve("sess-go"), "dolphin");
      assert.equal(
        piProcess.switchOps.claim("sess-dolphin", {
          reason: "new",
          parentSession: "sess-go",
        }),
        "dolphin",
      );
      assert.ok(
        fs
          .readFileSync(join(dir, ".zoo/plans/demo-plan.md"), "utf-8")
          .includes("status: executing"),
      );
    } finally {
      cleanupPlanDir(dir);
    }

    const viewApi = mockApi();
    const runtime = createContextRuntime();
    await startInstance(polyScope({ commands: ["view"] }), viewApi as any, {
      contextRuntime: runtime,
    });
    assert.equal(runtime.roundView("sess-view"), undefined);
    await invokeCmd(viewApi, "view", {
      sessionManager: {
        getSessionId: () => "sess-view",
        buildSessionProjection: () => ({
          messages: [{ role: "user", content: "看一下目录" }],
        }),
      },
    });
    const entry = viewApi.appendedEntries.find(
      (e) => e.customType === "zoo-view",
    );
    assert.deepEqual((entry?.data as any)?.lines, [
      "4 tokens  user: │ [m1] 看一下目录",
    ]);
  });

  it("always registers zoo-notice and zoo-view entry renderers across profiles", async () => {
    for (const scope of [
      piScope(POLY_RUNTIME, MODES_RAW),
      polyScope({ commands: [] }),
      polyScope({ commands: ["go"] }),
      piScope({}),
    ]) {
      const api = mockApi();
      await startInstance(scope, api as any);
      for (const type of ["zoo-notice", "zoo-view"]) {
        const renderer = api.renderers.find((r) => r.customType === type);
        assert.equal(typeof renderer?.renderer, "function", type);
      }
    }
  });
});

describe("startPi — primary-switch command wiring", () => {
  it("registers /<agent> per primary, trims tools, nudges widget, and filters skills", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit", "bash");
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, {
        ...MODES_RAW,
        agents: {
          dolphin: {
            mode: "primary",
            permissions: {
              deny: ["fetch", "websearch"],
              skills: { "*": "deny", "git-commit": "allow" },
              rules: [{ action: "shell", resource: "rm *", effect: "ask" }],
            },
          },
          mola: { mode: "primary" },
        },
      }),
      api as any,
    );
    assert.deepEqual(
      api.commands
        .map((c) => c.name)
        .filter((n) => ["dolphin", "mola"].includes(n))
        .sort(),
      ["dolphin", "mola"],
    );

    piProcess.sessionAgents.bind("sess-switch", "mola");
    await invokeCmd(api, "dolphin", switchCtx());

    const calls: Array<[string, unknown]> = [];
    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      {
        ...startCtx("sess-new", "sess-switch"),
        ui: {
          notify: () => {},
          setWidget: (k: string, c: unknown) => calls.push([k, c]),
        },
      },
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "dolphin");
    const { lines, dispose } = renderZooWidget(calls);
    assert.ok(lines[0].includes("dolphin") && !lines[0].includes("mola"));
    dispose();

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      sidCtx("sess-new"),
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
    const resources = await handlers.resourcesDiscover(
      undefined,
      sidCtx("sess-new"),
    );
    assert.deepEqual(
      resources?.skillPaths.map((p) => p.split("/").pop()),
      ["git-commit"],
    );

    const noRoles = mockApi();
    await startInstance(
      piScope(POLY_RUNTIME, {
        mode: MODES_RAW.mode,
        profile: MODES_RAW.profile,
      }),
      noRoles as any,
    );
    assert.deepEqual(noRoles.commands, []);
  });

  it("applies ask visibility and ask: deny on the deferred switch trim", async () => {
    for (const denyAsk of [false, true]) {
      piProcess = createPiProcessState();
      const api = mockApi();
      const writes: string[][] = [];
      const set = api.setActiveTools.bind(api);
      api.setActiveTools = (names: string[]) => {
        writes.push([...names]);
        set(names);
      };
      const drains: Array<{ sessionID: string; tools: string[] | undefined }> =
        [];
      const origDrain = piProcess.switchOps.drain.bind(piProcess.switchOps);
      piProcess.switchOps.drain = (sessionID) => {
        const tools = origDrain(sessionID);
        drains.push({ sessionID, tools });
        return tools;
      };
      api.activeTools.push("bash", "edit", "ask");
      const handlers = await startInstance(
        polyScope(
          { tools: ["compress", "ask"] },
          denyAsk
            ? {
                ...MODES_RAW,
                agents: {
                  ...MODES_RAW.agents,
                  dolphin: {
                    mode: "primary",
                    permissions: { deny: ["ask"] },
                  },
                },
              }
            : MODES_RAW,
        ),
        api as any,
      );
      piProcess.sessionAgents.bind("sess-switch", "mola");
      await invokeCmd(api, "dolphin", switchCtx());
      await handlers.sessionStart(
        { type: "session_start", reason: "new" },
        {
          ...startCtx("sess-new", "sess-switch"),
          mode: "tui",
          ui: { custom() {} },
        },
      );
      assert.deepEqual(writes, denyAsk ? [["bash", "edit"]] : []);

      await handlers.beforeAgentStart(
        { messageType: "user", systemPrompt: "base" },
        askCtx(denyAsk, "sess-new"),
      );
      assert.deepEqual(drains, [
        {
          sessionID: "sess-new",
          tools: denyAsk ? ["bash", "edit"] : ["bash", "edit", "ask"],
        },
      ]);
      assert.deepEqual(api.activeTools, ["bash", "edit"]);
      assert.deepEqual(writes, [["bash", "edit"]]);
    }
  });
});

describe("buildPiToolExecute — tool admission", () => {
  const fakePermit = (): WorkPermit => {
    const controller = new AbortController();
    return {
      sessionID: "sess-tool",
      signal: controller.signal,
      isActive: () => !controller.signal.aborted,
    };
  };

  const recordingTool = (calls: {
    call: ToolCallContext[];
    args: unknown[];
  }): ToolContribution => ({
    name: "probe",
    description: "probe",
    execute: async (args, call) => {
      calls.args.push(args);
      calls.call.push(call);
      return { text: "ok" };
    },
  });

  it("runs under permit, forwards channel/callID/repaint, and omits empty callID", async () => {
    const calls = { call: [] as ToolCallContext[], args: [] as unknown[] };
    const published: Array<[string, unknown]> = [];
    const permit = fakePermit();
    const run: PiSessionWorkRunner = {
      runSession: async (_ctx, work) => work(permit, {}),
    };
    const partials: unknown[] = [];
    const ctx = { ...sidCtx("sess-tool"), mode: "tui", ui: formHarness() };

    const result = await buildPiToolExecute(
      recordingTool(calls),
      run,
      (sid, c) => published.push([sid, c]),
      createPiQuestionChannel,
      piProcess.runs,
    )(
      "call-1",
      { a: 1 },
      new AbortController().signal,
      (p: unknown) => partials.push(p),
      ctx,
    );

    assert.deepEqual(published, [["sess-tool", ctx]]);
    assert.deepEqual(calls.args, [{ a: 1 }]);
    assert.equal(calls.call[0]?.permit, permit);
    assert.equal(calls.call[0]?.signal, permit.signal);
    assert.equal(calls.call[0]?.callID, "call-1");
    assert.ok(calls.call[0]?.questionChannel);
    calls.call[0]?.notifyChanged?.();
    assert.deepEqual(partials, [{ content: [] }]);
    assert.deepEqual(result, {
      content: [{ type: "text", text: "ok" }],
      details: {},
    });

    await buildPiToolExecute(
      recordingTool(calls),
      run,
      () => {},
      createPiQuestionChannel,
      piProcess.runs,
    )("", {}, undefined, undefined, ctx);
    assert.equal(calls.call[1]?.callID, undefined);
  });

  it("survives throwing repaint, merges terminal details, and skips refused calls", async () => {
    const run: PiSessionWorkRunner = {
      runSession: async (_ctx, work) => work(fakePermit(), {}),
    };
    piProcess.runs.start({
      id: "call-data",
      agent: "beaver",
      parentSession: "sess-tool",
    });
    piProcess.runs.update("call-data", { sessionPath: "/tmp/run.jsonl" });

    const res = await buildPiToolExecute(
      {
        name: "probe",
        description: "probe",
        execute: async (_args, call) => {
          call.notifyChanged?.();
          return {
            text: "ok",
            data: { questions: [], sessionPath: "/tmp/forged.jsonl" },
          };
        },
      },
      run,
      () => {},
      createPiQuestionChannel,
      piProcess.runs,
    )(
      "call-data",
      {},
      undefined,
      () => {
        throw new Error("ui exploded");
      },
      sidCtx("sess-tool"),
    );
    assert.deepEqual(res.details, {
      questions: [],
      sessionPath: "/tmp/run.jsonl",
    });

    const calls = { call: [] as ToolCallContext[], args: [] as unknown[] };
    const published: unknown[] = [];
    const refused = await buildPiToolExecute(
      recordingTool(calls),
      { runSession: async () => undefined },
      (c) => published.push(c),
      createPiQuestionChannel,
      piProcess.runs,
    )("call-1", {}, undefined, undefined, sidCtx("s"));
    assert.deepEqual(refused, { content: [], details: {} });
    assert.deepEqual(calls.args, []);
    assert.deepEqual(published, []);
  });
});

describe("startPi — tool and command admission", () => {
  it("refuses tools after stop or without session id, and isolates caller aborts", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      polyScope({
        tools: ["decompress"],
        hooks: POLY_PROFILE.hooks.filter((h) => h !== "context-pruning"),
      }),
      api as any,
    );
    const decompress = findTool(api, "decompress");
    assert.deepEqual(
      await decompress.execute("call-no-sid", {}, undefined, undefined, {}),
      { content: [], details: {} },
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    await handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      SESSION_CTX,
    );
    assert.deepEqual(
      await decompress.execute(
        "call-late",
        {},
        undefined,
        undefined,
        SESSION_CTX,
      ),
      { content: [], details: {} },
    );

    const signals: AbortSignal[] = [];
    const releases: Array<() => void> = [];
    const subApi = mockApi();
    await startInstance(
      polyScope({ tools: ["subagent"], hooks: [] }),
      subApi as any,
      {
        subagentDriver: {
          async run(_req, ctx) {
            signals.push(ctx.signal);
            await new Promise<void>((r) => releases.push(r));
            return { kind: "ok", text: "done" };
          },
        },
      },
    );
    const subagent = findTool(subApi, "subagent");
    const input = { agent: "beaver", description: "实现任务", prompt: "t" };
    const cancelled = new AbortController();
    const p1 = subagent.execute(
      "call-a",
      input,
      cancelled.signal,
      undefined,
      SESSION_CTX,
    );
    const p2 = subagent.execute(
      "call-b",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    );
    while (signals.length < 2) await new Promise((r) => setTimeout(r, 0));
    cancelled.abort();
    assert.equal(signals[0]?.aborted, true);
    assert.equal(signals[1]?.aborted, false);
    for (const release of releases) release();
    await Promise.all([p1, p2]);
  });

  it("uses runControl for replacing commands (/mola) and runSession for ordinary commands (/debug)", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      api as any,
    );
    await invokeCmd(api, "mola", {
      ...sidCtx("sess-switch"),
      ui: { notify: () => {}, setWidget: () => {} },
      newSession: async (opts?: {
        withSession?: (ctx: unknown) => void | Promise<void>;
      }) => {
        await handlers.sessionShutdown(
          { type: "session_shutdown", reason: "new" },
          sidCtx("sess-switch"),
        );
        await opts?.withSession?.({});
        return { cancelled: false };
      },
    });
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-switch",
      }),
      "mola",
    );

    const dbgApi = mockApi();
    const binDir = makeTmpDir("zoo-pi-debug-bin");
    const startedFile = join(binDir, "started");
    const releaseFile = join(binDir, "release");
    fs.writeFileSync(
      join(binDir, "zdebug"),
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(startedFile)}, "1");
process.on("SIGTERM", () => {});
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(releaseFile)})) {
    clearInterval(timer);
    process.exit(0);
  }
}, 5);
`,
      { mode: 0o755 },
    );
    const origPath = process.env.PATH;
    process.env.PATH = `${binDir}:${origPath ?? ""}`;
    try {
      const dbgHandlers = await startInstance(
        polyScope({ commands: ["debug"] }, MODES_RAW, {
          autodebug: { max_wakes: 3 },
        }),
        dbgApi as any,
        { directory: makeTmpDir("zoo-pi-debug-admission") },
      );
      const dbgCtx = sidCtx("sess-debug");
      const running = invokeCmd(dbgApi, "debug", dbgCtx, "调查目标");
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(startedFile)) {
        if (Date.now() > deadline)
          throw new Error("timed out waiting for zdebug");
        await new Promise((r) => setTimeout(r, 10));
      }
      let stopSettled = false;
      const stopped = dbgHandlers
        .sessionShutdown({ type: "session_shutdown", reason: "quit" }, dbgCtx)
        .then(() => {
          stopSettled = true;
        });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(stopSettled, false);
      fs.writeFileSync(releaseFile, "1");
      await running;
      await stopped;
      assert.equal(stopSettled, true);
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("refuses commands after session stopped or without session id", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      api as any,
      { directory: makeTmpDir("zoo-pi-command-admission") },
    );
    await invokeCmd(api, "go", {});
    assert.equal(api.appendedEntries.length, 0);

    await handlers.sessionStart(START, SESSION_CTX);
    await handlers.sessionShutdown(SHUTDOWN, SESSION_CTX);
    await invokeCmd(api, "go", SESSION_CTX);
    assert.equal(api.appendedEntries.length, 0);
  });
});

describe("startPi — null profile & resume boundaries", () => {
  it("no-ops all six handlers for a null profile and preserves round view on resume", async () => {
    const nullHandlers = await startInstance(piScope({}));
    await nullHandlers.sessionStart(START, {
      ...sidCtx("sess-null"),
      ui: { notify: () => {}, setWidget: () => {} },
    });
    assert.equal(
      (await nullHandlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX))
        ?.systemPrompt,
      "base",
    );
    assert.deepEqual(
      (await nullHandlers.resourcesDiscover(undefined, SESSION_CTX))
        ?.skillPaths,
      [],
    );
    assert.equal(
      await nullHandlers.toolResult(
        {
          type: "tool_result",
          toolName: "edit",
          toolCallId: "call-1",
          content: [{ type: "text", text: "x" }],
          isError: false,
        },
        SESSION_CTX,
      ),
      undefined,
    );
    assert.deepEqual(
      await nullHandlers.contextHandler(
        { type: "context", messages: [{ role: "user", content: "hi" }] },
        SESSION_CTX,
      ),
      { messages: [{ role: "user", content: "hi" }] },
    );
    assert.equal(
      await nullHandlers.messageEnd(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "[m3] hi" }],
          },
        },
        SESSION_CTX,
      ),
      undefined,
    );

    const runtime = createContextRuntime();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
      { contextRuntime: runtime },
    );
    runtime.publishRoundView("sess-rv", {
      projection: project(
        [
          {
            role: "user",
            hidden: false,
            regions: [{ kind: "content", get: () => "hi" }],
          },
        ],
        [],
      ),
      numbered: [],
    });
    piProcess.sessionAgents.bind("sess-rv", "dolphin");
    await handlers.sessionStart(RESUME, {
      ...sidCtx("sess-rv"),
      ui: { notify: () => {}, setWidget: () => {} },
    });
    assert.ok(runtime.roundView("sess-rv"));
    assert.equal(piProcess.sessionAgents.resolve("sess-rv"), "dolphin");
  });
});
