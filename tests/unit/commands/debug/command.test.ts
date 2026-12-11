import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  buildStartupText,
  handleDebugCommand,
  MAX_CASE_ID_ATTEMPTS,
} from "../../../../src/commands/debug/command.js";
import { unit } from "../../../../src/commands/debug/index.js";
import type {
  AutoDebugDirEntry,
  AutoDebugFs,
  ZdebugExec,
  ZdebugExecResult,
} from "../../../../src/core/autodebug/types.js";
import type { ModeProfile } from "../../../../src/core/config-types.js";
import type { WorkPermit } from "../../../../src/core/lifecycle/index.js";
import type { MessageInjector } from "../../../../src/core/ports/handoff.js";
import type {
  ToastPayload,
  ToolHost,
} from "../../../../src/core/ports/tool-host.js";
import type { CommandUnitDescriptor } from "../../../../src/core/unit.js";
import { _resetForTesting } from "../../../../src/utils/logger.js";
import { composeForTest, facts } from "../../../testkits/compose.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const WORKSPACE = "/workspace/zoo";

const DEBUG_ROOT = `${WORKSPACE}/.zoo/debug`;

const SIGNAL = new AbortController().signal;

const PERMIT: WorkPermit = {
  sessionID: "sess-debug",
  signal: SIGNAL,
  isActive: () => true,
};

function makeFakeFs(names: string[] = []): {
  fs: AutoDebugFs;
  entries: AutoDebugDirEntry[];
} {
  const entries: AutoDebugDirEntry[] = names.map((name) => ({
    name,
    isDirectory: true,
  }));
  return {
    entries,
    fs: {
      listDir: async (path) => (path === DEBUG_ROOT ? entries : []),
    },
  };
}

function expectedTitle(objective: string): string {
  return objective.replace(/\s+/gu, " ").trim();
}

interface FakeCall {
  args: readonly string[];
  cwd: string;
  signal: AbortSignal;
}

function makeFakeExec(options: { result?: ZdebugExecResult; error?: Error }): {
  exec: ZdebugExec;
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  const exec: ZdebugExec = async (args, cwd, signal) => {
    calls.push({ args, cwd, signal });
    if (options.error) throw options.error;
    return options.result ?? { stdout: "", stderr: "", exitCode: 0 };
  };
  return { exec, calls };
}

function makeToolHost(options: { withToast?: boolean } = {}): {
  toolHost: ToolHost;
  notifyCalls: Array<{ sessionID: string; text: string }>;
  toastCalls: Array<{ sessionID: string; toast: ToastPayload }>;
} {
  const notifyCalls: Array<{ sessionID: string; text: string }> = [];
  const toastCalls: Array<{ sessionID: string; toast: ToastPayload }> = [];
  const toolHost: ToolHost = {
    notify: async (sessionID, text) => {
      notifyCalls.push({ sessionID, text });
    },
  };
  if (options.withToast !== false) {
    toolHost.toast = (sessionID, toast) => {
      toastCalls.push({ sessionID, toast });
    };
  }
  return { toolHost, notifyCalls, toastCalls };
}

function makeInjector(options: { error?: Error } = {}): {
  injector: MessageInjector;
  calls: Array<{ sessionID: string; text: string }>;
} {
  const calls: Array<{ sessionID: string; text: string }> = [];
  return {
    calls,
    injector: {
      inject: async (sessionID, text) => {
        calls.push({ sessionID, text });
        if (options.error) throw options.error;
      },
    },
  };
}

function makeDeps(
  overrides: Partial<Parameters<CommandUnitDescriptor["create"]>[0]> = {},
): Parameters<CommandUnitDescriptor["create"]>[0] {
  return {
    limits: {},
    contextConfig: {},
    directory: WORKSPACE,
    resolveAgent: () => undefined,
    ...overrides,
  };
}

function makeUses(): Parameters<CommandUnitDescriptor["create"]>[1] {
  return facts();
}

async function runCommand(
  args: string,
  exec: ZdebugExec,
  toolHost: ToolHost,
  fs: AutoDebugFs = makeFakeFs().fs,
  injector: MessageInjector = makeInjector().injector,
  permit: WorkPermit | undefined = PERMIT,
): Promise<void> {
  try {
    await handleDebugCommand(toolHost, "sess-debug", args, {
      zdebugExec: exec,
      fs,
      directory: WORKSPACE,
      messageInjector: injector,
      signal: permit?.signal ?? new AbortController().signal,
    });
  } catch (err) {
    await toolHost.notify(
      "sess-debug",
      err instanceof Error ? err.message : String(err),
    );
  }
}

afterEach(() => {
  _resetForTesting();
});

describe("/debug unit — auto-debug config gate", () => {
  const PROFILE: ModeProfile = {
    name: "test",
    agents: [],
    skills: [],
    hooks: [],
    tools: [],
    commands: ["debug"],
  };

  it("registers no command while [runtime.autodebug] is absent", () => {
    const result = composeForTest(PROFILE, [unit], makeDeps());
    assert.deepEqual(result.commands, {});
    assert.deepEqual(result.report.skipped, [
      { name: "debug", missing: ["autoDebugConfig"] },
    ]);
  });

  it("registers the command when [runtime.autodebug] is present", () => {
    const result = composeForTest(PROFILE, [unit], {
      ...makeDeps(),
      autoDebugConfig: { maxWakes: 3 },
    });
    assert.deepEqual(result.report.skipped, []);
    assert.equal(result.commands.debug.name, "debug");
  });
});

describe("/debug unit descriptor", () => {
  it("declares a single debug command unit", () => {
    assert.equal(unit.name, "debug");
    assert.equal(unit.kind, "command");
    const contributions = unit.create(makeDeps(), makeUses());
    assert.equal(contributions.kind, "command");
    assert.equal(contributions.commands.length, 1);
    assert.equal(contributions.commands[0].name, "debug");
    assert.ok(contributions.commands[0].description.length > 0);
  });
});

describe("/debug objective passthrough", () => {
  it("forwards the raw arguments verbatim as --objective", async () => {
    const objective =
      '修复  登录 失败：用户 "A" 无法登录 (timeout?)，见 #42 & 日志\t行尾  ';
    const { exec, calls } = makeFakeExec({});
    const { toolHost } = makeToolHost();

    await runCommand(objective, exec, toolHost);

    assert.equal(calls.length, 1);
    const args = calls[0].args;
    const objectiveIndex = args.indexOf("--objective");
    assert.ok(objectiveIndex >= 0, "expected a --objective flag");
    assert.equal(args[objectiveIndex + 1], objective);
    const caseId = args[args.indexOf("case") + 2];
    assert.equal(caseId, "CASE-1");
    assert.deepEqual(
      [...args],
      [
        "case",
        "init",
        caseId,
        "--json",
        "--title",
        expectedTitle(objective),
        "--objective",
        objective,
        "--workspace",
        "/workspace/zoo",
      ],
    );
    assert.equal(calls[0].cwd, WORKSPACE);
  });

  it("passes a long objective to the title without truncation", async () => {
    const objective = `调查${"很长".repeat(40)}的目标`;
    const { exec, calls } = makeFakeExec({});
    const { toolHost } = makeToolHost();

    await runCommand(objective, exec, toolHost);

    const args = calls[0].args;
    const title = args[args.indexOf("--title") + 1];
    assert.equal(title, expectedTitle(objective));
    assert.equal(args[args.indexOf("--objective") + 1], objective);
  });

  it("notifies the new Case id and injects the startup message on success", async () => {
    const { exec, calls } = makeFakeExec({
      result: { stdout: '{"ok":true,"result":{}}', stderr: "", exitCode: 0 },
    });
    const { toolHost, notifyCalls } = makeToolHost();
    const { injector, calls: injectCalls } = makeInjector();

    await runCommand("调查登录失败", exec, toolHost, undefined, injector);

    const caseId = calls[0].args[calls[0].args.indexOf("case") + 2];
    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes(caseId));
    assert.ok(notifyCalls[0].text.includes("已创建调试 Case"));
    assert.equal(injectCalls.length, 1);
    assert.equal(injectCalls[0].sessionID, "sess-debug");
    assert.equal(injectCalls[0].text, buildStartupText(caseId, "调查登录失败"));
    assert.ok(injectCalls[0].text.includes(caseId));
    assert.ok(injectCalls[0].text.includes(".zoo/debug/"));
    assert.ok(injectCalls[0].text.includes("调查登录失败"));
    assert.ok(injectCalls[0].text.includes("auto-debug"));
  });

  it("reports the created Case when the injector is missing", async () => {
    const { exec } = makeFakeExec({});
    const { toolHost, notifyCalls } = makeToolHost();

    await handleDebugCommand(toolHost, "sess-debug", "调查目标", {
      zdebugExec: exec,
      fs: makeFakeFs().fs,
      directory: WORKSPACE,
      messageInjector: undefined,
      signal: SIGNAL,
    });

    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("已创建调试 Case"));
    assert.ok(notifyCalls[0].text.includes("未能自动启动"));
  });

  it("reports the created Case when injection fails", async () => {
    const { exec } = makeFakeExec({});
    const { toolHost, notifyCalls } = makeToolHost();
    const { injector, calls: injectCalls } = makeInjector({
      error: new Error("promptAsync rejected"),
    });

    await runCommand("调查登录失败", exec, toolHost, undefined, injector);

    assert.equal(injectCalls.length, 1);
    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("已创建调试 Case"));
    assert.ok(notifyCalls[0].text.includes("未能自动启动"));
    assert.ok(notifyCalls[0].text.includes("promptAsync rejected"));
    assert.ok(notifyCalls[0].text.includes("auto-debug"));
    assert.ok(!notifyCalls[0].text.includes("已请求立即开始调查"));
  });

  it("toasts the inject failure as a fallback to the notification", async () => {
    const { exec } = makeFakeExec({});
    const { toolHost, notifyCalls, toastCalls } = makeToolHost();
    const { injector } = makeInjector({
      error: new Error("promptAsync rejected"),
    });

    await runCommand("调查登录失败", exec, toolHost, undefined, injector);

    assert.equal(notifyCalls.length, 1);
    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0].sessionID, "sess-debug");
    assert.equal(toastCalls[0].toast.source, "debug");
    assert.equal(toastCalls[0].toast.level, "warning");
    assert.ok(toastCalls[0].toast.text.includes("CASE-1"));
    assert.ok(toastCalls[0].toast.text.includes("未能自动启动"));
    assert.equal(toastCalls[0].toast.text, notifyCalls[0].text);
  });

  it("toasts the failure when no injector is wired", async () => {
    const { exec } = makeFakeExec({});
    const { toolHost, toastCalls } = makeToolHost();

    await handleDebugCommand(toolHost, "sess-debug", "调查目标", {
      zdebugExec: exec,
      fs: makeFakeFs().fs,
      directory: WORKSPACE,
      messageInjector: undefined,
      signal: SIGNAL,
    });

    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0].toast.source, "debug");
    assert.equal(toastCalls[0].toast.level, "warning");
    assert.ok(toastCalls[0].toast.text.includes("未能自动启动"));
  });

  it("does not throw when the host has no toast surface", async () => {
    const { exec } = makeFakeExec({});
    const { toolHost, notifyCalls, toastCalls } = makeToolHost({
      withToast: false,
    });
    const { injector } = makeInjector({
      error: new Error("promptAsync rejected"),
    });

    await assert.doesNotReject(() =>
      runCommand("调查登录失败", exec, toolHost, undefined, injector),
    );

    assert.equal(notifyCalls.length, 1);
    assert.equal(toastCalls.length, 0);
  });
});

describe("/debug startup text path", () => {
  it("renders the Case directory with forward slashes", () => {
    const text = buildStartupText("CASE-7", "调查目标");
    assert.ok(text.includes(".zoo/debug/CASE-7/"));
    assert.ok(!text.includes("\\"));
  });
});

describe("/debug empty arguments", () => {
  it("shows a usage hint and creates no Case", async () => {
    for (const args of ["", "   ", "\n\t "]) {
      const { exec, calls } = makeFakeExec({});
      const { toolHost, notifyCalls } = makeToolHost();

      await runCommand(args, exec, toolHost);

      assert.equal(calls.length, 0, "must not invoke zdebug");
      assert.equal(notifyCalls.length, 1);
      assert.ok(notifyCalls[0].text.includes("用法"));
    }
  });
});

describe("/debug sequential case ids", () => {
  function caseIdOf(args: readonly string[]): string {
    return args[args.indexOf("case") + 2];
  }

  it("starts at CASE-1 when the workspace has no Case", async () => {
    const { fs } = makeFakeFs([]);
    const { exec, calls } = makeFakeExec({});
    const { toolHost } = makeToolHost();

    await runCommand("新目标", exec, toolHost, fs);

    assert.equal(caseIdOf(calls[0].args), "CASE-1");
  });

  it("continues past the highest existing CASE-n", async () => {
    const { fs } = makeFakeFs(["CASE-1", "CASE-3", "not-a-case", "CASE-x"]);
    const { exec, calls } = makeFakeExec({});
    const { toolHost } = makeToolHost();

    await runCommand("新目标", exec, toolHost, fs);

    assert.equal(caseIdOf(calls[0].args), "CASE-4");
  });

  it("rescans and retries when a concurrent Case claims the id", async () => {
    const { fs, entries } = makeFakeFs(["CASE-1", "CASE-3"]);
    const { toolHost } = makeToolHost();
    const calls: FakeCall[] = [];
    let first = true;
    const exec: ZdebugExec = async (args, cwd, signal) => {
      calls.push({ args, cwd, signal });
      if (first) {
        first = false;
        entries.push({ name: "CASE-4", isDirectory: true });
        return {
          stdout: "",
          stderr:
            '{"code":"CASE_EXISTS","details":{},"message":"taken","ok":false}',
          exitCode: 2,
        };
      }
      return { stdout: '{"ok":true,"result":{}}', stderr: "", exitCode: 0 };
    };

    await runCommand("新目标", exec, toolHost, fs);

    assert.equal(calls.length, 2);
    assert.equal(caseIdOf(calls[0].args), "CASE-4");
    assert.equal(caseIdOf(calls[1].args), "CASE-5");
  });

  it("fails after the retry cap instead of spinning", async () => {
    const { fs } = makeFakeFs(["CASE-1"]);
    const { exec, calls } = makeFakeExec({
      result: {
        stdout: "",
        stderr:
          '{"code":"CASE_EXISTS","details":{},"message":"taken","ok":false}',
        exitCode: 2,
      },
    });
    const { toolHost, notifyCalls } = makeToolHost();

    await runCommand("新目标", exec, toolHost, fs);

    assert.equal(calls.length, MAX_CASE_ID_ATTEMPTS);
    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("创建调试 Case 失败"));
    assert.ok(!notifyCalls[0].text.includes("已创建调试 Case"));
  });
});

describe("/debug failure paths", () => {
  it("reports a Chinese error when the binary is unavailable", async () => {
    const { exec, calls } = makeFakeExec({
      error: new Error("spawn zdebug ENOENT"),
    });
    const { toolHost, notifyCalls } = makeToolHost();

    await runCommand("调查登录失败", exec, toolHost);

    assert.equal(calls.length, 1);
    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("zdebug"));
    assert.ok(notifyCalls[0].text.includes("无法运行"));
    assert.ok(!notifyCalls[0].text.includes("已创建调试 Case"));
  });

  it("reports a Chinese error on a non-retryable CLI business error", async () => {
    const { exec, calls } = makeFakeExec({
      result: {
        stdout: "",
        stderr:
          '{"code":"INVALID_ID","details":{},"message":"bad id","ok":false}',
        exitCode: 2,
      },
    });
    const { toolHost, notifyCalls } = makeToolHost();

    await runCommand("调查登录失败", exec, toolHost);

    assert.equal(calls.length, 1);
    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("创建调试 Case 失败"));
    assert.ok(notifyCalls[0].text.includes("INVALID_ID"));
    assert.ok(!notifyCalls[0].text.includes("已创建调试 Case"));
  });

  it("falls back to the exit code when stderr is not an envelope", async () => {
    const { exec } = makeFakeExec({
      result: { stdout: "", stderr: "segfault", exitCode: 7 },
    });
    const { toolHost, notifyCalls } = makeToolHost();

    await runCommand("调查登录失败", exec, toolHost);

    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("退出码 7"));
  });

  it("throws a Chinese error from the bare handler", async () => {
    const { exec } = makeFakeExec({ error: new Error("ENOENT") });
    await assert.rejects(
      () =>
        handleDebugCommand(makeToolHost().toolHost, "sess", "目标", {
          zdebugExec: exec,
          fs: makeFakeFs().fs,
          directory: WORKSPACE,
          messageInjector: undefined,
          signal: SIGNAL,
        }),
      /无法运行 zdebug/,
    );
  });

  it("does not impose a launch timeout on the CLI", async () => {
    const { exec } = makeFakeExec({});
    const { toolHost } = makeToolHost();

    await runCommand("目标", exec, toolHost);
    assert.equal(exec.length, 3, "the port takes args, cwd, and the signal");
  });
});

describe("/debug permit handling", () => {
  it("runs the command when the host admits no permit", async () => {
    const workspace = makeTmpDir("zoo-debug-unit-ws");
    const binDir = makeTmpDir("zoo-debug-unit-bin");
    writeFileSync(
      join(binDir, "zdebug"),
      '#!/usr/bin/env node\nprocess.stdout.write(\'{"ok":true,"result":{}}\');\n',
      "utf8",
    );
    chmodSync(join(binDir, "zdebug"), 0o755);
    const origPath = process.env.PATH;
    process.env.PATH = `${binDir}:${origPath ?? ""}`;
    try {
      const { toolHost, notifyCalls } = makeToolHost();
      const { injector } = makeInjector();
      const contributions = unit.create(
        makeDeps({ directory: workspace, toolHost, messageInjector: injector }),
        makeUses(),
      );
      assert.equal(contributions.kind, "command");
      await contributions.commands[0].handle({
        command: "debug",
        sessionID: "sess-debug",
        arguments: "调查登录失败",
      });

      assert.equal(notifyCalls.length, 1);
      assert.ok(notifyCalls[0].text.includes("已创建调试 Case"));
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      rmSync(binDir, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("forwards the admitted permit's signal to zdebug", async () => {
    const { toolHost, notifyCalls } = makeToolHost();
    const { injector } = makeInjector();
    const contributions = unit.create(
      makeDeps({ toolHost, messageInjector: injector }),
      makeUses(),
    );
    assert.equal(contributions.kind, "command");
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await contributions.commands[0].handle(
      {
        command: "debug",
        sessionID: "sess-debug",
        arguments: "调查登录失败",
      },
      {
        sessionID: "sess-debug",
        signal: controller.signal,
        isActive: () => false,
      },
    );

    assert.equal(notifyCalls.length, 1);
    assert.ok(notifyCalls[0].text.includes("无法运行 zdebug"));
    assert.ok(notifyCalls[0].text.includes("cancelled"));
  });
});
