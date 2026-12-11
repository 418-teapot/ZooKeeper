import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  beginHydration,
  resetHydration,
  waitForHydration,
} from "../../../../src/adapters/pi/hydrate.js";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../../src/adapters/pi/process.js";
import { TRANSCRIPT_UNAVAILABLE_NOTICE } from "../../../../src/adapters/pi/tui/transcript.js";
import {
  COLORS_RAW,
  MODES_RAW,
  mockApi,
  POLY_PROFILE,
  POLY_RUNTIME,
  piScope,
  renderZooWidget,
  resetPiTestState,
  startPi,
  WIDGET_THEME,
  WIDGET_TUI,
} from "../../../testkits/pi-wiring.js";
import { stubTui } from "../../../testkits/theme.js";

let piProcess: PiProcessState = createPiProcessState();

beforeEach(() => {
  piProcess = createPiProcessState();
});

afterEach(resetPiTestState);

initTheme();

const START = { type: "session_start", reason: "startup" };
const RESUME = { type: "session_start", reason: "resume" };
const BEFORE_AGENT = { messageType: "user", systemPrompt: "base" } as const;

const startInstance = (
  scope: Parameters<typeof startPi>[0],
  pi?: unknown,
  overrides?: Parameters<typeof startPi>[2],
) => startPi(scope, pi, overrides, piProcess);

function widgetCtx(
  sessionId = "sess-seed",
  opts: {
    parentSession?: string;
    custom?: (factory: unknown, options: unknown) => unknown;
    trackInput?: boolean;
  } = {},
) {
  const calls: Array<[string, unknown]> = [];
  let live = 0;
  let inputHandler: ((data: string) => unknown) | undefined;
  return {
    calls,
    live: () => live,
    inputHandler: (data: string) => inputHandler?.(data),
    ctx: {
      sessionManager: {
        getSessionId: () => sessionId,
        getHeader: () => ({ parentSession: opts.parentSession }),
      },
      ui: {
        notify: () => {},
        setWidget: (key: string, content: unknown) =>
          calls.push([key, content]),
        ...(opts.trackInput || opts.custom !== undefined
          ? {
              onTerminalInput: (handler: (data: string) => unknown) => {
                live += 1;
                inputHandler = handler;
                return () => {
                  live -= 1;
                  if (inputHandler === handler) inputHandler = undefined;
                };
              },
            }
          : {}),
        ...(opts.custom !== undefined ? { custom: opts.custom } : {}),
      },
    },
  };
}

const focusedEditorTui = (): unknown => ({
  ...stubTui(),
  focusedComponent: {
    render: () => [],
    invalidate: () => {},
    handleInput: () => {},
    getText: () => "",
    setText: () => {},
  },
});

describe("startPi — widget seeding & run-history rebuild", () => {
  it("registers the zoo widget idempotently, seeds todo one-shot, and re-registers after dispose", async () => {
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
    );

    const scans = { count: 0 };
    const fallbackCtx = {
      sessionManager: {
        getSessionId: () => "sess-fallback",
        getBranch: () => {
          scans.count += 1;
          return [];
        },
      },
      ui: { notify: () => {}, setWidget: () => {} },
    };
    await handlers.beforeAgentStart(BEFORE_AGENT, fallbackCtx);
    await handlers.beforeAgentStart(BEFORE_AGENT, fallbackCtx);
    assert.equal(scans.count, 1);

    const first = widgetCtx("sess-a", { trackInput: true });
    const second = widgetCtx("sess-b", { trackInput: true });
    await handlers.sessionStart(START, first.ctx);
    await handlers.beforeAgentStart(BEFORE_AGENT, first.ctx);
    await handlers.beforeAgentStart(BEFORE_AGENT, second.ctx);
    assert.equal(first.calls[0]?.[0], "zoo");
    assert.equal(typeof first.calls[0]?.[1], "function");
    assert.equal(first.calls.length, 2);
    assert.equal(second.calls.length, 1);
    assert.equal(first.live(), 1);
    assert.equal(second.live(), 1);

    const { dispose } = renderZooWidget(first.calls);
    dispose();
    assert.equal(first.live(), 0);
    await handlers.sessionStart(RESUME, first.ctx);
    assert.equal(first.calls.length, 3);
    assert.equal(first.live(), 1);
  });

  it("stays silent without ui, without orchestrator, or without piApi", async () => {
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
    );
    await assert.doesNotReject(() =>
      handlers.sessionStart(START, {
        sessionManager: { getSessionId: () => "sess" },
      }),
    );

    const noOrch = await startInstance(
      piScope(POLY_RUNTIME, {
        ...MODES_RAW,
        profile: { ...POLY_PROFILE, agents: ["beaver"] },
      }),
      mockApi() as any,
    );
    const noHost = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      undefined,
    );
    for (const h of [noOrch, noHost]) {
      let widgetCalls = 0;
      const ctx = {
        sessionManager: { getSessionId: () => "sess-silent" },
        ui: {
          notify: () => {},
          setWidget: () => {
            widgetCalls += 1;
          },
        },
      };
      await h.sessionStart(START, ctx);
      await h.beforeAgentStart(BEFORE_AGENT, ctx);
      assert.equal(widgetCalls, 0);
    }
  });

  it("rebuilds run registry from message history idempotently and binds `this`", async () => {
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
    );

    const historyMgr = {
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call-hist-1",
                name: "subagent",
                arguments: { agent: "beaver", description: "实现任务" },
              },
            ],
            timestamp: 1000,
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "call-hist-1",
            toolName: "subagent",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 2000,
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call-hist-2",
                name: "subagent",
                arguments: { agent: "lynx" },
              },
            ],
            timestamp: 3000,
          },
        },
      ],
      getSessionId: () => "sess-restore",
      buildContextEntries() {
        return this.entries;
      },
    };

    const ctx = {
      sessionManager: historyMgr,
      ui: { notify: () => {}, setWidget: () => {} },
    };
    await handlers.sessionStart(START, ctx);
    await handlers.sessionStart(RESUME, ctx);

    assert.equal(piProcess.runs.topLevel("sess-restore").length, 2);
    const done = piProcess.runs.get("call-hist-1");
    assert.equal(done?.status, "done");
    assert.equal(done?.agent, "beaver");
    assert.equal(done?.label, "实现任务");
    assert.equal(piProcess.runs.get("call-hist-2")?.status, "aborted");

    await handlers.sessionStart(START, {
      sessionManager: { getSessionId: () => "sess-no-hist" },
    });
    assert.equal(piProcess.runs.topLevel("sess-no-hist").length, 0);
  });
});

describe("startPi — fleet widget enter-inspect wiring", () => {
  async function startOverlayHarness(withCustom = true) {
    piProcess = createPiProcessState();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
    );
    let opened = 0;
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetCtx("sess-enter", {
      trackInput: true,
      ...(withCustom
        ? {
            custom: (f) => {
              opened += 1;
              factory = f;
              return Promise.resolve(undefined);
            },
          }
        : {}),
    });
    await handlers.sessionStart(START, ctx);
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    return {
      calls,
      inputHandler,
      dispose,
      opened: () => opened,
      factory: () => factory,
    };
  }

  it("collapses widget, opens overlay on enter, and keeps widget collapsed after close", async () => {
    const h = await startOverlayHarness();
    piProcess.runs.start({
      id: "run-enter",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });
    h.inputHandler("\u001b[B");
    assert.ok(
      renderZooWidget(h.calls, 80, focusedEditorTui()).lines.length > 1,
    );
    assert.deepEqual(h.inputHandler("\r"), { consume: true });
    assert.equal(h.opened(), 1);
    assert.equal(
      renderZooWidget(h.calls, 80, focusedEditorTui()).lines.length,
      1,
    );

    let closed = 0;
    const overlay = (
      h.factory() as (
        t: unknown,
        th: unknown,
        k: unknown,
        done: () => void,
      ) => { handleInput(d: string): void }
    )(WIDGET_TUI, WIDGET_THEME, undefined, () => {
      closed += 1;
    });
    overlay.handleInput("\u001b");
    assert.equal(closed, 1);
    assert.equal(
      renderZooWidget(h.calls, 80, focusedEditorTui()).lines.length,
      1,
    );
    assert.deepEqual(h.inputHandler("\u001b[B"), { consume: true });
    assert.ok(
      renderZooWidget(h.calls, 80, focusedEditorTui()).lines.length > 1,
    );
    h.dispose();

    const noCustom = await startOverlayHarness(false);
    piProcess.runs.start({
      id: "run-no-ctx",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });
    noCustom.inputHandler("\u001b[B");
    assert.equal(noCustom.inputHandler("\r"), undefined);
    noCustom.dispose();
  });

  it("renders empty log, survives mid-view run finish, and streams live appends", async () => {
    const h = await startOverlayHarness();
    piProcess.runs.start({
      id: "run-live",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });
    h.inputHandler("\u001b[B");
    assert.deepEqual(h.inputHandler("\r"), { consume: true });
    const component = (h.factory() as (t: unknown, th: unknown) => any)(
      WIDGET_TUI,
      WIDGET_THEME,
    );
    const render = (): string[] => component.render(80);
    assert.ok(render().some((l) => l.includes("(empty transcript)")));

    piProcess.runs
      .get("run-live")
      ?.log.appendMessage([{ type: "text", text: "live-tail" }]);
    assert.ok(render().some((l) => l.includes("live-tail")));

    piProcess.runs.finish("run-live", { status: "done" });
    assert.equal(piProcess.runs.get("run-live")?.log.facts().length, 0);
    assert.ok(render().some((l) => l.includes("live-tail")));
    h.dispose();
  });
});

describe("startPi — fleet widget enter-inspect hydration", () => {
  afterEach(() => {
    resetHydration();
  });

  async function writeSession(messages: unknown[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "zoo-enter-hydrate-"));
    const path = join(dir, "session.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "ses-enter-hydrate",
      timestamp: "2026-08-31T00:00:00.000Z",
      cwd: "/tmp",
    });
    const rows = messages.map((message, i) =>
      JSON.stringify({
        type: "message",
        id: `m${i}`,
        parentId: null,
        timestamp: "2026-08-31T00:00:00.000Z",
        message,
      }),
    );
    await writeFile(path, [header, ...rows].join("\n"), "utf-8");
    return path;
  }

  async function openOverlayOn(
    run: { id: string; sessionPath?: string; finish?: boolean },
    presses = 1,
    beforeFinish?: (id: string) => void,
  ) {
    piProcess = createPiProcessState();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
    );
    let opened = 0;
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetCtx("sess-enter", {
      trackInput: true,
      custom: (f) => {
        opened += 1;
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(START, ctx);
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    piProcess.runs.start({
      id: run.id,
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
      ...(run.sessionPath !== undefined
        ? { sessionPath: run.sessionPath }
        : {}),
    });
    beforeFinish?.(run.id);
    if (run.finish === true) piProcess.runs.finish(run.id, { status: "done" });
    inputHandler("\u001b[B");
    for (let i = 0; i < presses; i++) inputHandler("\r");
    return {
      opened: () => opened,
      renderOverlay: () =>
        (factory as (t: unknown, th: unknown) => any)(
          WIDGET_TUI,
          WIDGET_THEME,
        ).render(80) as string[],
      dispose,
    };
  }

  it("hydrates rebuilt/just-done/warm runs, handles missing files, and deduplicates presses", async () => {
    const path = await writeSession([
      {
        role: "assistant",
        content: [{ type: "text", text: "restored from disk" }],
        timestamp: 100,
      },
    ]);
    const rebuilt = await openOverlayOn({
      id: "run-rebuilt",
      sessionPath: path,
      finish: true,
    });
    await waitForHydration("run-rebuilt");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(rebuilt.opened(), 1);
    assert.ok(
      rebuilt.renderOverlay().some((l) => l.includes("restored from disk")),
    );
    rebuilt.dispose();

    const justDone = await openOverlayOn(
      { id: "run-just-done", sessionPath: path, finish: true },
      1,
      (id) => {
        piProcess.runs
          .get(id)
          ?.log.appendMessage([
            { type: "text", text: "live fact, released at finish" },
          ]);
      },
    );
    await waitForHydration("run-just-done");
    await new Promise((r) => setTimeout(r, 0));
    const jdLines = justDone.renderOverlay();
    assert.ok(jdLines.some((l) => l.includes("restored from disk")));
    assert.ok(
      !jdLines.some((l) => l.includes("live fact, released at finish")),
    );
    justDone.dispose();

    beginHydration("run-warm", path);
    await waitForHydration("run-warm");
    const warm = await openOverlayOn({
      id: "run-warm",
      sessionPath: path,
      finish: true,
    });
    assert.equal(warm.opened(), 1);
    assert.ok(
      warm.renderOverlay().some((l) => l.includes("restored from disk")),
    );
    warm.dispose();

    const gone = await openOverlayOn({
      id: "run-gone",
      sessionPath: "/nonexistent/zoo-enter-hydrate/none.jsonl",
      finish: true,
    });
    await waitForHydration("run-gone");
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(
      gone
        .renderOverlay()
        .some((l) => l.includes(TRANSCRIPT_UNAVAILABLE_NOTICE)),
    );
    gone.dispose();

    const live = await openOverlayOn({ id: "run-live", sessionPath: path });
    assert.equal(live.opened(), 1);
    piProcess.runs
      .get("run-live")
      ?.log.appendMessage([{ type: "text", text: "live tail fact" }]);
    const liveLines = live.renderOverlay();
    assert.ok(liveLines.some((l) => l.includes("live tail fact")));
    assert.ok(!liveLines.some((l) => l.includes("restored from disk")));
    live.dispose();

    const twice = await openOverlayOn(
      { id: "run-twice", sessionPath: path, finish: true },
      2,
    );
    await waitForHydration("run-twice");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(twice.opened(), 1);
    twice.dispose();
  });
});

describe("startPi — overlay, widget, and switch colorization", () => {
  async function renderOverlayFor(
    raw: unknown,
    run: { id: string; agent: string; label?: string },
  ): Promise<string[]> {
    piProcess = createPiProcessState();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, raw as any),
      mockApi() as any,
    );
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetCtx("sess-enter", {
      trackInput: true,
      custom: (f) => {
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(START, ctx);
    const { dispose } = renderZooWidget(calls, 200, focusedEditorTui());
    piProcess.runs.start({
      id: run.id,
      agent: run.agent,
      parentSession: "sess-enter",
      startedAt: 1000,
      ...(run.label !== undefined ? { label: run.label } : {}),
    });
    inputHandler("\u001b[B");
    inputHandler("\r");
    const lines = (factory as (t: unknown, th: unknown) => any)(
      WIDGET_TUI,
      WIDGET_THEME,
    ).render(200) as string[];
    dispose();
    return lines;
  }

  it("colors overlay title with configured agent color and falls back when unconfigured", async () => {
    const esc = "\x1b[38;2;57;197;187m";
    const colored = await renderOverlayFor(COLORS_RAW, {
      id: "run-color",
      agent: "beaver",
    });
    const title = colored.find((l) => l.includes("beaver"));
    assert.ok(title?.startsWith(esc) && title.includes(`${esc}beaver\x1b[39m`));
    assert.ok(colored.every((l) => !l.includes("╭") && !l.includes("│")));

    const plain = await renderOverlayFor(MODES_RAW, {
      id: "run-nocolor",
      agent: "beaver",
    });
    assert.ok(
      plain
        .find((l) => l.includes("beaver"))
        ?.includes("<border>beaver</border>"),
    );

    const labeled = await renderOverlayFor(COLORS_RAW, {
      id: "run-title-color",
      agent: "beaver",
      label: "实现任务",
    });
    assert.ok(
      labeled
        .find((l) => l.includes("实现任务"))
        ?.includes(`${esc}beaver\x1b[39m · 实现任务`),
    );

    const plainLabeled = await renderOverlayFor(MODES_RAW, {
      id: "run-title-nocolor",
      agent: "beaver",
      label: "实现任务",
    });
    const pl = plainLabeled.find((l) => l.includes("实现任务"));
    assert.ok(pl?.includes("beaver · 实现任务") && !pl.includes("\x1b[38;2;"));
  });

  it("colors collapsed widget primary when valid and leaves plain when missing or malformed", async () => {
    for (const c of [
      {
        raw: COLORS_RAW,
        expected: "\x1b[38;2;102;204;255mdolphin\x1b[39m",
        ansi: true,
      },
      { raw: MODES_RAW, expected: "dolphin", ansi: false },
      {
        raw: {
          ...MODES_RAW,
          agents: {
            ...MODES_RAW.agents,
            dolphin: { mode: "primary", color: "red" },
          },
        },
        expected: "dolphin",
        ansi: false,
      },
    ]) {
      piProcess = createPiProcessState();
      const handlers = await startInstance(
        piScope(POLY_RUNTIME, c.raw),
        mockApi() as any,
      );
      const { calls, ctx } = widgetCtx();
      await handlers.beforeAgentStart(BEFORE_AGENT, ctx);
      const { lines, dispose } = renderZooWidget(calls);
      assert.ok(lines[0].includes(c.expected), lines[0]);
      assert.equal(lines[0].includes("\u001b["), c.ansi);
      dispose();
    }
  });

  it("updates widget primary color after primary-switch command", async () => {
    for (const target of [
      {
        raw: {
          ...COLORS_RAW,
          agents: {
            ...COLORS_RAW.agents,
            mola: { mode: "primary", color: "#FFA500" },
          },
        },
        cmd: "mola",
        expected: "\x1b[38;2;255;165;0mmola\x1b[39m",
        ansi: true,
      },
      { raw: MODES_RAW, cmd: "dolphin", expected: "dolphin", ansi: false },
    ]) {
      piProcess = createPiProcessState();
      const api = mockApi();
      const handlers = await startInstance(
        piScope(POLY_RUNTIME, target.raw),
        api as any,
      );
      const cmd = api.commands.find((c) => c.name === target.cmd);
      piProcess.sessionAgents.bind("sess-switch", "other");
      await (cmd?.handler as (a: string, c: unknown) => Promise<void>)("", {
        sessionManager: { getSessionId: () => "sess-switch" },
        ui: { notify: () => {}, setWidget: () => {} },
        newSession: async (options?: {
          withSession?: (newCtx: unknown) => void | Promise<void>;
        }) => {
          await options?.withSession?.({
            ui: { setWidget: () => {} },
            sessionManager: { getSessionId: () => "sess-new" },
          });
          return { cancelled: false };
        },
      });
      const { calls, ctx } = widgetCtx("sess-new", {
        parentSession: "sess-switch",
      });
      await handlers.sessionStart(
        { type: "session_start", reason: "new" },
        ctx,
      );
      assert.equal(piProcess.sessionAgents.resolve("sess-new"), target.cmd);
      const { lines, dispose } = renderZooWidget(calls);
      assert.ok(lines[0].includes(target.expected), lines[0]);
      assert.equal(lines[0].includes("\u001b["), target.ansi);
      dispose();
    }
  });
});
