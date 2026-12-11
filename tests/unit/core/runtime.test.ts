import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { CleanupReport } from "../../../src/core/lifecycle/index.js";
import {
  MAIN_ORIGIN,
  originAgent,
  type Publisher,
  runPublisher,
  startRuntime,
} from "../../../src/core/runtime.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
  log,
} from "../../../src/utils/logger.js";
import { makeTmpDir } from "../../testkits/tmp.js";

afterEach(() => {
  _resetForTesting();
});

function reportOf(...errors: unknown[]): CleanupReport {
  return {
    errors: errors.map((error, index) => ({
      scope: "extension" as const,
      service: `service-${index}`,
      error,
    })),
  };
}

function recordingRuntime(
  calls: string[],
  options: {
    failPrepare?: boolean;
    failPublish?: boolean;
    cleanup?: () => Promise<CleanupReport>;
  } = {},
) {
  return {
    publisher: {
      async prepare() {
        calls.push("prepare");
        if (options.failPrepare === true) throw new Error("prepare failed");
        return { value: 7 };
      },
      publish(prepared: { value: number }) {
        calls.push(`publish:${prepared.value}`);
        if (options.failPublish === true) throw new Error("publish failed");
        return `published:${prepared.value}`;
      },
    },
    stop() {
      calls.push("stop");
      return options.cleanup?.() ?? Promise.resolve(reportOf());
    },
  };
}

describe("originAgent", () => {
  it("answers the delegated agent of a subagent origin only", () => {
    assert.equal(originAgent(MAIN_ORIGIN), undefined);
    assert.equal(originAgent({ kind: "subagent", agent: "lynx" }), "lynx");
  });
});

describe("startRuntime", () => {
  it("creates the owner, then prepares and publishes in that order", async () => {
    const calls: string[] = [];

    const handle = await startRuntime({
      scope: { generation: 1 },
      origin: MAIN_ORIGIN,
      createRuntime: ({ scope, origin }) => {
        calls.push(`create:${scope.generation}:${origin.kind}`);
        return recordingRuntime(calls);
      },
    });

    assert.deepEqual(calls, ["create:1:main", "prepare", "publish:7"]);
    assert.equal(handle.origin, MAIN_ORIGIN);
    assert.equal(handle.publication, "published:7");
    assert.equal(typeof handle.stop, "function");
  });

  it("carries the subagent origin and its agent into the handle", async () => {
    const calls: string[] = [];
    const origin = { kind: "subagent", agent: "beaver" } as const;

    const handle = await startRuntime({
      scope: {},
      origin,
      createRuntime: () => recordingRuntime(calls),
    });

    assert.deepEqual(handle.origin, { kind: "subagent", agent: "beaver" });
    assert.equal(handle.origin, origin, "the handle keeps the origin it ran");
  });

  it("closes the runtime once when prepare fails, then rethrows", async () => {
    const calls: string[] = [];

    await assert.rejects(
      startRuntime({
        scope: {},
        origin: MAIN_ORIGIN,
        createRuntime: () => recordingRuntime(calls, { failPrepare: true }),
      }),
      /prepare failed/,
    );

    assert.deepEqual(calls, ["prepare", "stop"], "publish must not run");
  });

  it("closes the runtime once when publish fails, then rethrows", async () => {
    const calls: string[] = [];

    await assert.rejects(
      startRuntime({
        scope: {},
        origin: MAIN_ORIGIN,
        createRuntime: () => recordingRuntime(calls, { failPublish: true }),
      }),
      /publish failed/,
    );

    assert.deepEqual(calls, ["prepare", "publish:7", "stop"]);
  });

  it("keeps the start error primary when the cleanup throws", async () => {
    const calls: string[] = [];

    await assert.rejects(
      startRuntime({
        scope: {},
        origin: MAIN_ORIGIN,
        createRuntime: () =>
          recordingRuntime(calls, {
            failPublish: true,
            cleanup: () => Promise.reject(new Error("stop failed")),
          }),
      }),
      /publish failed/,
    );

    assert.deepEqual(calls, ["prepare", "publish:7", "stop"]);
    const failures = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.equal(failures.length, 1, "the cleanup error stays observable");
    assert.equal(failures[0].error, "Error: stop failed");
  });

  it("keeps the start error primary when the cleanup reports failures", async () => {
    const calls: string[] = [];

    await assert.rejects(
      startRuntime({
        scope: {},
        origin: MAIN_ORIGIN,
        createRuntime: () =>
          recordingRuntime(calls, {
            failPrepare: true,
            cleanup: () =>
              Promise.resolve(reportOf(new Error("dispose failed"))),
          }),
      }),
      /prepare failed/,
    );

    const failures = _getBufferForTesting().filter(
      (entry) => entry.event === "cleanup_failed",
    );
    assert.deepEqual(
      failures.map((entry) => [entry.scope, entry.service, entry.error]),
      [["extension", "service-0", "Error: dispose failed"]],
    );
  });

  it("does not close a runtime that started", async () => {
    const calls: string[] = [];

    await startRuntime({
      scope: {},
      origin: MAIN_ORIGIN,
      createRuntime: () => recordingRuntime(calls),
    });

    assert.deepEqual(calls, ["prepare", "publish:7"]);
  });

  it("flushes startup logs and cleanup_failed warnings when startup fails after logger init", async () => {
    const logDir = makeTmpDir("zoo-runtime-failed-start");
    try {
      initLogger("pi", { logDir });
      log.warn({ hook: "config", event: "startup_warn" });

      await assert.rejects(
        startRuntime({
          scope: {},
          origin: MAIN_ORIGIN,
          createRuntime: () =>
            recordingRuntime([], {
              failPrepare: true,
              cleanup: () =>
                Promise.resolve(reportOf(new Error("dispose failed"))),
            }),
        }),
        /prepare failed/,
      );

      assert.equal(_getBufferForTesting().length, 0);
      const hostPath = path.join(logDir, "pi.log");
      assert.ok(fs.existsSync(hostPath), "host log must be flushed");
      const entries = fs
        .readFileSync(hostPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ["startup_warn", "cleanup_failed"],
      );
      assert.equal(entries[1].error, "Error: dispose failed");
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("flushes cleanup_failed warning even when cleanup throws after logger init", async () => {
    const logDir = makeTmpDir("zoo-runtime-failed-throw");
    try {
      initLogger("opencode", { logDir });

      await assert.rejects(
        startRuntime({
          scope: {},
          origin: MAIN_ORIGIN,
          createRuntime: () =>
            recordingRuntime([], {
              failPublish: true,
              cleanup: () => Promise.reject(new Error("stop threw")),
            }),
        }),
        /publish failed/,
      );

      assert.equal(_getBufferForTesting().length, 0);
      const hostPath = path.join(logDir, "opencode.log");
      assert.ok(fs.existsSync(hostPath), "host log must be flushed");
      const entries = fs
        .readFileSync(hostPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].event, "cleanup_failed");
      assert.equal(entries[0].error, "Error: stop threw");
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});

function recordingPublisher(
  calls: string[],
  options: { failPrepare?: boolean; failPublish?: boolean } = {},
): Publisher<{ value: number }, string> {
  return {
    async prepare() {
      calls.push("prepare");
      if (options.failPrepare === true) throw new Error("prepare failed");
      return { value: 7 };
    },
    publish(prepared) {
      calls.push(`publish:${prepared.value}`);
      if (options.failPublish === true) throw new Error("publish failed");
      return `published:${prepared.value}`;
    },
  };
}

describe("runPublisher", () => {
  it("runs prepare before publish and returns the publication", async () => {
    const calls: string[] = [];
    const publication = await runPublisher(recordingPublisher(calls));

    assert.deepEqual(calls, ["prepare", "publish:7"]);
    assert.equal(publication, "published:7");
  });

  it("awaits a synchronous publication value", async () => {
    const calls: string[] = [];
    const publisher: Publisher<number, number> = {
      async prepare() {
        calls.push("prepare");
        return 3;
      },
      async publish(prepared) {
        calls.push("publish");
        return prepared * 2;
      },
    };

    assert.equal(await runPublisher(publisher), 6);
    assert.deepEqual(calls, ["prepare", "publish"]);
  });

  it("publishes nothing when prepare rejects", async () => {
    const calls: string[] = [];

    await assert.rejects(
      runPublisher(recordingPublisher(calls, { failPrepare: true })),
      /prepare failed/,
    );
    assert.deepEqual(calls, ["prepare"], "publish must not run");
  });

  it("propagates a publish failure", async () => {
    const calls: string[] = [];

    await assert.rejects(
      runPublisher(recordingPublisher(calls, { failPublish: true })),
      /publish failed/,
    );
    assert.deepEqual(calls, ["prepare", "publish:7"], "publish runs once");
  });
});
