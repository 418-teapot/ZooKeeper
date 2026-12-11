import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { createPiProcessState } from "../../../../src/adapters/pi/process.js";
import { createPiRuntime } from "../../../../src/adapters/pi/publisher.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import {
  MAIN_ORIGIN,
  type RuntimeOrigin,
  startRuntime,
} from "../../../../src/core/runtime.js";
import type { ToolContribution } from "../../../../src/core/unit.js";
import {
  _getBufferForTesting,
  initLogger,
  log,
} from "../../../../src/utils/logger.js";
import {
  MODES_RAW,
  mockApi,
  POLY_RUNTIME,
  piScope,
  resetPiTestState,
} from "../../../testkits/pi-wiring.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

afterEach(resetPiTestState);

initTheme();

function start(
  origin: RuntimeOrigin,
  api: ReturnType<typeof mockApi>,
  overrides?: Parameters<typeof createPiRuntime>[0]["overrides"],
) {
  return startRuntime({
    scope: piScope(POLY_RUNTIME, MODES_RAW),
    origin,
    createRuntime: ({ scope, origin: runtimeOrigin }) =>
      createPiRuntime({
        process: createPiProcessState(),
        scope,
        origin: runtimeOrigin,
        pi: api as any,
        ...(overrides === undefined ? {} : { overrides }),
      }),
  });
}

describe("createPiRuntime — prepare", () => {
  it("makes no pi host call", async () => {
    const api = mockApi();
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: MAIN_ORIGIN,
      pi: api as any,
    });

    const prepared = await owner.publisher.prepare();

    assert.equal(api.tools.length, 0, "prepare registers no tool");
    assert.equal(api.commands.length, 0, "prepare registers no command");
    assert.equal(api.renderers.length, 0, "prepare registers no renderer");
    assert.deepEqual(
      Object.keys(api.handlers),
      [],
      "prepare binds no event key",
    );
    assert.deepEqual(
      prepared.tools.map((tool) => tool.name),
      ["compress", "decompress"],
      "the prepared start holds the tools",
    );
    assert.deepEqual(
      prepared.commands.map((command) => command.name),
      ["go", "dolphin", "mola"],
      "the prepared start holds the commands",
    );
  });

  it("rejects without any host write when a tool.definition enhancer rejects", async () => {
    const api = mockApi();
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: MAIN_ORIGIN,
      pi: api as any,
      overrides: {
        async applyToolDefinitions(): Promise<
          Record<string, ToolContribution>
        > {
          throw new Error("enhancer rejected");
        },
      },
    });

    await assert.rejects(owner.publisher.prepare(), /enhancer rejected/);
    assert.equal(api.tools.length, 0, "no tool is registered");
    assert.equal(api.commands.length, 0, "no command is registered");
    assert.equal(api.renderers.length, 0, "no renderer is registered");
    assert.deepEqual(Object.keys(api.handlers), [], "no event key is bound");
  });
});

describe("createPiRuntime — publish", () => {
  it("wires every prepared surface", async () => {
    const api = mockApi();
    const handle = await start(MAIN_ORIGIN, api);

    assert.deepEqual(
      (api.tools as { name: string }[]).map((tool) => tool.name).sort(),
      ["compress", "decompress"],
    );
    assert.deepEqual(api.commands.map((command) => command.name).sort(), [
      "dolphin",
      "go",
      "mola",
    ]);
    assert.deepEqual(
      api.renderers.map((entry) => entry.customType),
      ["zoo-notice", "zoo-view"],
    );
    assert.equal(typeof api.handlers.session_start, "function");
    assert.equal(typeof api.handlers.tool_call, "function");
    assert.equal(
      "stop" in handle.publication,
      false,
      "the close handle belongs to the runtime, not the publication",
    );
    assert.deepEqual(handle.origin, { kind: "main" });
  });

  it("propagates a failing write and runs no later write", async () => {
    const api = mockApi();
    const failing = {
      ...api,
      registerCommand(): void {
        throw new Error("command write failed");
      },
    };
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: MAIN_ORIGIN,
      pi: failing as any,
    });

    await assert.rejects(async () => {
      owner.publisher.publish(await owner.publisher.prepare());
    }, /command write failed/);
    assert.equal(api.tools.length, 2, "the accepted writes are not undone");
    assert.equal(api.renderers.length, 0, "the renderer write never runs");
    assert.deepEqual(Object.keys(api.handlers), [], "no event key is bound");
  });
});

describe("createPiRuntime — the runtime owner", () => {
  it("exists before the first fallible step and closes on demand", async () => {
    const api = mockApi();
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: MAIN_ORIGIN,
      pi: api as any,
    });

    assert.equal(typeof owner.publisher.prepare, "function");
    assert.equal(typeof owner.stop, "function");
    assert.equal(api.tools.length, 0, "building the owner writes nothing");

    const first = await owner.stop();
    assert.deepEqual(first, { errors: [] });
    assert.deepEqual(await owner.stop(), first, "the close is idempotent");
  });

  it("hands the owner's close handle to the started runtime", async () => {
    const api = mockApi();
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: { kind: "subagent", agent: "beaver" },
      pi: api as any,
    });

    const handle = await startRuntime({
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: { kind: "subagent", agent: "beaver" },
      createRuntime: () => owner,
    });

    assert.equal(handle.stop, owner.stop, "the handle stops the owner");
    assert.deepEqual(handle.origin, { kind: "subagent", agent: "beaver" });
    assert.deepEqual(await handle.stop(), { errors: [] });
  });

  it("closes the runtime when the enhancer fails", async () => {
    const api = mockApi();
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: MAIN_ORIGIN,
      pi: api as any,
      overrides: {
        async applyToolDefinitions(): Promise<
          Record<string, ToolContribution>
        > {
          throw new Error("enhancer rejected");
        },
      },
    });

    await assert.rejects(
      startRuntime({
        scope: piScope(POLY_RUNTIME, MODES_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      }),
      /enhancer rejected/,
    );

    assert.equal(api.tools.length, 0, "no tool is registered");
    assert.deepEqual(Object.keys(api.handlers), [], "no event key is bound");
    await assert.rejects(
      owner.publisher.prepare(),
      /pi 扩展生命周期作用域已停止/,
    );
  });

  it("closes the runtime when a host write fails", async () => {
    const api = mockApi();
    const failing = {
      ...api,
      registerCommand(): void {
        throw new Error("command write failed");
      },
    };
    const owner = createPiRuntime({
      process: createPiProcessState(),
      scope: piScope(POLY_RUNTIME, MODES_RAW),
      origin: MAIN_ORIGIN,
      pi: failing as any,
    });

    await assert.rejects(
      startRuntime({
        scope: piScope(POLY_RUNTIME, MODES_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      }),
      /command write failed/,
    );

    assert.equal(api.renderers.length, 0, "the renderer write never runs");
    await assert.rejects(
      owner.publisher.prepare(),
      /pi 扩展生命周期作用域已停止/,
    );
  });

  it("flushes sessionless buffered logs to pi.log when stop runs", async () => {
    const logDir = makeTmpDir("zoo-pi-stop-host-log");
    try {
      initLogger("pi", { logDir });
      const handle = await start(MAIN_ORIGIN, mockApi());
      log.warn({ hook: "config", event: "startup_warn" });

      await handle.stop();

      assert.equal(_getBufferForTesting().length, 0);
      const hostPath = path.join(logDir, "pi.log");
      assert.ok(fs.existsSync(hostPath), "host fallback log must be flushed");
      const entries = fs
        .readFileSync(hostPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(
        entries.some((entry) => entry.event === "startup_warn"),
        "startup_warn must be flushed to pi.log",
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("flushes buffered session logs even when stopExtension reports errors", async () => {
    const logDir = makeTmpDir("zoo-pi-stop-session-log");
    try {
      initLogger("pi", { logDir });
      const contextRuntime = createContextRuntime();
      contextRuntime.release = () => {
        throw new Error("release boom");
      };
      const api = mockApi();
      const handle = await start(MAIN_ORIGIN, api, { contextRuntime });
      await (
        api.handlers.before_agent_start as (
          evt: unknown,
          ctx: unknown,
        ) => Promise<unknown>
      )(
        { messageType: "user", systemPrompt: "base" },
        { sessionManager: { getSessionId: () => "s1" } },
      );
      log.warn({ hook: "config", event: "early_warn", sessionId: "s1" });

      const report = await handle.stop();

      assert.equal(report.errors.length, 1);
      assert.equal(_getBufferForTesting().length, 0);
      const shardPath = path.join(logDir, "pi-s1.log");
      assert.ok(fs.existsSync(shardPath), "session shard must be flushed");
      const entries = fs
        .readFileSync(shardPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(entries.some((entry) => entry.event === "early_warn"));
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
