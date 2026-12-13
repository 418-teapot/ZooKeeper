import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initPluginLogger } from "../../../src/core/config-parse.js";
import {
  _flushForTesting,
  _getBufferForTesting,
  _resetForTesting,
  _setLogPathForTesting,
  ensureLogger,
  flushLogs,
  initLogger,
  log,
  silenceLogger,
} from "../../../src/utils/logger.js";
import { restoreEnv, saveEnv } from "../../testkits/env.js";
import { makeTmpDir } from "../../testkits/tmp.js";

function tmpDir(): string {
  return makeTmpDir("zoo-logger-test");
}

function countLines(filePath: string): number {
  const content = fs.readFileSync(filePath, "utf-8");
  if (content.length === 0) return 0;
  return content.trimEnd().split("\n").length;
}

describe("logger", () => {
  let testDir: string;
  let origZooDebug: string | undefined;

  beforeEach(() => {
    _resetForTesting();
    testDir = tmpDir();
    origZooDebug = saveEnv("ZOO_DEBUG");
    delete process.env.ZOO_DEBUG;
  });

  afterEach(() => {
    restoreEnv("ZOO_DEBUG", origZooDebug);
    _resetForTesting();
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  });

  describe("testing seams", () => {
    it("_resetForTesting resets all module state", () => {
      _setLogPathForTesting("/some/path");
      log.info({ hook: "h", event: "e", sessionId: "s" });
      assert.equal(_getBufferForTesting().length, 1);

      _resetForTesting();

      assert.equal(_getBufferForTesting().length, 0);
    });

    it("_setLogPathForTesting overrides the log file path", () => {
      const logPath = path.join(testDir, "custom.log");
      _setLogPathForTesting(logPath);
      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("_getBufferForTesting returns a snapshot of the buffer", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      log.info({ hook: "h", event: "e", sessionId: "s" });

      const snapshot = _getBufferForTesting();
      assert.equal(snapshot.length, 2);

      _flushForTesting();
      assert.equal(_getBufferForTesting().length, 0);
      assert.equal(snapshot.length, 2);
    });
  });

  describe("Buffer & Flush", () => {
    it("does not write to file when buffer is under 50 entries", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      for (let i = 0; i < 49; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }

      assert.equal(fs.existsSync(logPath), false);
      assert.equal(_getBufferForTesting().length, 49);
    });

    it("auto-flushes when buffer reaches 50 entries", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      for (let i = 0; i < 50; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }

      assert.ok(fs.existsSync(logPath), "file should exist after auto-flush");
      assert.equal(_getBufferForTesting().length, 0);
      assert.equal(countLines(logPath), 50);
    });

    it("_flushForTesting forces flush of partial buffer", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      log.info({ hook: "h", event: "e", sessionId: "s" });
      assert.equal(_getBufferForTesting().length, 2);
      assert.equal(fs.existsSync(logPath), false);

      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
      assert.equal(_getBufferForTesting().length, 0);
      assert.equal(countLines(logPath), 2);
    });

    it("buffer accumulates entries between flushes", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      for (let i = 0; i < 25; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      assert.equal(_getBufferForTesting().length, 25);

      _flushForTesting();
      assert.equal(countLines(logPath), 25);

      for (let i = 0; i < 10; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();
      assert.equal(countLines(logPath), 35);
    });

    it("flushBuffer is a no-op when buffer is empty", () => {
      _flushForTesting();
      assert.equal(_getBufferForTesting().length, 0);
    });
  });

  describe("Level filtering", () => {
    it("filters out 'debug' by default (min level is 'info')", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.debug({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.equal(fs.existsSync(logPath), false);
      assert.equal(_getBufferForTesting().length, 0);
    });

    it("writes 'info' entries", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("writes 'warn' entries", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.warn({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("writes 'error' entries", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.error({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("default level is 'debug' (filtered out by default)", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.debug({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.equal(fs.existsSync(logPath), false);
    });

    it("allows 'debug' when ZOO_DEBUG=1", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      process.env.ZOO_DEBUG = "1";
      log.debug({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("allows 'debug' when ZOO_DEBUG=true", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      process.env.ZOO_DEBUG = "true";
      log.debug({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("allows 'debug' when ZOO_DEBUG=yes", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      process.env.ZOO_DEBUG = "yes";
      log.debug({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
    });

    it("writes only info/warn/error when mixing levels without ZOO_DEBUG", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.debug({ hook: "h", event: "e", sessionId: "s" });
      log.info({ hook: "h", event: "e", sessionId: "s" });
      log.warn({ hook: "h", event: "e", sessionId: "s" });
      log.error({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      const lines = fs.readFileSync(logPath, "utf-8").trimEnd().split("\n");
      assert.equal(lines.length, 3);
      for (const line of lines) {
        const entry = JSON.parse(line);
        assert.notEqual(entry.level, "debug");
      }
    });
  });

  describe("Level methods", () => {
    it("derives the entry level from the method name", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);
      process.env.ZOO_DEBUG = "1";

      log.debug({ hook: "h", event: "e", sessionId: "s" });
      log.info({ hook: "h", event: "e", sessionId: "s" });
      log.warn({ hook: "h", event: "e", sessionId: "s" });
      log.error({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      const levels = fs
        .readFileSync(logPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).level);
      assert.deepEqual(levels, ["debug", "info", "warn", "error"]);
    });

    it("flattens caller fields into the entry top level", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.warn({
        hook: "h",
        event: "e",
        sessionId: "s",
        reason: "boom",
        count: 2,
      });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.equal(parsed.reason, "boom");
      assert.equal(parsed.count, 2);
      assert.equal(
        parsed.extra,
        undefined,
        "caller fields must not be nested under an extra key",
      );
    });
  });

  describe("JSON format", () => {
    it("produces valid JSON for every line", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      for (let i = 0; i < 5; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();

      const lines = fs.readFileSync(logPath, "utf-8").trimEnd().split("\n");
      assert.equal(lines.length, 5);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        assert.ok(parsed);
        assert.equal(typeof parsed.timestamp, "string");
        assert.equal(typeof parsed.level, "string");
        assert.equal(typeof parsed.host, "string");
        assert.equal(typeof parsed.hook, "string");
        assert.equal(typeof parsed.sessionId, "string");
        assert.equal(typeof parsed.event, "string");
      }
    });

    it("has fixed field order: timestamp -> level -> host -> hook -> sessionId -> event", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "my-hook", event: "my-event", sessionId: "sid-123" });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      const keys = Object.keys(parsed);
      assert.deepEqual(keys, [
        "timestamp",
        "level",
        "host",
        "hook",
        "sessionId",
        "event",
      ]);
    });

    it("includes callId as the 7th field when provided", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "h", event: "e", sessionId: "s", callId: "call-456" });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      const keys = Object.keys(parsed);
      assert.deepEqual(keys, [
        "timestamp",
        "level",
        "host",
        "hook",
        "sessionId",
        "event",
        "callId",
      ]);
      assert.equal(parsed.callId, "call-456");
    });

    it("omits callId when not provided", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.equal(parsed.callId, undefined);
    });

    it("appends extra fields at the end", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({
        hook: "h",
        event: "e",
        sessionId: "s",
        myField: "myValue",
        num: 42,
      });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      const keys = Object.keys(parsed);
      assert.equal(keys[keys.length - 2], "myField");
      assert.equal(keys[keys.length - 1], "num");
      assert.equal(parsed.myField, "myValue");
      assert.equal(parsed.num, 42);
    });

    it("keeps the writer-owned fields out of reach of caller fields", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.warn({
        hook: "h",
        event: "e",
        sessionId: "s",
        level: "error",
        timestamp: "fake",
        host: "fake-host",
        custom: "ok",
      });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.equal(parsed.level, "warn");
      assert.notEqual(parsed.timestamp, "fake");
      assert.notEqual(parsed.host, "fake-host");
      assert.equal(parsed.custom, "ok");
    });

    it("timestamp is ISO 8601 UTC format (ends with Z)", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.match(
        parsed.timestamp,
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
    });

    it("includes the correct level value in output", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);

      log.warn({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      const parsed = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.equal(parsed.level, "warn");
    });
  });

  describe("log() before initLogger", () => {
    it("emits a one-time stderr warning and still writes entries", () => {
      const logPath = path.join(testDir, "before-init.log");
      _setLogPathForTesting(logPath);

      const origWrite = process.stderr.write.bind(process.stderr);
      let warningCount = 0;
      process.stderr.write = ((chunk, ..._args) => {
        if (String(chunk).includes("logger used before initLogger")) {
          warningCount += 1;
        }
        return true;
      }) as typeof process.stderr.write;

      try {
        log.info({ hook: "h", event: "e", sessionId: "s" });
        log.info({ hook: "h", event: "e", sessionId: "s" });
        _flushForTesting();

        assert.equal(
          warningCount,
          1,
          "the warning should fire exactly once per process",
        );
        assert.ok(
          fs.existsSync(logPath),
          "entries must still be written after the warning",
        );
        assert.equal(countLines(logPath), 2);
      } finally {
        process.stderr.write = origWrite;
      }
    });
  });

  describe("initLogger", () => {
    it("creates the log directory", () => {
      const newDir = path.join(testDir, "sub", "logs");

      initLogger("opencode", { logDir: newDir });

      assert.ok(fs.existsSync(newDir));
    });

    it("does not error when the log directory already exists", () => {
      const existingDir = path.join(testDir, "existing");
      fs.mkdirSync(existingDir, { recursive: true });

      initLogger("pi", { logDir: existingDir });

      assert.ok(fs.existsSync(existingDir));
    });

    it("expands ~ in logDir to the home directory", () => {
      const expanded = path.join(os.homedir(), ".zoo-test-tilde-expansion");
      try {
        initLogger("opencode", { logDir: "~/.zoo-test-tilde-expansion" });
        assert.ok(fs.existsSync(expanded));
      } finally {
        try {
          fs.rmSync(expanded, { recursive: true, force: true });
        } catch {}
      }
    });

    it("accepts any host name without error", () => {
      initLogger("custom-host", { logDir: testDir });
      assert.ok(fs.existsSync(testDir));
    });

    it("re-init with a different logDir writes to the new directory and resets the primary session", () => {
      const dirA = path.join(testDir, "dirA");
      const dirB = path.join(testDir, "dirB");

      initLogger("opencode", { logDir: dirA });
      log.warn({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      assert.ok(
        fs.existsSync(path.join(dirA, "opencode-sess-1.log")),
        "first init must write to dirA",
      );

      initLogger("pi", { logDir: dirB });
      log.warn({ hook: "config", event: "load_warn" });
      log.warn({ hook: "h", event: "e", sessionId: "sess-2" });
      _flushForTesting();

      assert.ok(
        fs.existsSync(path.join(dirB, "pi-sess-2.log")),
        "re-init must write the new entry to dirB",
      );
      assert.equal(
        countLines(path.join(dirB, "pi-sess-2.log")),
        2,
        "the post-re-init sessionless entry must land in the re-established primary session's file",
      );
      assert.equal(
        fs.existsSync(path.join(dirB, "pi-sess-1.log")),
        false,
        "no stale attribution to the old primary session after re-init",
      );
      assert.equal(
        countLines(path.join(dirA, "opencode-sess-1.log")),
        1,
        "the stale dirA file must not receive the new entry",
      );
    });

    it("re-init under the same host keeps the primary session", () => {
      initLogger("opencode", { logDir: testDir });
      log.warn({ hook: "config", event: "plugin_init" });
      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();

      initLogger("opencode", { logDir: testDir });
      log.warn({ hook: "config", event: "plugin_init" });
      _flushForTesting();

      assert.equal(
        countLines(path.join(testDir, "opencode-sess-1.log")),
        3,
        "the sessionless entry of the second init joins the first init's primary session file",
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode.log")),
        false,
        "sessionless entries never create a host-level file",
      );
    });

    it("re-init without maxFileSize stops rotating", () => {
      initLogger("opencode", { logDir: testDir, maxFileSize: 50 });
      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      assert.ok(
        fs.existsSync(path.join(testDir, "opencode-sess-1.log.1")),
        "first init must rotate at the configured size limit",
      );

      initLogger("opencode", { logDir: testDir });
      log.info({ hook: "h", event: "e", sessionId: "sess-2" });
      _flushForTesting();

      const newShard = path.join(testDir, "opencode-sess-2.log");
      assert.ok(fs.existsSync(newShard), "the new shard must exist");
      assert.equal(
        fs.existsSync(`${newShard}.1`),
        false,
        "no rotation when the re-init omits maxFileSize",
      );
    });

    it("re-init without maxBackups uses simple rotation", () => {
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 50,
        maxBackups: 2,
      });
      for (let i = 0; i < 2; i++) {
        log.info({ hook: "h", event: "e", sessionId: "sess-1" });
        _flushForTesting();
      }
      assert.ok(
        fs.existsSync(path.join(testDir, "opencode-sess-1.log.2")),
        "first init must cascade to .2 with maxBackups 2",
      );

      initLogger("opencode", { logDir: testDir, maxFileSize: 50 });
      for (let i = 0; i < 2; i++) {
        log.info({ hook: "h", event: "e", sessionId: "sess-2" });
        _flushForTesting();
      }

      assert.ok(
        fs.existsSync(path.join(testDir, "opencode-sess-2.log.1")),
        "simple rotation must still produce .1",
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode-sess-2.log.2")),
        false,
        "no cascade when the re-init omits maxBackups",
      );
    });

    it("re-init without retentionDays keeps old files", () => {
      initLogger("opencode", { logDir: testDir, retentionDays: 30 });

      const oldFile = path.join(testDir, "opencode-old.log");
      fs.writeFileSync(oldFile, '{"ts":"old"}\n');
      const past = new Date("2020-01-01").getTime() / 1000;
      fs.utimesSync(oldFile, past, past);

      initLogger("opencode", { logDir: testDir });

      assert.ok(
        fs.existsSync(oldFile),
        "no cleanup when the re-init omits retentionDays",
      );
    });

    it("re-init without logDir writes to the default directory", () => {
      const dirA = path.join(testDir, "dirA");
      const defaultShard = path.join(
        os.homedir(),
        ".zoo",
        "log",
        "pi-sess-default.log",
      );
      try {
        initLogger("opencode", { logDir: dirA });
        log.info({ hook: "h", event: "e", sessionId: "sess-a" });
        _flushForTesting();

        initLogger("pi");
        log.info({ hook: "h", event: "e", sessionId: "sess-default" });
        _flushForTesting();

        assert.equal(
          fs.existsSync(path.join(dirA, "pi-sess-default.log")),
          false,
          "the previous logDir must not receive the new entry",
        );
        assert.ok(
          fs.existsSync(defaultShard),
          "the entry must land in the default directory",
        );
      } finally {
        fs.rmSync(defaultShard, { force: true });
      }
    });

    it("re-init with a new logDir drops the cached shard path", () => {
      const dirA = path.join(testDir, "dirA");
      const dirB = path.join(testDir, "dirB");

      initLogger("opencode", { logDir: dirA });
      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();

      initLogger("opencode", { logDir: dirB });
      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();

      assert.equal(countLines(path.join(dirA, "opencode-sess-1.log")), 1);
      assert.equal(countLines(path.join(dirB, "opencode-sess-1.log")), 1);
    });

    it("repeated init does not start a second flush timer", () => {
      const original = globalThis.setInterval;
      let intervalCalls = 0;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        intervalCalls++;
        return original(...args);
      }) as unknown as typeof setInterval;
      try {
        initLogger("opencode", { logDir: testDir });
        initLogger("pi", { logDir: testDir });
      } finally {
        globalThis.setInterval = original;
      }

      assert.equal(intervalCalls, 1, "one flush timer per process");
    });

    it("works when opts are omitted (no defaults, no rotation/cleanup)", () => {
      initLogger("opencode");

      const logPath = path.join(testDir, "defaults.log");
      _setLogPathForTesting(logPath);
      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();
      assert.ok(fs.existsSync(logPath));
    });

    it("does not rotate when maxFileSize is undefined", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);
      initLogger("opencode", { logDir: testDir, maxBackups: 2 });

      for (let i = 0; i < 10; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
      assert.equal(
        fs.existsSync(`${logPath}.1`),
        false,
        "no rotation when maxFileSize is undefined",
      );
    });

    it("rotates with simple rename when maxBackups is undefined", () => {
      const logPath = path.join(testDir, "test.log");
      _setLogPathForTesting(logPath);
      initLogger("opencode", { logDir: testDir, maxFileSize: 200 });

      for (let i = 0; i < 3; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();

      assert.ok(
        fs.existsSync(`${logPath}.1`),
        "backup .1 should exist after rotation",
      );
      assert.equal(
        fs.existsSync(`${logPath}.2`),
        false,
        ".2 should not exist without maxBackups cascade",
      );
    });

    it("does not cleanup old files when retentionDays is undefined", () => {
      const oldFile = path.join(testDir, "opencode-old.log");
      fs.writeFileSync(oldFile, '{"ts":"old"}\n');
      const past = new Date("2020-01-01").getTime() / 1000;
      fs.utimesSync(oldFile, past, past);

      initLogger("opencode", { logDir: testDir });

      assert.ok(
        fs.existsSync(oldFile),
        "old file should not be deleted without retentionDays",
      );
    });
  });

  describe("ensureLogger", () => {
    it("is a no-op for the host this module already initialised", () => {
      const dir = path.join(testDir, "configured");
      initLogger("opencode", { logDir: dir, maxFileSize: 50 });

      ensureLogger("opencode");

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      assert.ok(
        fs.existsSync(path.join(dir, "opencode-sess-1.log.1")),
        "the configured log directory and rotation survive the bare init",
      );
    });

    it("initialises the host when this module has none", () => {
      const logPath = path.join(testDir, "fresh.log");
      _setLogPathForTesting(logPath);

      ensureLogger("opencode");

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      const entry = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.equal(entry.host, "opencode");
    });

    it("initialises a host this module has not seen yet", () => {
      const logPath = path.join(testDir, "other.log");
      initLogger("pi", { logDir: testDir });
      _setLogPathForTesting(logPath);

      ensureLogger("opencode");

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      const entry = JSON.parse(fs.readFileSync(logPath, "utf-8").trim());
      assert.equal(entry.host, "opencode");
    });

    it("keeps the server entry's rotation when the TUI entry initialises later", () => {
      const logPath = path.join(testDir, "shared.log");
      _setLogPathForTesting(logPath);
      initPluginLogger({ logging: { max_file_size_mb: 0.00001 } }, "opencode");

      ensureLogger("opencode");

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      assert.ok(
        fs.existsSync(`${logPath}.1`),
        "the server entry's rotation config still applies",
      );
    });

    it("applies the server entry's configuration when the TUI entry initialised first", () => {
      const logPath = path.join(testDir, "shared.log");
      _setLogPathForTesting(logPath);
      ensureLogger("opencode");

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      assert.equal(
        fs.existsSync(`${logPath}.1`),
        false,
        "the bare init configures no rotation",
      );

      initPluginLogger({ logging: { max_file_size_mb: 0.00001 } }, "opencode");

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      assert.ok(
        fs.existsSync(`${logPath}.1`),
        "the server entry's config applies after the bare init",
      );
    });
  });

  describe("per-entry sharding", () => {
    it("writes entries with a session id to <host>-<sessionId>.log", () => {
      initLogger("opencode", { logDir: testDir });

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();

      const expectedFile = path.join(testDir, "opencode-sess-1.log");
      assert.ok(fs.existsSync(expectedFile), "session shard file must exist");
      const lines = fs
        .readFileSync(expectedFile, "utf-8")
        .trimEnd()
        .split("\n");
      assert.equal(lines.length, 1);
      const entry = JSON.parse(lines[0]);
      assert.equal(entry.sessionId, "sess-1");
      assert.equal(entry.host, "opencode");
    });

    it("sessionless entries create NO file while no session exists", () => {
      initLogger("opencode", { logDir: testDir });

      log.warn({ hook: "config", event: "load_warn" });
      _flushForTesting();

      assert.equal(
        fs.existsSync(path.join(testDir, "opencode.log")),
        false,
        "no host-level file may be created",
      );
      assert.equal(
        _getBufferForTesting().length,
        1,
        "the sessionless entry must remain buffered",
      );
    });

    it("pi-host entries land in pi-<sessionId>.log", () => {
      initLogger("pi", { logDir: testDir });

      log.error({
        hook: "plugin",
        event: "handler_crashed",
        sessionId: "pi-sess",
      });
      _flushForTesting();

      const expectedFile = path.join(testDir, "pi-pi-sess.log");
      assert.ok(
        fs.existsSync(expectedFile),
        "pi session shard file must exist",
      );
      const lines = fs
        .readFileSync(expectedFile, "utf-8")
        .trimEnd()
        .split("\n");
      assert.equal(lines.length, 1);
      const entry = JSON.parse(lines[0]);
      assert.equal(entry.sessionId, "pi-sess");
      assert.equal(entry.host, "pi");
    });

    it("sessionless entries land in the primary session's file once it emerges", () => {
      initLogger("pi", { logDir: testDir });

      log.warn({ hook: "config", event: "load_warn" });
      log.warn({ hook: "config", event: "load_warn2" });
      log.info({ hook: "plugin", event: "handler", sessionId: "pi-sess" });
      _flushForTesting();

      const primaryFile = path.join(testDir, "pi-pi-sess.log");
      assert.ok(
        fs.existsSync(primaryFile),
        "primary session shard file must exist",
      );
      const lines = fs.readFileSync(primaryFile, "utf-8").trimEnd().split("\n");
      assert.equal(
        lines.length,
        3,
        "both sessionless backlog entries + the sessioned entry",
      );
      const entry = JSON.parse(lines[0]);
      assert.equal(entry.sessionId, "");
      assert.equal(entry.host, "pi");
      assert.equal(
        fs.existsSync(path.join(testDir, "pi.log")),
        false,
        "no host-level file may be created",
      );
    });

    it("a second session does NOT receive the sessionless backlog", () => {
      initLogger("opencode", { logDir: testDir });

      log.warn({ hook: "config", event: "load_warn" });
      log.info({ hook: "h", event: "e", sessionId: "sess-a" });
      log.info({ hook: "h", event: "e", sessionId: "sess-b" });
      _flushForTesting();

      const primaryFile = path.join(testDir, "opencode-sess-a.log");
      const secondFile = path.join(testDir, "opencode-sess-b.log");
      assert.ok(fs.existsSync(primaryFile), "primary shard must exist");
      assert.ok(fs.existsSync(secondFile), "second session shard must exist");
      assert.equal(
        countLines(primaryFile),
        2,
        "sessionless backlog + the sess-a entry",
      );
      assert.equal(
        countLines(secondFile),
        1,
        "only the sess-b entry, never the backlog",
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode.log")),
        false,
        "no host-level file may be created",
      );
    });

    it("groups entries of the same session in one file across flushes", () => {
      initLogger("opencode", { logDir: testDir });

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();
      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      _flushForTesting();

      const expectedFile = path.join(testDir, "opencode-sess-1.log");
      assert.equal(countLines(expectedFile), 2);
    });

    it("splits entries across different session shards", () => {
      initLogger("opencode", { logDir: testDir });

      log.info({ hook: "h", event: "e", sessionId: "sess-a" });
      log.info({ hook: "h", event: "e", sessionId: "sess-b" });
      _flushForTesting();

      assert.equal(
        fs.existsSync(path.join(testDir, "opencode-sess-a.log")),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode-sess-b.log")),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode.log")),
        false,
        "no host-level file may be created",
      );
    });

    it("sessionless entries stay buffered (not dropped) until attribution is possible", () => {
      initLogger("opencode", { logDir: testDir });

      log.warn({ hook: "config", event: "early_warn" });
      log.warn({ hook: "config", event: "early_warn2" });
      assert.equal(_getBufferForTesting().length, 2);

      _flushForTesting();

      assert.equal(_getBufferForTesting().length, 2);
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode.log")),
        false,
        "no host-level file may be created",
      );
    });

    it("timer flush skips directory creation and keeps sessionless entries buffered", () => {
      const original = globalThis.setInterval;
      let timerCallback: (() => void) | undefined;
      globalThis.setInterval = ((
        cb: (...args: unknown[]) => void,
        ...rest: unknown[]
      ) => {
        timerCallback = () => cb();
        return original(cb, ...(rest as [number]));
      }) as unknown as typeof setInterval;

      const logDir = path.join(testDir, "timer-flush-dir");
      try {
        initLogger("opencode", { logDir });
      } finally {
        globalThis.setInterval = original;
      }

      fs.rmSync(logDir, { recursive: true, force: true });
      log.warn({ hook: "config", event: "early_warn" });
      assert.ok(timerCallback, "initLogger must register a flush timer");
      timerCallback();

      assert.equal(
        fs.existsSync(logDir),
        false,
        "timer flush must not create logDir when nothing can be sharded",
      );
      assert.equal(_getBufferForTesting().length, 1);
      assert.equal(fs.existsSync(path.join(logDir, "opencode.log")), false);
    });

    it("never creates a <host>.log file under any session mix", () => {
      initLogger("opencode", { logDir: testDir });

      log.warn({ hook: "config", event: "a" });
      log.info({ hook: "h", event: "e", sessionId: "sess-x" });
      log.warn({ hook: "config", event: "b" });
      log.info({ hook: "h", event: "e", sessionId: "sess-y" });
      _flushForTesting();

      const files = fs.readdirSync(testDir).filter((f) => f.endsWith(".log"));
      assert.ok(
        !files.some((f) => f === "opencode.log" || f === "pi.log"),
        `no host-level file may exist, got: ${files.join(", ")}`,
      );
    });

    it("sanitises a hostile session id so the shard stays inside the log dir", () => {
      initLogger("opencode", { logDir: testDir });

      log.warn({ hook: "h", event: "e", sessionId: "../evil" });
      _flushForTesting();

      const expectedFile = path.join(testDir, "opencode-evil.log");
      assert.ok(
        fs.existsSync(expectedFile),
        "the shard file must be the basename-suffixed file inside the log dir",
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "..", "evil.log")),
        false,
        "no file may be written outside the log dir",
      );
      assert.equal(
        fs.existsSync(path.join(testDir, "opencode-..-evil.log")),
        false,
        "the literal id must not be used as the file name",
      );
      const files = fs.readdirSync(testDir).filter((f) => f.endsWith(".log"));
      assert.deepEqual(files, ["opencode-evil.log"]);
    });

    it("keeps 50+ sessionless entries buffered and auto-flushes them once a session arrives", () => {
      const logDir = path.join(testDir, "backlog-dir");
      initLogger("opencode", { logDir });
      fs.rmSync(logDir, { recursive: true, force: true });

      for (let i = 0; i < 55; i++) {
        log.warn({ hook: "config", event: "early_warn", index: i });
      }

      assert.equal(_getBufferForTesting().length, 55);
      assert.equal(
        fs.existsSync(logDir),
        false,
        "reaching 50 sessionless entries must not create logDir or flush to host file",
      );

      log.info({ hook: "h", event: "session_seen", sessionId: "sess-1" });

      const shardFile = path.join(logDir, "opencode-sess-1.log");
      assert.equal(_getBufferForTesting().length, 0);
      assert.ok(fs.existsSync(shardFile));
      assert.equal(countLines(shardFile), 56);
    });
  });

  describe("flushLogs", () => {
    it("is a no-op before logger initialization", () => {
      const logPath = path.join(testDir, "uninit.log");
      _setLogPathForTesting(logPath);

      log.warn({ hook: "config", event: "early" });
      flushLogs();

      assert.equal(fs.existsSync(logPath), false);
      assert.equal(_getBufferForTesting().length, 1);
    });

    it("writes buffered sessionless entries to <host>.log when no primary session exists", () => {
      const logDir = path.join(testDir, "shutdown-dir");
      initLogger("opencode", { logDir });
      fs.rmSync(logDir, { recursive: true, force: true });

      log.warn({ hook: "config", event: "early_1" });
      log.info({ hook: "plugin", event: "early_2" });
      flushLogs();

      const hostLog = path.join(logDir, "opencode.log");
      assert.ok(
        fs.existsSync(hostLog),
        "flushLogs must write sessionless entries to <host>.log",
      );
      assert.equal(_getBufferForTesting().length, 0);
      const lines = fs.readFileSync(hostLog, "utf-8").trimEnd().split("\n");
      assert.equal(lines.length, 2);
      assert.equal(JSON.parse(lines[0]).event, "early_1");
      assert.equal(JSON.parse(lines[1]).event, "early_2");
    });

    it("respects _setLogPathForTesting when flushing sessionless entries", () => {
      const customPath = path.join(testDir, "override.log");
      _setLogPathForTesting(customPath);
      initLogger("pi", { logDir: testDir });

      log.warn({ hook: "config", event: "early" });
      flushLogs();

      assert.ok(fs.existsSync(customPath));
      assert.equal(fs.existsSync(path.join(testDir, "pi.log")), false);
      assert.equal(countLines(customPath), 1);
      assert.equal(_getBufferForTesting().length, 0);
    });

    it("rotates <host>.log when flushLogs exceeds maxFileSize", () => {
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 120,
        maxBackups: 1,
      });

      log.warn({ hook: "config", event: "early_1" });
      log.warn({ hook: "config", event: "early_2" });
      flushLogs();

      const hostLog = path.join(testDir, "opencode.log");
      assert.ok(
        fs.existsSync(`${hostLog}.1`),
        "fallback <host>.log must rotate at maxFileSize",
      );
    });

    it("writes sessionless entries to the primary session shard when one exists", () => {
      initLogger("opencode", { logDir: testDir });

      log.info({ hook: "h", event: "e", sessionId: "sess-1" });
      log.warn({ hook: "config", event: "late_sessionless" });
      flushLogs();

      assert.equal(fs.existsSync(path.join(testDir, "opencode.log")), false);
      assert.equal(countLines(path.join(testDir, "opencode-sess-1.log")), 2);
    });
  });

  describe("File rotation", () => {
    it("rotates log file when size exceeds maxFileSize", () => {
      const logPath = path.join(testDir, "test.log");

      _setLogPathForTesting(logPath);
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 200,
        maxBackups: 2,
      });

      for (let i = 0; i < 3; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();

      assert.ok(
        fs.existsSync(`${logPath}.1`),
        "backup .1 should exist after rotation",
      );
    });

    it("preserves previous backup when rotating again (cascade: .1 -> .2)", () => {
      const logPath = path.join(testDir, "test.log");

      _setLogPathForTesting(logPath);
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 200,
        maxBackups: 2,
      });

      for (let i = 0; i < 3; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();
      assert.ok(fs.existsSync(`${logPath}.1`));

      for (let i = 0; i < 3; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();

      assert.ok(fs.existsSync(`${logPath}.1`));
      assert.ok(fs.existsSync(`${logPath}.2`));
    });

    it("respects maxBackups limit (does not create .3 when maxBackups=2)", () => {
      const logPath = path.join(testDir, "test.log");

      _setLogPathForTesting(logPath);
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 200,
        maxBackups: 2,
      });

      for (let batch = 0; batch < 3; batch++) {
        for (let i = 0; i < 3; i++) {
          log.info({ hook: "h", event: "e", sessionId: "s" });
        }
        _flushForTesting();
      }

      assert.ok(fs.existsSync(`${logPath}.1`));
      assert.ok(fs.existsSync(`${logPath}.2`));
      assert.equal(
        fs.existsSync(`${logPath}.3`),
        false,
        ".3 should not exist with maxBackups=2",
      );
    });

    it("does not rotate when file size is under maxFileSize", () => {
      const logPath = path.join(testDir, "test.log");

      _setLogPathForTesting(logPath);
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 10240,
        maxBackups: 2,
      });

      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      assert.ok(fs.existsSync(logPath));
      assert.equal(
        fs.existsSync(`${logPath}.1`),
        false,
        "no rotation should happen for small file",
      );
    });

    it("deletes current file on rotation when maxBackups=0", () => {
      const logPath = path.join(testDir, "test.log");

      _setLogPathForTesting(logPath);
      initLogger("opencode", {
        logDir: testDir,
        maxFileSize: 200,
        maxBackups: 0,
      });

      for (let i = 0; i < 3; i++) {
        log.info({ hook: "h", event: "e", sessionId: "s" });
      }
      _flushForTesting();

      assert.equal(
        fs.existsSync(logPath),
        false,
        "current file should be deleted when maxBackups=0",
      );
      assert.equal(
        fs.existsSync(`${logPath}.1`),
        false,
        ".1 backup should not exist when maxBackups=0",
      );
    });
  });

  describe("Cleanup", () => {
    it("removes old log files when retentionDays=0", () => {
      const logFile1 = path.join(testDir, "opencode-session-1.log");
      const logFile2 = path.join(testDir, "opencode-session-1.log.1");
      const piLogFile = path.join(testDir, "pi-session-1.log");
      const piHostFile = path.join(testDir, "pi.log");
      const nonLogFile = path.join(testDir, "other.txt");

      fs.writeFileSync(logFile1, '{"ts":"old"}\n');
      fs.writeFileSync(logFile2, '{"ts":"old"}\n');
      fs.writeFileSync(piLogFile, '{"ts":"old"}\n');
      fs.writeFileSync(piHostFile, '{"ts":"old"}\n');
      fs.writeFileSync(nonLogFile, "not a log file\n");

      const past = new Date("2020-01-01").getTime() / 1000;
      fs.utimesSync(logFile1, past, past);
      fs.utimesSync(logFile2, past, past);
      fs.utimesSync(piLogFile, past, past);
      fs.utimesSync(piHostFile, past, past);
      fs.utimesSync(nonLogFile, past, past);

      initLogger("opencode", { logDir: testDir, retentionDays: 0 });

      assert.equal(
        fs.existsSync(logFile1),
        false,
        "old log file should be deleted",
      );
      assert.equal(
        fs.existsSync(logFile2),
        false,
        "old log backup should be deleted",
      );
      assert.equal(
        fs.existsSync(piLogFile),
        false,
        "old pi session log file should be deleted",
      );
      assert.equal(
        fs.existsSync(piHostFile),
        false,
        "old pi host-level log file should be deleted",
      );
      assert.equal(
        fs.existsSync(nonLogFile),
        true,
        "non-log file should not be deleted",
      );
    });

    it("retains recent log files within retention period", () => {
      const recentFile = path.join(testDir, "opencode-recent.log");
      fs.writeFileSync(recentFile, '{"ts":"recent"}\n');

      initLogger("opencode", { logDir: testDir, retentionDays: 30 });

      assert.ok(
        fs.existsSync(recentFile),
        "recent log file should be retained",
      );
    });

    it("removes old log files for a custom host and escapes regex characters", () => {
      const customSession = path.join(testDir, "custom-host-session-1.log");
      const customBackup = path.join(testDir, "custom-host-session-1.log.1");
      const customHost = path.join(testDir, "custom-host.log");
      const unrelatedLog = path.join(testDir, "unrelated.log");
      const escapedHostLog = path.join(testDir, "my.host+1-s1.log");
      const wildcardTrapLog = path.join(testDir, "myXhost+1-s1.log");
      const past = new Date("2020-01-01").getTime() / 1000;

      for (const file of [
        customSession,
        customBackup,
        customHost,
        unrelatedLog,
        escapedHostLog,
        wildcardTrapLog,
      ]) {
        fs.writeFileSync(file, '{"ts":"old"}\n');
        fs.utimesSync(file, past, past);
      }

      initLogger("custom-host", { logDir: testDir, retentionDays: 0 });

      assert.equal(fs.existsSync(customSession), false);
      assert.equal(fs.existsSync(customBackup), false);
      assert.equal(fs.existsSync(customHost), false);
      assert.equal(fs.existsSync(unrelatedLog), true);

      initLogger("my.host+1", { logDir: testDir, retentionDays: 0 });

      assert.equal(fs.existsSync(escapedHostLog), false);
      assert.equal(
        fs.existsSync(wildcardTrapLog),
        true,
        "regex metacharacters in host must be escaped",
      );
    });
  });

  describe("Silent failure", () => {
    it("log() does not throw when writing to a non-existent directory", () => {
      const badPath = path.join(testDir, "nonexistent-dir", "test.log");
      _setLogPathForTesting(badPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();
      assert.equal(fs.existsSync(badPath), false);
    });

    it("log() does not throw when writing to a read-only file", () => {
      const logPath = path.join(testDir, "test.log");
      fs.writeFileSync(logPath, "");

      fs.chmodSync(logPath, 0o444);
      _setLogPathForTesting(logPath);
      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();

      fs.chmodSync(logPath, 0o644);
    });

    it("_flushForTesting does not throw on I/O error", () => {
      const badPath = path.join("/", "nonexistent-dir", "test.log");
      _setLogPathForTesting(badPath);

      log.info({ hook: "h", event: "e", sessionId: "s" });
      _flushForTesting();
      assert.ok(true);
    });
  });

  describe("silenceLogger", () => {
    it("suppresses stderr warning and buffering until initLogger is called", () => {
      const stderrChunks: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrChunks.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;

      try {
        silenceLogger();
        log.info({ hook: "h", event: "e", sessionId: "s1" });
        assert.deepEqual(_getBufferForTesting(), []);
        assert.deepEqual(stderrChunks, []);

        initLogger("opencode", { logDir: testDir });
        log.info({ hook: "h", event: "e2", sessionId: "s1" });
        assert.equal(_getBufferForTesting().length, 1);
      } finally {
        process.stderr.write = origWrite;
      }
    });
  });
});
