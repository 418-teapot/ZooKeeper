import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "../../../../src/adapters/opencode/process.js";
import { createOpenCodeRuntime } from "../../../../src/adapters/opencode/publisher.js";
import { createConfigScope } from "../../../../src/core/config-snapshot.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import { MAIN_ORIGIN, startRuntime } from "../../../../src/core/runtime.js";
import { buildPlugin } from "../../../../src/opencode.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
  log,
} from "../../../../src/utils/logger.js";
import {
  POLY_RAW,
  POLY_RUNTIME,
  polyHostConfig,
  withHostConfig,
} from "../../../testkits/config.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
});

function hostInput(): { client: Record<string, any>; directory: string } {
  return { client: withHostConfig({}), directory: "/workspace" };
}

function polyRuntime(
  overrides?: Parameters<typeof createOpenCodeRuntime>[0]["overrides"],
) {
  return createOpenCodeRuntime({
    process: openCodeProcessState(),
    scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
    pluginInput: hostInput(),
    ...(overrides === undefined ? {} : { overrides }),
  });
}

describe("createOpenCodeRuntime — prepare", () => {
  const PUBLICATION_KEYS = [
    "config",
    "dispose",
    "event",
    "experimental.chat.system.transform",
    "tool",
  ];

  it("delivers the complete hook set without running the config hook", async () => {
    const owner = polyRuntime();

    const publication = await owner.publisher.publish(
      await owner.publisher.prepare(),
    );

    assert.deepEqual(Object.keys(publication).sort(), PUBLICATION_KEYS);
    assert.deepEqual(
      Object.keys(
        await buildPlugin(hostInput(), POLY_RUNTIME, POLY_RAW),
      ).sort(),
      PUBLICATION_KEYS,
      "the entry delivers the publisher's publication",
    );
    assert.equal(typeof publication.config, "function");
    const cfg = polyHostConfig();
    assert.equal(cfg.default_agent, undefined);
    assert.equal(cfg.agent.dolphin.prompt, undefined);

    await publication.config(cfg);
    assert.equal(cfg.default_agent, "dolphin");
    assert.equal(typeof cfg.agent.dolphin.prompt, "string");
  });

  it("keeps the prepared hooks free of host writes", async () => {
    const owner = polyRuntime();

    const prepared = await owner.publisher.prepare();

    assert.deepEqual(Object.keys(prepared.hooks).sort(), [
      "config",
      "event",
      "experimental.chat.system.transform",
      "tool",
    ]);
  });

  it("fails before any config write when the injected scan throws", async () => {
    const owner = polyRuntime({
      scanSkills(): string[] {
        throw new Error("skill scan failed");
      },
    });

    await assert.rejects(owner.publisher.prepare(), /skill scan failed/);
  });
});

describe("createOpenCodeRuntime — the runtime owner", () => {
  it("hands the publication the runtime's own close handle", async () => {
    const owner = polyRuntime();

    const handle = await startRuntime({
      scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
      origin: MAIN_ORIGIN,
      createRuntime: () => owner,
    });

    assert.deepEqual(handle.origin, { kind: "main" });
    assert.equal(
      handle.publication.dispose,
      handle.stop,
      "the host's dispose is the runtime's close handle",
    );
    assert.deepEqual(await handle.stop(), { errors: [] });
    assert.deepEqual(await handle.stop(), { errors: [] }, "the close repeats");
  });

  it("closes the runtime when the injected scan fails", async () => {
    const owner = polyRuntime({
      scanSkills(): string[] {
        throw new Error("skill scan failed");
      },
    });

    await assert.rejects(
      startRuntime({
        scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      }),
      /skill scan failed/,
    );

    await assert.rejects(owner.publisher.prepare(), /已停止/);
  });

  it("flushes cleanup_failed warnings and buffered logs on dispose", async () => {
    const logDir = makeTmpDir("zoo-opencode-dispose-log");
    try {
      initLogger("opencode", { logDir });
      const contextRuntime = createContextRuntime();
      contextRuntime.release = () => {
        throw new Error("release boom");
      };
      const owner = polyRuntime({ contextRuntime });
      const handle = await startRuntime({
        scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      });

      await handle.publication.event({
        event: {
          type: "session.created",
          properties: { info: { id: "s1" } },
        },
      });
      log.warn({ hook: "config", event: "early_warn" });

      const report = await handle.publication.dispose();

      assert.equal(report.errors.length, 1);
      assert.equal(_getBufferForTesting().length, 0);
      const shardPath = path.join(logDir, "opencode-s1.log");
      assert.ok(fs.existsSync(shardPath), "session shard must be flushed");
      const entries = fs
        .readFileSync(shardPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(entries.some((entry) => entry.event === "early_warn"));
      assert.ok(
        entries.some(
          (entry) =>
            entry.event === "cleanup_failed" &&
            entry.sessionId === "s1" &&
            entry.service === "sessionResources",
        ),
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("flushes sessionless buffered logs to opencode.log when dispose runs without a session", async () => {
    const logDir = makeTmpDir("zoo-opencode-dispose-host-log");
    try {
      initLogger("opencode", { logDir });
      const owner = polyRuntime();
      const handle = await startRuntime({
        scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      });
      log.warn({ hook: "config", event: "startup_warn" });

      await handle.publication.dispose();

      assert.equal(_getBufferForTesting().length, 0);
      const hostPath = path.join(logDir, "opencode.log");
      assert.ok(fs.existsSync(hostPath), "host fallback log must be flushed");
      const entries = fs
        .readFileSync(hostPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ["startup_warn"],
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
