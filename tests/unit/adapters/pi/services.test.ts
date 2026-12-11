import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createPiLifecycleWiring } from "../../../../src/adapters/pi/lifecycle-wiring.js";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../../src/adapters/pi/process.js";
import {
  createPiHostServices,
  createPiProfileCatalog,
  createPiSettleState,
  createPiToolBaselines,
  type PiServiceHost,
} from "../../../../src/adapters/pi/services.js";
import type { ExtensionAPI } from "../../../../src/adapters/pi/types.js";
import { buildPiCapabilities } from "../../../../src/adapters/pi/wire.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import {
  createLifecycleKernel,
  defineExtensionService,
} from "../../../../src/core/lifecycle/index.js";
import { createSessionAgentResource } from "../../../../src/core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
} from "../../../../src/core/session/resources.js";
import type { RunSnapshot } from "../../../../src/core/subagent/registry.js";
import type { TodoPhase } from "../../../../src/core/todo/types.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";
import { piScope, renderZooWidget } from "../../../testkits/pi-wiring.js";

let piProcess: PiProcessState = createPiProcessState();

beforeEach(() => {
  piProcess = createPiProcessState();
  _resetForTesting();
});

function fakeApi(tools: string[]) {
  const state = { reads: 0 };
  const api = {
    getActiveTools() {
      state.reads += 1;
      return tools;
    },
    setActiveTools() {},
  } as unknown as ExtensionAPI;
  return { state, api };
}

const CONTEXT = createContextRuntime();

const SESSION_CATALOG = createSessionResourceCatalog([
  ...contextSessionResources(CONTEXT),
  createSessionAgentResource(createPiProcessState().sessionAgents),
]);

const HOST_HELPERS = {
  colorizeAgent: (name: string) => name,
  titleForRun: (run: RunSnapshot) => run.agent,
  borderColorizeForRun: () => undefined,
};

const SETTLE_RUNTIME = {
  continuation: { max_wakes: 3 },
};

const SETTLE_RAW = {
  mode: "poly",
  profile: {
    agents: ["dolphin"],
    skills: [],
    hooks: ["todo-continuation"],
    tools: [],
    commands: [],
  },
  agents: { dolphin: { mode: "primary" } },
};

function phase(contents: string[]): TodoPhase[] {
  return [
    {
      name: "Todos",
      tasks: contents.map((content) => ({ content, status: "pending" })),
    },
  ];
}

function transcript(contents: string[]): unknown[] {
  return [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "todo",
        content: [],
        isError: false,
        details: { op: "init", phases: phase(contents) },
      },
    },
  ];
}

describe("pi tool baselines", () => {
  it("captures the active tools on first use and never at construction", () => {
    const { state, api } = fakeApi(["edit", "bash"]);
    const baselines = createPiToolBaselines(api);
    assert.equal(state.reads, 0, "construction must not read the host");

    assert.deepEqual(baselines.primary(), ["edit", "bash"]);
    assert.equal(state.reads, 1);
    assert.deepEqual(baselines.primary(), ["edit", "bash"]);
    assert.equal(state.reads, 1, "the first capture is reused");
  });

  it("freezes the baseline against a live host array", () => {
    const tools = ["edit", "bash"];
    const { api } = fakeApi(tools);
    const baselines = createPiToolBaselines(api);

    assert.deepEqual(baselines.primary(), ["edit", "bash"]);

    tools.push("write");
    tools.splice(0, 1);

    assert.deepEqual(
      baselines.primary(),
      ["edit", "bash"],
      "the baseline must not track the host's live array",
    );
  });

  it("keeps every tool of the capture, ask included", () => {
    const { api } = fakeApi(["fetch", "edit", "ask"]);
    const baselines = createPiToolBaselines(api);

    assert.deepEqual(baselines.primary(), ["fetch", "edit", "ask"]);
  });

  it("keeps serving the untrimmed capture after the host trims", () => {
    const tools = ["fetch", "edit", "bash"];
    const { state, api } = fakeApi(tools);
    const baselines = createPiToolBaselines(api);

    assert.deepEqual(baselines.primary(), ["fetch", "edit", "bash"]);
    tools.splice(0, 1);

    assert.deepEqual(baselines.primary(), ["fetch", "edit", "bash"]);
    assert.equal(state.reads, 1, "one host read serves every consumer");
  });

  it("caches an empty report instead of re-reading the host", () => {
    const { state, api } = fakeApi([]);
    const baselines = createPiToolBaselines(api);

    assert.deepEqual(baselines.primary(), []);
    assert.deepEqual(baselines.primary(), []);
    assert.equal(state.reads, 1);
  });

  it("serves no baseline after release (no stale cache)", () => {
    const { state, api } = fakeApi(["edit", "bash"]);
    const baselines = createPiToolBaselines(api);
    baselines.primary();

    baselines.release();

    assert.equal(baselines.primary(), undefined);
    assert.equal(state.reads, 1, "a stopped scope never reads the host again");
  });

  it("serves no baseline without a pi API instance", () => {
    const baselines = createPiToolBaselines(undefined);

    assert.equal(baselines.primary(), undefined);
  });
});

describe("pi profile catalog", () => {
  it("publishes the composed skills to every lazy reader", () => {
    const catalog = createPiProfileCatalog();
    const driverRead = () => catalog.get();
    assert.deepEqual(catalog.get(), [], "nothing is published before compose");

    catalog.publish(["beaver-tdd", "wiki-query"]);

    assert.deepEqual(driverRead(), ["beaver-tdd", "wiki-query"]);
    assert.deepEqual(catalog.get(), ["beaver-tdd", "wiki-query"]);
  });

  it("hands out copies so a reader cannot corrupt the publication", () => {
    const catalog = createPiProfileCatalog();
    catalog.publish(["grill"]);

    const names = catalog.get();
    names.push("injected");

    assert.deepEqual(catalog.get(), ["grill"]);
  });

  it("publishes nothing after release", () => {
    const catalog = createPiProfileCatalog();
    catalog.publish(["grill"]);

    catalog.release();

    assert.deepEqual(catalog.get(), []);
  });

  it("refuses a publication after release", () => {
    const catalog = createPiProfileCatalog();

    catalog.release();
    catalog.publish(["grill"]);

    assert.deepEqual(catalog.get(), []);
  });
});

describe("pi settle state", () => {
  it("counts the open blocking prompts and never goes below zero", () => {
    const state = createPiSettleState();
    assert.equal(state.awaitingInput(), false, "no prompt is open yet");

    state.enterPrompt();
    assert.equal(state.awaitingInput(), true);
    state.enterPrompt();
    state.leavePrompt();
    assert.equal(state.awaitingInput(), true, "one prompt is still open");
    state.leavePrompt();
    state.leavePrompt();
    assert.equal(state.awaitingInput(), false, "the count stops at zero");
  });

  it("replaces the recorded run and drops a stale prompt count", () => {
    const state = createPiSettleState();

    state.recordRun([{ role: "user" }]);
    state.recordRun([{ role: "assistant" }]);
    assert.deepEqual(state.lastRun(), [{ role: "assistant" }]);

    state.enterPrompt();
    state.resetPrompt();
    assert.equal(state.awaitingInput(), false);
    assert.deepEqual(state.lastRun(), [{ role: "assistant" }]);
  });

  it("serves nothing once it is released", () => {
    const state = createPiSettleState();
    state.recordRun([{ role: "assistant" }]);
    state.enterPrompt();

    state.release();
    state.recordRun([{ role: "user" }]);
    state.enterPrompt();

    assert.deepEqual(state.lastRun(), []);
    assert.equal(state.awaitingInput(), false);
  });
});

describe("pi host services — declarations", () => {
  function buildHost(
    piApi?: ExtensionAPI,
    runtime: any = {},
    raw: any = {},
  ): PiServiceHost {
    const scope = piScope(runtime, raw);
    return {
      scope,
      process: piProcess,
      piApi,
      appendEntry: undefined,
      capabilities: () => buildPiCapabilities(scope, piProcess),
      contextRuntime: CONTEXT,
      sessionCatalog: SESSION_CATALOG,
      ...HOST_HELPERS,
    };
  }

  it("creates the extension services before any session exists", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });

    const extension = await wiring.activateExtension();

    assert.equal(
      extension.services.sessionContexts.forSession("s1"),
      undefined,
    );
    assert.equal(typeof extension.services.adapter.history, "function");
    assert.equal(typeof extension.services.toolHost.notify, "function");
    assert.equal(
      extension.services.switchHost.host?.switchPrimary !== undefined,
      true,
    );
  });

  it("binds a session's todo store when the session is first used", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const { services } = await wiring.activateExtension();

    assert.deepEqual(await services.todo.get("s1"), []);

    await wiring.ensureSession({ id: "s1" });
    services.todo.set("s1", phase(["a"]));
    assert.deepEqual(await services.todo.get("s1"), phase(["a"]));

    await wiring.ensureSession({ id: "s2" });
    assert.deepEqual(await services.todo.get("s2"), []);
    assert.deepEqual(await services.todo.get("s1"), phase(["a"]));
  });

  it("logs a throwing transcript read and never caches the failure", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const { services } = await wiring.activateExtension();
    let reads = 0;
    services.sessionContexts.bind("s1", {
      sessionManager: {
        getSessionId: () => "s1",
        getBranch: () => {
          reads += 1;
          throw new Error("branch unreadable");
        },
      },
    });
    await wiring.ensureSession({ id: "s1" });

    assert.deepEqual(await services.todo.get("s1"), []);
    assert.deepEqual(await services.todo.get("s1"), []);
    assert.equal(reads, 2, "a failed read is not cached as empty");
    assert.equal(
      _getBufferForTesting().filter(
        (entry) => entry.event === "todo_history_failed",
      ).length,
      2,
    );
  });

  it("restores each session's plan from that session's own transcript", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const { services } = await wiring.activateExtension();
    const scans: string[] = [];
    const publish = (sessionID: string, task: string): void => {
      services.sessionContexts.bind(sessionID, {
        sessionManager: {
          getSessionId: () => sessionID,
          getBranch: () => {
            scans.push(sessionID);
            return transcript([task]);
          },
        },
      });
    };
    publish("s1", "plan-a");
    publish("s2", "plan-b");
    await wiring.ensureSession({ id: "s1" });
    await wiring.ensureSession({ id: "s2" });

    assert.deepEqual(await services.todo.get("s1"), [
      {
        name: "Todos",
        tasks: [{ content: "plan-a", status: "in_progress" }],
      },
    ]);
    assert.deepEqual(await services.todo.get("s2"), [
      {
        name: "Todos",
        tasks: [{ content: "plan-b", status: "in_progress" }],
      },
    ]);
    assert.deepEqual(scans, ["s1", "s2"], "each read scans its own transcript");
  });

  it("fails closed for a session that bound no context", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const { services } = await wiring.activateExtension();
    const scans: string[] = [];
    services.sessionContexts.bind("s1", {
      sessionManager: {
        getSessionId: () => "s1",
        getBranch: () => {
          scans.push("s1");
          return transcript(["plan-a"]);
        },
      },
    });

    assert.deepEqual(await services.todo.get("s-unknown"), []);
    assert.deepEqual(await services.todo.get("s-unknown"), []);
    assert.deepEqual(scans, [], "no other session's transcript is scanned");
  });

  it("serves tool-host toasts through the session contexts", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
    });
    const { services } = await wiring.activateExtension();
    const toasts: string[] = [];
    services.sessionContexts.bind("s1", {
      ui: { notify: (message: string) => toasts.push(message) },
    });

    services.toolHost.toast?.("s1", {
      source: "context-pruning",
      level: "info",
      text: "已折叠 3 条消息",
    });

    assert.deepEqual(toasts, ["[zoo][context-pruning] 已折叠 3 条消息"]);
  });

  it("keeps the switch surface closed without a pi API instance", async () => {
    const declarations = createPiHostServices(buildHost(undefined));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
    });

    const { services } = await wiring.activateExtension();

    assert.equal(services.switchHost.host, undefined);
    services.switchHost.claimPending("s1", {
      reason: "new",
      parentSession: "s0",
    });
    assert.equal(services.switchHost.drainPendingOps("s1"), undefined);
  });

  it("releases the extension-owned state when the extension stops", async () => {
    const { state, api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const { services } = await wiring.activateExtension();
    services.sessionContexts.bind("s1", {
      sessionManager: { getSessionId: () => "s1" },
    });
    await wiring.ensureSession({ id: "s1" });
    services.todo.set("s1", phase(["a"]));
    services.profileCatalog.publish(["grill"]);
    services.toolBaselines.primary();

    await wiring.stopExtension({ type: "session_shutdown", reason: "quit" });

    assert.equal(services.sessionContexts.forSession("s1"), undefined);
    assert.deepEqual(services.profileCatalog.get(), []);
    assert.equal(services.toolBaselines.primary(), undefined);
    assert.deepEqual(await services.todo.get("s1"), []);
    assert.equal(state.reads, 1, "the stop never re-reads the host");
  });

  it("keeps the fleet widget bound to the live primary", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const { services } = await wiring.activateExtension();

    piProcess.sessionAgents.bind("s1", "dolphin");
    const calls: unknown[] = [];
    services.sessionContexts.bind("s1", {
      sessionManager: { getSessionId: () => "s1" },
      ui: {
        setWidget: (...args: unknown[]) => calls.push(args),
        onTerminalInput: () => () => {},
      },
    });
    await wiring.ensureSession({ id: "s1" });

    services.fleet.register("s1");

    assert.ok(calls.length > 0, "the session's widget is registered");
  });

  it("keeps a stopped session's fleet off its sibling", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const kernel = createLifecycleKernel({
      extension: declarations.extension,
      session: declarations.session,
    });
    const extensionScope = await kernel.ensureExtension();
    assert.ok(extensionScope !== null);
    const { services } = extensionScope;
    piProcess.sessionAgents.bind("s1", "dolphin");
    piProcess.sessionAgents.bind("s2", "dolphin");
    const widgetUi = () => {
      const calls: Array<[string, unknown]> = [];
      const state = { widgets: 0, unsubscribes: 0 };
      const ui = {
        notify: () => {},
        setWidget: (key: string, content: unknown) => {
          state.widgets += 1;
          calls.push([key, content]);
        },
        onTerminalInput: () => () => {
          state.unsubscribes += 1;
        },
      };
      return { ui, calls, state };
    };
    const a = widgetUi();
    const b = widgetUi();
    const contextA = {
      sessionManager: { getSessionId: () => "s1" },
      ui: a.ui,
    };
    const contextB = {
      sessionManager: { getSessionId: () => "s2" },
      ui: b.ui,
    };
    services.sessionContexts.bind("s1", contextA);
    await kernel.ensureSession("s1");
    services.sessionContexts.bind("s2", contextB);
    await kernel.ensureSession("s2");

    services.fleet.register("s1");
    services.fleet.register("s2");
    assert.deepEqual([a.state.widgets, b.state.widgets], [1, 1]);

    await kernel.stopSession("s1", "test", "release-runtime");
    assert.deepEqual(a.state, { widgets: 1, unsubscribes: 1 });
    assert.deepEqual(b.state, { widgets: 1, unsubscribes: 0 });
    assert.equal(services.sessionContexts.forSession("s1"), undefined);
    assert.equal(services.sessionContexts.forSession("s2"), contextB);

    services.fleet.register("s1");
    assert.equal(a.state.widgets, 1, "the stopped session registers nothing");
    services.fleet.register("s2");
    assert.equal(b.state.widgets, 2, "the sibling re-seeds its own widget");
    const rendered = renderZooWidget(b.calls);
    try {
      assert.ok(
        rendered.lines.join("\n").includes("dolphin"),
        "the sibling's widget is still alive after its sibling stopped",
      );
    } finally {
      rendered.dispose();
    }
  });

  it("refreshes only the fleet of the session a run change names", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const kernel = createLifecycleKernel({
      extension: declarations.extension,
      session: declarations.session,
    });
    const extensionScope = await kernel.ensureExtension();
    assert.ok(extensionScope);
    const { services } = extensionScope;
    piProcess.sessionAgents.bind("s1", "dolphin");
    piProcess.sessionAgents.bind("s2", "dolphin");

    const sessionUi = () => {
      const calls: Array<[string, unknown]> = [];
      const state = { renders: 0 };
      const tui = {
        requestRender: () => {
          state.renders += 1;
        },
      };
      return {
        calls,
        state,
        tui,
        ui: {
          notify: () => {},
          setWidget: (key: string, content: unknown) => {
            calls.push([key, content]);
          },
          onTerminalInput: () => () => {},
        },
      };
    };
    const a = sessionUi();
    const b = sessionUi();
    services.sessionContexts.bind("s1", {
      sessionManager: { getSessionId: () => "s1" },
      ui: a.ui,
    });
    await kernel.ensureSession("s1");
    services.sessionContexts.bind("s2", {
      sessionManager: { getSessionId: () => "s2" },
      ui: b.ui,
    });
    await kernel.ensureSession("s2");
    services.fleet.register("s1");
    services.fleet.register("s2");

    const widgetA = renderZooWidget(a.calls, 80, a.tui);
    const widgetB = renderZooWidget(b.calls, 80, b.tui);
    try {
      const beforeA = a.state.renders;
      const beforeB = b.state.renders;

      piProcess.runs.start({
        id: "run-1",
        agent: "lynx",
        parentSession: "s1",
        startedAt: 1,
      });
      piProcess.runs.update("run-1", { tokens: 5 });
      piProcess.runs.finish("run-1", { status: "done", endedAt: 2 });

      assert.equal(
        a.state.renders - beforeA,
        3,
        "the owning session's fleet repaints on every run change",
      );
      assert.equal(
        b.state.renders,
        beforeB,
        "the sibling session's widget must never repaint",
      );
    } finally {
      widgetA.dispose();
      widgetB.dispose();
    }
  });

  it("stops routing run changes once the extension stops", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const kernel = createLifecycleKernel({
      extension: declarations.extension,
      session: declarations.session,
    });
    const extensionScope = await kernel.ensureExtension();
    assert.ok(extensionScope);
    const { services } = extensionScope;
    piProcess.sessionAgents.bind("s1", "dolphin");
    const calls: Array<[string, unknown]> = [];
    const state = { renders: 0 };
    const tui = {
      requestRender: () => {
        state.renders += 1;
      },
    };
    services.sessionContexts.bind("s1", {
      sessionManager: { getSessionId: () => "s1" },
      ui: {
        notify: () => {},
        setWidget: (key: string, content: unknown) => {
          calls.push([key, content]);
        },
        onTerminalInput: () => () => {},
      },
    });
    await kernel.ensureSession("s1");
    services.fleet.register("s1");
    const widget = renderZooWidget(calls, 80, tui);
    try {
      piProcess.runs.start({
        id: "run-1",
        agent: "lynx",
        parentSession: "s1",
        startedAt: 1,
      });
      assert.equal(state.renders, 1, "a live extension routes the change");

      await kernel.stopExtension("extension.stop");
      piProcess.runs.start({
        id: "run-2",
        agent: "lynx",
        parentSession: "s1",
        startedAt: 2,
      });
      assert.equal(
        state.renders,
        1,
        "a stopped extension must not repaint anything",
      );
    } finally {
      widget.dispose();
    }
  });

  it("keeps each session's settle state in its own scope", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const stateOf = (id: string) =>
      wiring.runSession({ id }, (_permit, services) => services.settleState);

    const first = await stateOf("s1");
    const second = await stateOf("s2");
    assert.ok(first !== undefined && second !== undefined);
    assert.notEqual(first, second, "each session owns its own state");

    first.recordRun([{ role: "assistant" }]);
    first.enterPrompt();
    assert.deepEqual(second.lastRun(), []);
    assert.equal(second.awaitingInput(), false);

    const again = await stateOf("s1");
    assert.equal(again, first);
    assert.deepEqual(first.lastRun(), [{ role: "assistant" }]);
    assert.equal(first.awaitingInput(), true);
  });

  it("releases a session's settle state with its scope", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(buildHost(api));
    const kernel = createLifecycleKernel({
      extension: declarations.extension,
      session: declarations.session,
    });
    const scope = await kernel.ensureSession("s1");
    assert.ok(scope !== null);
    const state = scope.services.settleState;
    state.recordRun([{ role: "assistant" }]);
    state.enterPrompt();

    await kernel.stopSession("s1", "quit", "release-runtime");

    assert.deepEqual(state.lastRun(), []);
    assert.equal(state.awaitingInput(), false);
  });

  it("gives each session scope its own loop handle", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(
      buildHost(api, SETTLE_RUNTIME, SETTLE_RAW),
    );
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });
    const loopOf = (id: string) =>
      wiring.runSession({ id }, (_permit, services) => services.loopSession);

    const first = await loopOf("s1");
    const second = await loopOf("s2");
    assert.ok(first !== undefined && second !== undefined);
    assert.notEqual(first, second, "each session owns its own loop handle");

    first.record("strategy");
    assert.equal(first.used("strategy"), 1);
    assert.equal(second.used("strategy"), 0, "a sibling is untouched");

    assert.equal(await loopOf("s1"), first);
  });

  it("serves no loop handle when the profile composes no strategy", async () => {
    const declarations = createPiHostServices(buildHost(undefined));
    const wiring = createPiLifecycleWiring({
      extensionServices: declarations.extension,
      sessionServices: declarations.session,
      sessionCatalog: SESSION_CATALOG,
      getSessionID: (ctx) => (ctx as { id?: string } | undefined)?.id,
    });

    const loop = await wiring.runSession(
      { id: "s1" },
      (_permit, services) => services.loopSession,
    );

    assert.equal(loop, undefined);
  });

  it("drops a session's loop state with its scope", async () => {
    const { api } = fakeApi(["edit"]);
    const declarations = createPiHostServices(
      buildHost(api, SETTLE_RUNTIME, SETTLE_RAW),
    );
    const kernel = createLifecycleKernel({
      extension: declarations.extension,
      session: declarations.session,
    });
    const first = (await kernel.ensureSession("s1"))?.services.loopSession;
    const second = (await kernel.ensureSession("s2"))?.services.loopSession;
    assert.ok(first !== undefined && second !== undefined);
    first.record("strategy");
    second.record("strategy");

    await kernel.stopSession("s1", "quit", "release-runtime");

    assert.equal(await kernel.ensureSession("s1"), null);
    assert.equal(second.used("strategy"), 1);
  });

  it("declares no session-scoped service as an extension service", () => {
    const declarations = createPiHostServices(buildHost(undefined));
    const extensionNames: string[] = declarations.extension.map(
      (def) => def.name,
    );
    const sessionNames: string[] = declarations.session.map((def) => def.name);

    assert.deepEqual(
      extensionNames.filter((name) => sessionNames.includes(name)),
      [],
    );
    assert.deepEqual(extensionNames.slice(0, 4), [
      "runScope",
      "sessionContexts",
      "adapter",
      "toolHost",
    ]);
  });

  it("declares the session context owner before the services reading it", () => {
    const declarations = createPiHostServices(buildHost(undefined));

    assert.deepEqual(
      declarations.session.map((definition) => definition.name),
      [
        "sessionContext",
        "todoStore",
        "fleetSession",
        "loopSession",
        "settleState",
        "sessionResources",
      ],
    );
  });

  it("keeps the session contexts and adapter creation order", async () => {
    const order: string[] = [];
    const live = defineExtensionService({
      name: "sessionContextsProbe",
      deps: [],
      create: () => {
        order.push("sessionContexts");
        return {};
      },
    });
    const adapter = defineExtensionService({
      name: "adapterProbe",
      deps: [live],
      create: () => {
        order.push("adapter");
        return {};
      },
    });
    const wiring = createPiLifecycleWiring({
      extensionServices: [live, adapter],
      sessionServices: [],
      sessionCatalog: SESSION_CATALOG,
    });

    await wiring.activateExtension();

    assert.deepEqual(order, ["sessionContexts", "adapter"]);
  });
});
