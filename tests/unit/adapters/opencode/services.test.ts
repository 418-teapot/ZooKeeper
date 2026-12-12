import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createZooRpcEmitter,
  type ZooRpcEmitter,
} from "../../../../src/adapters/opencode/rpc.js";
import {
  createOpenCodeHostServices,
  sessionScopeState,
} from "../../../../src/adapters/opencode/services.js";
import { createConfigScope } from "../../../../src/core/config-snapshot.js";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../../../src/core/context/runtime.js";
import { createStateStore } from "../../../../src/core/context/store.js";
import { createLifecycleKernel } from "../../../../src/core/lifecycle/index.js";
import type { ProcessState } from "../../../../src/core/process-state.js";
import { createProcessState } from "../../../../src/core/process-state.js";
import { createSessionAgentResource } from "../../../../src/core/session/agent.js";
import { createSessionLifecycle } from "../../../../src/core/session/lifecycle.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
  type SessionResourceCatalog,
} from "../../../../src/core/session/resources.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

let process: ProcessState;

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

let runtime: ContextRuntime;
let sessionCatalog: SessionResourceCatalog;

beforeEach(() => {
  process = createProcessState();
  const dir = makeTmpDir("zoo-opencode-services");
  tmpDirs.push(dir);
  runtime = createContextRuntime(createStateStore(dir));
  sessionCatalog = createSessionResourceCatalog([
    ...contextSessionResources(runtime),
    createSessionAgentResource(process.sessionAgents),
  ]);
});

function sandboxWithCachedBlock(sessionID: string): string {
  const dir = makeTmpDir("zoo-opencode-services");
  tmpDirs.push(dir);
  runtime = createContextRuntime(createStateStore(dir));
  sessionCatalog = createSessionResourceCatalog([
    ...contextSessionResources(runtime),
    createSessionAgentResource(process.sessionAgents),
  ]);
  void runtime.commit(permitFor(sessionID), (state) => {
    state.blocks.set(1, {
      start: 0,
      end: 3,
      summary: "kept",
      spanHash: "ffff0000",
      status: "active",
      compressedTokens: 100,
      summaryTokens: 20,
      createdAt: 1000,
    });
  });
  return dir;
}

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

function buildKernel(withSettle = false, rpcEmitter?: ZooRpcEmitter) {
  const declarations = createOpenCodeHostServices({
    scope: createConfigScope(
      withSettle ? SETTLE_RUNTIME : {},
      withSettle ? SETTLE_RAW : {},
    ),
    session: undefined,
    storage: {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    },
    directory: "",
    process,
    contextRuntime: runtime,
    sessionCatalog,
    rpcEmitter: rpcEmitter ?? createZooRpcEmitter({ emit: async () => {} }),
  });
  const kernel = createLifecycleKernel(declarations);
  const lifecycle = createSessionLifecycle(kernel, sessionCatalog);
  return { kernel, lifecycle, declarations };
}

describe("OpenCode session runtime — aborted state", () => {
  it("reports an observed abort exactly once", async () => {
    const { kernel } = buildKernel();

    const session = (await kernel.ensureSession("s1"))?.services.sessionRuntime;

    assert.ok(session);
    assert.equal(session.takeAborted(), false);
    session.markAborted();
    assert.equal(session.takeAborted(), true);
    assert.equal(session.takeAborted(), false, "the abort is consumed once");
  });

  it("keeps one session's abort away from its sibling", async () => {
    const { kernel } = buildKernel();

    const first = (await kernel.ensureSession("s1"))?.services.sessionRuntime;
    const second = (await kernel.ensureSession("s2"))?.services.sessionRuntime;

    assert.ok(first);
    assert.ok(second);
    first.markAborted();

    assert.equal(second.takeAborted(), false);
    assert.equal(first.takeAborted(), true);
  });
});

describe("OpenCode session runtime — wake echo", () => {
  it("claims only the recorded echo id", async () => {
    const { kernel } = buildKernel();

    const session = (await kernel.ensureSession("s1"))?.services.sessionRuntime;

    assert.ok(session);
    session.expectEcho("msg_wake");
    assert.equal(session.takeEcho("msg_user"), false);
    assert.equal(session.takeEcho("msg_wake"), true);
    assert.equal(session.takeEcho("msg_wake"), false);
  });

  it("claims nothing when no echo is pending", async () => {
    const { kernel } = buildKernel();

    const session = (await kernel.ensureSession("s1"))?.services.sessionRuntime;

    assert.ok(session);
    assert.equal(session.takeEcho("msg_wake"), false);
  });

  it("drops a pending echo on an assistant update or a failed delivery", async () => {
    const assistant = (await buildKernel().kernel.ensureSession("s1"))?.services
      .sessionRuntime;
    assert.ok(assistant);
    assistant.expectEcho("msg_wake");
    assistant.clearEcho();
    assert.equal(assistant.takeEcho("msg_wake"), false);

    const failed = (await buildKernel().kernel.ensureSession("s2"))?.services
      .sessionRuntime;
    assert.ok(failed);
    failed.expectEcho("msg_wake");
    failed.clearEcho();
    assert.equal(failed.takeEcho("msg_wake"), false);
  });

  it("keeps one session's pending echo away from its sibling", async () => {
    const { kernel } = buildKernel();

    const first = (await kernel.ensureSession("s1"))?.services.sessionRuntime;
    const second = (await kernel.ensureSession("s2"))?.services.sessionRuntime;

    assert.ok(first);
    assert.ok(second);
    first.expectEcho("msg_wake");

    assert.equal(second.takeEcho("msg_wake"), false);
    assert.equal(first.takeEcho("msg_wake"), true);
  });
});

describe("OpenCode session runtime — release mode", () => {
  it("keeps the persisted context and the agent binding on a runtime release", async () => {
    const dir = sandboxWithCachedBlock("s1");
    const { kernel } = buildKernel();
    await kernel.ensureSession("s1");
    process.sessionAgents.bind("s1", "dolphin");
    runtime.setModelLimit(permitFor("s1"), 1000, "model");

    await kernel.stopSession("s1", "dispose", "release-runtime");

    assert.equal(
      createStateStore(dir).load("s1").blocks.get(1)?.summary,
      "kept",
      "a plugin dispose is not a deletion: the compression must survive",
    );
    assert.equal(
      process.sessionAgents.resolve("s1"),
      "dolphin",
      "the agent binding outlives the plugin instance",
    );
    assert.equal(
      runtime.modelLimit("s1"),
      undefined,
      "runtime state is released",
    );
  });

  it("decides deletion from the operation, not the reason", async () => {
    const dir = sandboxWithCachedBlock("s1");
    const { lifecycle } = buildKernel();
    await lifecycle.ensureSession("s1");
    process.sessionAgents.bind("s1", "dolphin");

    await lifecycle.deleteSession("s1", "extension.reload");

    assert.equal(createStateStore(dir).load("s1").blocks.size, 0);
    assert.equal(process.sessionAgents.resolve("s1"), undefined);
  });

  it("deletes the persisted context and the binding on a session deletion", async () => {
    const dir = sandboxWithCachedBlock("s1");
    const { lifecycle } = buildKernel();
    await lifecycle.ensureSession("s1");
    process.sessionAgents.bind("s1", "dolphin");

    await lifecycle.deleteSession("s1", "session.deleted");

    assert.equal(
      createStateStore(dir).load("s1").blocks.size,
      0,
      "the deleted session's file must be gone, not written back",
    );
    assert.equal(process.sessionAgents.resolve("s1"), undefined);
  });

  it("keeps a sibling session's context on a dispose", async () => {
    const dir = sandboxWithCachedBlock("s2");
    const { kernel } = buildKernel();
    await kernel.ensureSession("s1");
    await kernel.ensureSession("s2");

    await kernel.stopExtension("dispose");

    assert.equal(
      createStateStore(dir).load("s2").blocks.get(1)?.summary,
      "kept",
      "the extension stop releases runtime state only",
    );
  });
});

describe("OpenCode host services — declarations", () => {
  it("exposes the loop extension and the session services", async () => {
    const { kernel } = buildKernel();

    const extension = await kernel.ensureExtension();
    const session = await kernel.ensureSession("s1");

    assert.ok(extension);
    assert.deepEqual(Object.keys(extension.services), [
      "runScope",
      "todoStore",
      "subagentTracker",
      "capabilities",
      "composition",
      "loop",
    ]);
    assert.deepEqual(Object.keys(session?.services ?? {}), [
      "sessionRuntime",
      "sessionResources",
    ]);
  });

  it("builds no session loop handle without a composed strategy", async () => {
    const { kernel } = buildKernel();

    const session = (await kernel.ensureSession("s1"))?.services.sessionRuntime;

    assert.ok(session);
    assert.equal(session.loop, undefined);
  });

  it("emits stateChanged(reason: 'todo') when todoStore set() or remove() runs", async () => {
    const emitted: Array<{ name: string; data: unknown }> = [];
    const emitter = createZooRpcEmitter({
      emit: async (name, data) => {
        emitted.push({ name, data });
      },
    });
    const { kernel } = buildKernel(false, emitter);
    const extension = await kernel.ensureExtension();
    assert.ok(extension);

    extension.services.todoStore.set("s1", [
      { name: "P1", tasks: [{ content: "Task", status: "pending" }] },
    ]);
    await extension.services.todoStore.remove("s1");

    assert.deepEqual(emitted, [
      { name: "stateChanged", data: { sessionID: "s1", reason: "todo" } },
      { name: "stateChanged", data: { sessionID: "s1", reason: "todo" } },
    ]);
  });
});

describe("OpenCode session runtime — loop state", () => {
  it("gives each session scope its own loop handle", async () => {
    const { lifecycle } = buildKernel(true);

    const first = (await lifecycle.ensureSession("s1"))?.services
      .sessionRuntime;
    const second = (await lifecycle.ensureSession("s2"))?.services
      .sessionRuntime;
    assert.ok(first?.loop);
    assert.ok(second?.loop);
    assert.notEqual(first.loop, second.loop, "one handle per session scope");

    first.loop.record("strategy");

    assert.equal(first.loop.used("strategy"), 1);
    assert.equal(
      second.loop.used("strategy"),
      0,
      "a sibling session's budget is untouched",
    );
  });

  it("drops the deleted session's loop state with its scope", async () => {
    const { lifecycle } = buildKernel(true);

    const first = (await lifecycle.ensureSession("s1"))?.services
      .sessionRuntime;
    const second = (await lifecycle.ensureSession("s2"))?.services
      .sessionRuntime;
    assert.ok(first?.loop);
    assert.ok(second?.loop);
    first.loop.record("strategy");
    second.loop.record("strategy");

    await lifecycle.deleteSession("s1", "session.deleted");

    assert.equal(
      await lifecycle.ensureSession("s1"),
      null,
      "the deleted session's state is unreachable",
    );
    assert.equal(second.loop.used("strategy"), 1);
  });

  it("drops a released session's loop state with its scope", async () => {
    const { kernel } = buildKernel(true);

    const session = (await kernel.ensureSession("s1"))?.services.sessionRuntime;
    const sibling = (await kernel.ensureSession("s2"))?.services.sessionRuntime;
    assert.ok(session?.loop);
    assert.ok(sibling?.loop);
    session.loop.record("strategy");
    sibling.loop.record("strategy");

    await kernel.stopSession("s1", "dispose", "release-runtime");

    assert.equal(
      await kernel.ensureSession("s1"),
      null,
      "a plugin dispose leaves no scope to read the budget from",
    );
    assert.equal(sibling.loop.used("strategy"), 1);
  });

  it("drops the stopped session's process-level records only", async () => {
    const { lifecycle } = buildKernel(true);
    await lifecycle.ensureSession("s1");
    await lifecycle.ensureSession("s2");
    for (const sessionID of ["s1", "s2"]) {
      process.sessionAgents.bind(sessionID, "dolphin");
      runtime.setModelLimit(permitFor(sessionID), 1000, "model");
    }

    await lifecycle.deleteSession("s1", "session.deleted");

    assert.equal(process.sessionAgents.resolve("s1"), undefined);
    assert.equal(runtime.modelLimit("s1"), undefined);
    assert.equal(process.sessionAgents.resolve("s2"), "dolphin");
    assert.ok(runtime.modelLimit("s2"));
  });
});

describe("OpenCode session scope state", () => {
  it("returns the session's own runtime instance", async () => {
    const { kernel } = buildKernel();
    const scope = await kernel.ensureSession("s1");
    assert.ok(scope);

    const state = sessionScopeState(scope);

    assert.equal(state, scope.services.sessionRuntime);
    assert.equal(
      sessionScopeState(scope),
      state,
      "the state is the service instance, never a rebuilt view",
    );
  });

  it("returns null when there is no session", () => {
    assert.equal(sessionScopeState(null), null);
  });
});
