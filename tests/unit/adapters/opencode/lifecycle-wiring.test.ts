import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createOpenCodeLifecycleWiring } from "../../../../src/adapters/opencode/lifecycle-wiring.js";
import { createZooRpcEmitter } from "../../../../src/adapters/opencode/rpc.js";
import { createOpenCodeHostServices } from "../../../../src/adapters/opencode/services.js";
import { createConfigScope } from "../../../../src/core/config-snapshot.js";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../../../src/core/context/runtime.js";
import {
  createStateStore,
  type StateStore,
} from "../../../../src/core/context/store.js";
import {
  defineExtensionService,
  defineSessionService,
  type WorkPermit,
} from "../../../../src/core/lifecycle/index.js";
import type { ProcessState } from "../../../../src/core/process-state.js";
import { createProcessState } from "../../../../src/core/process-state.js";
import { createSessionAgentResource } from "../../../../src/core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
  type SessionResourceCatalog,
} from "../../../../src/core/session/resources.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

let _loggerDir: string;

const _storeDirs: string[] = [];

let process: ProcessState;
let store: StateStore;
let runtime: ContextRuntime;
let sessionCatalog: SessionResourceCatalog;

function installSandbox(): StateStore {
  const dir = makeTmpDir("zoo-opencode-wiring-store");
  _storeDirs.push(dir);
  store = createStateStore(dir);
  runtime = createContextRuntime(store);
  process = createProcessState();
  sessionCatalog = createSessionResourceCatalog([
    ...contextSessionResources(runtime),
    createSessionAgentResource(process.sessionAgents),
  ]);
  return store;
}

beforeEach(() => {
  _resetForTesting();
  _loggerDir = makeTmpDir("zoo-opencode-wiring");
  initLogger("opencode", { logDir: _loggerDir });
  installSandbox();
});

afterEach(() => {
  _resetForTesting();
  for (const dir of _storeDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    rmSync(_loggerDir, { recursive: true, force: true });
  } catch {}
});

function sandboxStore() {
  const sandbox = installSandbox();
  const deletes: string[] = [];
  const originalDelete = sandbox.delete;
  sandbox.delete = (sessionID: string) => {
    deletes.push(sessionID);
    originalDelete(sessionID);
  };
  return { store: sandbox, deletes };
}

async function stageBlock(sessionID: string): Promise<void> {
  await runtime.commit(permitFor(sessionID), (state) => {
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
}

function sessionEvent(type: string, sessionID?: string) {
  return { type, data: sessionID === undefined ? {} : { sessionID } };
}

function buildWiring() {
  const declarations = createOpenCodeHostServices({
    scope: createConfigScope({}, {}),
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
    rpcEmitter: createZooRpcEmitter({ emit: async () => {} }),
  });
  return createOpenCodeLifecycleWiring({
    extensionServices: declarations.extension,
    sessionServices: declarations.session,
    sessionCatalog,
  });
}

function buildRecordingWiring(options: { failSession?: boolean } = {}) {
  const log: string[] = [];
  const extension = defineExtensionService({
    name: "ext",
    deps: [],
    create: () => {
      log.push("create:ext");
      return {};
    },
    dispose: (_service, { reason }) => {
      log.push(`dispose:ext:${reason}`);
    },
  });
  const session = defineSessionService({
    name: "worker",
    deps: [],
    create: ({ sessionID }) => {
      log.push(`create:worker:${sessionID}`);
      return { sessionID };
    },
    dispose: (service, { reason, mode }) => {
      log.push(`dispose:worker:${service.sessionID}:${reason}:${mode}`);
      if (options.failSession === true) throw new Error("boom");
    },
  });
  const wiring = createOpenCodeLifecycleWiring({
    extensionServices: [extension] as const,
    sessionServices: [session] as const,
    sessionCatalog,
  });
  return { wiring, log };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let tick = 0; tick < 200 && !predicate(); tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(predicate(), true, "the expected state was never reached");
}

function gate() {
  let open = () => {};
  const waited = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { waited, open };
}

describe("OpenCode lifecycle wiring — first use", () => {
  it("creates the session scope without waiting for session.created", async () => {
    const wiring = buildWiring();
    process.sessionAgents.bind("s1", "dolphin");

    const first = await wiring.ensureSession("s1");
    const second = await wiring.ensureSession("s1");

    assert.equal(first?.sessionID, "s1");
    assert.equal(first, second, "the scope is created once and reused");
  });

  it("creates nothing when the id is absent or blank", async () => {
    const { wiring } = buildRecordingWiring();

    for (const id of [undefined, null, "", "   "]) {
      assert.equal(await wiring.ensureSession(id), null);
    }
    assert.deepEqual(
      _getBufferForTesting().filter((entry) => entry.level === "error"),
      [],
    );
  });

  it("does not recreate a session the host already deleted", async () => {
    const wiring = buildWiring();
    assert.ok(await wiring.ensureSession("s1"));

    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    assert.equal(await wiring.ensureSession("s1"), null);
    const created = await wiring.handleEvent(
      sessionEvent("session.created", "s1"),
    );
    assert.deepEqual(created, { action: "start", started: false });
  });

  it("does not recreate a session the disposed plugin stopped", async () => {
    const wiring = buildWiring();
    assert.ok(await wiring.ensureSession("s1"));

    await wiring.dispose();

    assert.equal(await wiring.ensureSession("s1"), null);
  });
});

describe("OpenCode lifecycle wiring — host session events", () => {
  it("starts the created session with the host event as the reason", async () => {
    const { wiring, log } = buildRecordingWiring();

    const outcome = await wiring.handleEvent(
      sessionEvent("session.created", "s1"),
    );

    assert.deepEqual(outcome, { action: "start", started: true });
    assert.deepEqual(log, ["create:ext", "create:worker:s1"]);
  });

  it("stops only the deleted session", async () => {
    const { wiring, log } = buildRecordingWiring();
    await wiring.handleEvent(sessionEvent("session.created", "s1"));
    await wiring.handleEvent(sessionEvent("session.created", "s2"));

    const outcome = await wiring.handleEvent(
      sessionEvent("session.deleted", "s1"),
    );

    assert.deepEqual(outcome, {
      action: "stop-session",
      sessionID: "s1",
      report: { errors: [] },
    });
    assert.deepEqual(log.slice(3), [
      "dispose:worker:s1:session.deleted:delete-session",
    ]);

    await wiring.dispose();
    assert.deepEqual(log.slice(4), [
      "dispose:worker:s2:dispose:release-runtime",
      "dispose:ext:dispose",
    ]);
  });

  it("creates nothing when the deleted session was never created", async () => {
    const { wiring, log } = buildRecordingWiring();

    const outcome = await wiring.handleEvent(
      sessionEvent("session.deleted", "ghost"),
    );

    assert.deepEqual(outcome, {
      action: "stop-session",
      sessionID: "ghost",
      report: { errors: [] },
    });
    assert.deepEqual(log, [], "a deletion never builds a scope");
  });

  it("deletes the process-level records of a deleted session", async () => {
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    process.sessionAgents.bind("s1", "dolphin");
    runtime.setModelLimit(permitFor("s1"), 1000, "model");

    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    assert.equal(process.sessionAgents.resolve("s1"), undefined);
    assert.equal(runtime.modelLimit("s1"), undefined);
  });

  it("deletes the records of a session this instance never ensured", async () => {
    const wiring = buildWiring();
    process.sessionAgents.bind("ghost", "dolphin");
    runtime.setModelLimit(permitFor("ghost"), 1000, "model");

    await wiring.handleEvent(sessionEvent("session.deleted", "ghost"));

    assert.equal(process.sessionAgents.resolve("ghost"), undefined);
    assert.equal(runtime.modelLimit("ghost"), undefined);
  });

  it("leaves an unrelated session's records alone on deletion", async () => {
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await wiring.ensureSession("s2");
    process.sessionAgents.bind("s1", "dolphin");
    process.sessionAgents.bind("s2", "dolphin");

    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    assert.equal(process.sessionAgents.resolve("s2"), "dolphin");
  });
});

describe("OpenCode lifecycle wiring — deletion boundary", () => {
  it("deletes a created-then-deleted session's records exactly once", async () => {
    const { deletes } = sandboxStore();
    const wiring = buildWiring();

    await wiring.handleEvent(sessionEvent("session.created", "s1"));
    process.sessionAgents.bind("s1", "dolphin");
    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    assert.deepEqual(deletes, ["s1"], "the stop and the record step run once");
    assert.equal(
      process.sessionAgents.resolve("s1"),
      undefined,
      "the scope disposer still deleted the session's records",
    );
  });

  it("deletes a first-use session's records exactly once", async () => {
    const { deletes } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    process.sessionAgents.bind("s1", "dolphin");

    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    assert.deepEqual(deletes, ["s1"]);
    assert.equal(process.sessionAgents.resolve("s1"), undefined);
  });

  it("deletes the records of a deleted ghost", async () => {
    const { deletes } = sandboxStore();
    const wiring = buildWiring();
    process.sessionAgents.bind("ghost", "dolphin");

    await wiring.handleEvent(sessionEvent("session.deleted", "ghost"));

    assert.deepEqual(deletes, ["ghost"]);
    assert.equal(process.sessionAgents.resolve("ghost"), undefined);
  });

  it("returns the record failures to the caller and logs them once", async () => {
    const { store } = sandboxStore();
    const wiring = buildWiring();
    process.sessionAgents.bind("ghost", "dolphin");
    store.delete = () => {
      throw new Error("boom");
    };

    const outcome = await wiring.handleEvent(
      sessionEvent("session.deleted", "ghost"),
    );

    assert.equal(outcome.action, "stop-session");
    const report = outcome.action === "stop-session" ? outcome.report : null;
    assert.deepEqual(
      report?.errors.map((failure) => [
        failure.scope,
        failure.sessionID,
        failure.service,
      ]),
      [["session", "ghost", "sessionStateFile"]],
    );
    assert.match(String(report?.errors[0]?.error), /boom/);
    const logged = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.deepEqual(
      logged.map((entry) => [entry.sessionId, entry.service]),
      [["ghost", "sessionStateFile"]],
      "the merged report is logged once",
    );
  });

  it("keeps the persisted context of the sessions a dispose stops", async () => {
    const { store, deletes } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await stageBlock("s1");
    process.sessionAgents.bind("s1", "dolphin");

    await wiring.dispose();

    assert.deepEqual(deletes, [], "a dispose must not delete persisted state");
    assert.equal(store.load("s1").blocks.get(1)?.summary, "kept");
    assert.equal(process.sessionAgents.resolve("s1"), "dolphin");
  });

  it("deletes the context when the host reports the deletion after a dispose", async () => {
    const { store, deletes } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await stageBlock("s1");

    await wiring.dispose();
    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    assert.deepEqual(deletes, ["s1"]);
    assert.equal(store.load("s1").blocks.size, 0);
  });

  it("deletes the session a running dispose is releasing", async () => {
    const { store, deletes } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await stageBlock("s1");
    process.sessionAgents.bind("s1", "dolphin");

    const blocker = gate();
    let holding = false;
    const running = wiring.runSession("s1", async () => {
      holding = true;
      await blocker.waited;
    });
    await waitFor(() => holding);

    const disposing = wiring.dispose();
    assert.equal(
      await wiring.ensureSession("s1"),
      null,
      "the dispose has begun",
    );
    const deleting = wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    blocker.open();
    await running;
    const [disposedReport, outcome] = await Promise.all([disposing, deleting]);

    assert.deepEqual(disposedReport.errors, []);
    assert.equal(outcome.action, "stop-session");
    assert.equal(store.load("s1").blocks.size, 0);
    assert.equal(process.sessionAgents.resolve("s1"), undefined);
    assert.deepEqual([...new Set(deletes)], ["s1"]);
  });

  it("deletes the session a dispose joins while the deletion runs", async () => {
    const { store, deletes } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await stageBlock("s1");
    process.sessionAgents.bind("s1", "dolphin");

    const blocker = gate();
    let holding = false;
    const running = wiring.runSession("s1", async () => {
      holding = true;
      await blocker.waited;
    });
    await waitFor(() => holding);

    const deleting = wiring.handleEvent(sessionEvent("session.deleted", "s1"));
    const disposing = wiring.dispose();

    blocker.open();
    await running;
    const [outcome, disposedReport] = await Promise.all([deleting, disposing]);

    assert.deepEqual(disposedReport.errors, []);
    assert.equal(outcome.action, "stop-session");
    assert.deepEqual([...new Set(deletes)], ["s1"]);
    assert.equal(store.load("s1").blocks.size, 0);
    assert.equal(process.sessionAgents.resolve("s1"), undefined);
  });

  it("keeps a repeated deletion idempotent", async () => {
    const { store, deletes } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await stageBlock("s1");
    process.sessionAgents.bind("dolphin", "dolphin");
    process.sessionAgents.bind("s1", "dolphin");

    const first = await wiring.handleEvent(
      sessionEvent("session.deleted", "s1"),
    );
    const second = await wiring.handleEvent(
      sessionEvent("session.deleted", "s1"),
    );

    const reports = [first, second].map((outcome) =>
      outcome.action === "stop-session" ? outcome.report : null,
    );
    assert.deepEqual(reports, [{ errors: [] }, { errors: [] }]);
    assert.deepEqual([...new Set(deletes)], ["s1"]);
    assert.equal(store.load("s1").blocks.size, 0);
    assert.equal(process.sessionAgents.resolve("s1"), undefined);
  });

  it("deletes the other records when one deletion step fails", async () => {
    const { store } = sandboxStore();
    const wiring = buildWiring();
    await wiring.ensureSession("s1");
    await stageBlock("s1");
    process.sessionAgents.bind("s1", "dolphin");
    store.delete = () => {
      throw new Error("boom");
    };

    const outcome = await wiring.handleEvent(
      sessionEvent("session.deleted", "s1"),
    );

    assert.equal(outcome.action, "stop-session");
    const report = outcome.action === "stop-session" ? outcome.report : null;
    assert.equal(report?.errors.length, 1);
    assert.equal(report?.errors[0]?.service, "sessionStateFile");
    assert.match(String(report?.errors[0]?.error), /boom/);
    assert.equal(
      process.sessionAgents.resolve("s1"),
      undefined,
      "the failing record did not stop the others",
    );
  });
});

describe("OpenCode lifecycle wiring — dispose", () => {
  it("stops every live session before the extension", async () => {
    const { wiring, log } = buildRecordingWiring();
    await wiring.handleEvent(sessionEvent("session.created", "s1"));
    await wiring.handleEvent(sessionEvent("session.created", "s2"));

    const report = await wiring.dispose();

    assert.deepEqual(report, { errors: [] });
    assert.deepEqual(log.slice(3), [
      "dispose:worker:s1:dispose:release-runtime",
      "dispose:worker:s2:dispose:release-runtime",
      "dispose:ext:dispose",
    ]);
  });

  it("is a legal cleanup for a plugin that never created anything", async () => {
    const wiring = buildWiring();

    assert.deepEqual(await wiring.dispose(), { errors: [] });
    assert.deepEqual(await wiring.dispose(), { errors: [] });
  });

  it("logs every cleanup failure instead of swallowing it", async () => {
    const { wiring } = buildRecordingWiring({ failSession: true });
    await wiring.handleEvent(sessionEvent("session.created", "s1"));
    await wiring.handleEvent(sessionEvent("session.created", "s2"));

    const report = await wiring.dispose();

    assert.equal(report.errors.length, 2);
    const logged = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.deepEqual(
      logged.map((entry) => [entry.level, entry.sessionId, entry.service]),
      [
        ["warn", "s1", "worker"],
        ["warn", "s2", "worker"],
      ],
    );
  });

  it("logs the cleanup failures of a deleted session too", async () => {
    const { wiring } = buildRecordingWiring({ failSession: true });
    await wiring.handleEvent(sessionEvent("session.created", "s1"));

    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));

    const logged = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.deepEqual(
      logged.map((entry) => [entry.sessionId, entry.service, entry.scope]),
      [["s1", "worker", "session"]],
    );
  });
});

describe("runSession admission, signal linkage, and cancellation", () => {
  it("admits work under the session permit, links caller signal, and isolates errors", async () => {
    const { wiring, log } = buildRecordingWiring();
    const caller = new AbortController();
    let seenPermit: WorkPermit | undefined;

    const value = await wiring.runSession(
      "s1",
      (permit) => {
        seenPermit = permit;
        log.push(`body:${permit.sessionID}`);
        return "ok";
      },
      caller.signal,
    );

    assert.equal(value, "ok");
    assert.deepEqual(log, ["create:ext", "create:worker:s1", "body:s1"]);
    assert.equal(seenPermit?.sessionID, "s1");
    assert.notEqual(seenPermit?.signal, caller.signal);
    assert.equal(seenPermit?.isActive(), false);

    caller.abort();
    assert.equal(seenPermit?.signal.aborted, true);

    await assert.rejects(
      () =>
        wiring.runSession("s1", () => {
          throw new Error("work failed");
        }),
      /work failed/,
    );
  });

  it("refuses work without a valid session id or after deletion/dispose", async () => {
    const { wiring, log } = buildRecordingWiring();
    let ran = 0;

    for (const id of [undefined, null, "", "   "]) {
      assert.equal(
        await wiring.runSession(id, () => {
          ran += 1;
          return "no";
        }),
        undefined,
      );
    }
    assert.equal(ran, 0);
    assert.deepEqual(log, []);

    await wiring.ensureSession("s1");
    await wiring.handleEvent(sessionEvent("session.deleted", "s1"));
    assert.equal(
      await wiring.runSession("s1", () => {
        ran += 1;
        return "no";
      }),
      undefined,
    );

    await wiring.ensureSession("s2");
    await wiring.dispose();
    assert.equal(
      await wiring.runSession("s2", () => {
        ran += 1;
        return "no";
      }),
      undefined,
    );
    assert.equal(ran, 0);
  });

  it("cancels and waits for running session work on dispose without aborting siblings early", async () => {
    const { wiring, log } = buildRecordingWiring();
    const blocker = gate();
    let signal: AbortSignal | undefined;

    const running = wiring.runSession("s1", async (permit) => {
      signal = permit.signal;
      log.push("work:start");
      await blocker.waited;
      log.push(`work:end:${permit.signal.aborted}`);
      return "done";
    });
    await waitFor(() => log.includes("work:start"));

    const disposing = wiring.dispose();
    await waitFor(() => signal?.aborted === true);
    assert.equal(log.includes("dispose:ext:dispose"), false);

    blocker.open();
    assert.equal(await running, "done");
    assert.deepEqual(await disposing, { errors: [] });
    assert.deepEqual(log.slice(-3), [
      "work:end:true",
      "dispose:worker:s1:dispose:release-runtime",
      "dispose:ext:dispose",
    ]);
  });

  it("cancels and waits for running session work on session.deleted without cancelling siblings", async () => {
    const { wiring } = buildRecordingWiring();
    const blocker = gate();
    const signals = new Map<string, AbortSignal>();

    const first = wiring.runSession("s1", async (permit) => {
      signals.set("s1", permit.signal);
      await blocker.waited;
      return "s1";
    });
    const second = wiring.runSession("s2", async (permit) => {
      signals.set("s2", permit.signal);
      await blocker.waited;
      return "s2";
    });
    await waitFor(() => signals.size === 2);

    const stopping = wiring.handleEvent(sessionEvent("session.deleted", "s1"));
    await waitFor(() => signals.get("s1")?.aborted === true);
    assert.equal(signals.get("s2")?.aborted, false);

    blocker.open();
    await stopping;
    assert.deepEqual(await Promise.all([first, second]), ["s1", "s2"]);
  });
});
