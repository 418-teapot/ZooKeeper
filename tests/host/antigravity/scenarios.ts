import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AntigravityCompileInput,
  BundlePlan,
} from "../../../src/antigravity.js";
import { JSON_ERROR_REMINDER_MARKER } from "../../../src/core/prompts.js";
import {
  type CheckSink,
  materializePlugin,
  runCompileEntrypoint,
} from "./harness.js";

export interface ScenarioContext {
  readonly repoRoot: string;
  readonly agyBinary: string;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly checks: CheckSink;
}

export interface AntigravityScenario {
  readonly id: string;
  readonly title: string;
  readonly risk: string;
  run(ctx: ScenarioContext): void;
}

const ASK_SHELL_RULES = [{ action: "shell", resource: "rm *", effect: "ask" }];

const DENY_GIT_RULES = [
  { action: "shell", resource: "git checkout *", effect: "deny" },
];

function buildPolyInput(repoRoot: string): AntigravityCompileInput {
  return {
    projectDir: repoRoot,
    runtimeState: {
      schemaVersion: 2,
      mode: "poly",
      profile: {
        agents: [
          "dolphin",
          "mola",
          "beaver",
          "lynx",
          "spider",
          "eagle",
          "kiwi",
        ],
        skills: [
          "beaver-tdd",
          "git-commit",
          "kiwi-distill",
          "mola-plan",
          "wiki-query",
        ],
        hooks: [
          "direct-work-nudge",
          "json-error-nudge",
          "post-subagent-nudge",
          "subagent-delegation",
          "subagent-prompt",
          "todo-continuation",
        ],
        tools: ["todo", "compress"],
        commands: ["go", "debug"],
      },
      agents: {
        dolphin: {
          mode: "primary",
          tier: "whale",
          permissions: {
            deny: ["websearch"],
            skills: { "beaver-*": "deny", "kiwi-*": "deny", "mola-*": "deny" },
            rules: ASK_SHELL_RULES,
          },
        },
        mola: {
          mode: "primary",
          tier: "whale",
          permissions: {
            rules: [
              { action: "edit", resource: "*", effect: "deny" },
              { action: "edit", resource: "**/*.md", effect: "allow" },
            ],
            skills: {
              "*": "deny",
              "mola-plan": "allow",
              "wiki-query": "allow",
            },
          },
        },
        beaver: {
          mode: "subagent",
          tier: "ant",
          permissions: {
            deny: ["fetch", "websearch", "ask"],
            skills: {
              "*": "deny",
              "beaver-tdd": "allow",
              "git-commit": "allow",
              "wiki-query": "allow",
            },
          },
        },
        lynx: {
          mode: "subagent",
          tier: "ant",
          permissions: {
            deny: ["edit", "subagent", "ask"],
            skills: { "*": "deny", "wiki-query": "allow" },
          },
        },
        spider: {
          mode: "subagent",
          tier: "ant",
          permissions: {
            deny: ["edit", "shell", "subagent", "ask"],
            skills: { "*": "deny", "wiki-query": "allow" },
          },
        },
        eagle: {
          mode: "subagent",
          tier: "hippo",
          permissions: {
            deny: ["edit", "subagent", "websearch", "ask"],
            skills: { "*": "deny", "wiki-query": "allow" },
          },
        },
        kiwi: {
          mode: "subagent",
          tier: "whale",
          permissions: {
            deny: ["edit", "subagent", "ask"],
            skills: { "*": "deny", "kiwi-*": "allow" },
            rules: DENY_GIT_RULES,
          },
        },
      },
      runtime: {
        validation: { context_word_limit: 200, prompt_word_limit: 500 },
        continuation: { max_wakes: 3 },
      },
    },
    tierMap: { whale: "pro", hippo: "pro", ant: "flash" },
    version: "0.2.21",
  };
}

function compileAndParse(
  repoRoot: string,
  payload: AntigravityCompileInput,
  env: NodeJS.ProcessEnv,
): {
  status: number | null;
  stderr: string;
  plan: BundlePlan | null;
  parseError?: string;
} {
  const res = runCompileEntrypoint(repoRoot, payload, env);
  try {
    const plan = JSON.parse(res.stdout) as BundlePlan;
    return { status: res.status, stderr: res.stderr, plan };
  } catch (err) {
    return {
      status: res.status,
      stderr: res.stderr,
      plan: null,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

interface HookCliResult {
  readonly status: number | null;
  readonly stderr: string;
  readonly data: Record<string, unknown> | null;
  readonly parseError?: string;
}

function runHookCli(
  hookScript: string,
  agent: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): HookCliResult {
  const res = spawnSync("bun", [hookScript, "--agent", agent], {
    input: JSON.stringify(payload),
    encoding: "utf-8",
    env,
  });
  const stderr = res.stderr ?? "";
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return {
        status: res.status,
        stderr,
        data: null,
        parseError: "stdout JSON is not an object",
      };
    }
    return {
      status: res.status,
      stderr,
      data: parsed as Record<string, unknown>,
    };
  } catch (err) {
    return {
      status: res.status,
      stderr,
      data: null,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

function isCleanHook(res: HookCliResult): res is HookCliResult & {
  readonly data: Record<string, unknown>;
} {
  return res.status === 0 && res.stderr === "" && res.data !== null;
}

function formatHookDiag(
  entries: readonly (readonly [string, HookCliResult])[],
): string {
  return entries
    .map(([label, res]) => {
      if (isCleanHook(res)) {
        return `${label}=${String(res.data.decision ?? "ok")}`;
      }
      return `${label}(status=${res.status}, stderr=${JSON.stringify(res.stderr)}, err=${res.parseError ?? "none"})`;
    })
    .join(", ");
}

export const SCENARIOS: readonly AntigravityScenario[] = [
  {
    id: "plugin-validate",
    title: "编译 bundle 落盘并通过 agy plugin validate --strict 校验",
    risk: "plugin.json、agents/*.md、agent-hooks/*.json、hooks/zoo-hook.js 或 mcp_config.json 不符合 Antigravity 严格校验",
    run(ctx) {
      const compiled = compileAndParse(
        ctx.repoRoot,
        buildPolyInput(ctx.repoRoot),
        ctx.env,
      );
      const compileOk =
        compiled.status === 0 &&
        compiled.stderr === "" &&
        compiled.plan !== null;
      ctx.checks.add({
        id: "compile_bundle",
        title: "src/antigravity.ts 成功编译完整 poly bundle",
        status: compileOk,
        detail: compileOk
          ? `writes=${Object.keys(compiled.plan?.writes ?? {}).length}, copies=${Object.keys(compiled.plan?.copies ?? {}).length}`
          : `status=${compiled.status} stderr=${compiled.stderr} err=${compiled.parseError ?? ""}`,
      });
      if (!compileOk || compiled.plan === null) return;

      const pluginDir = join(ctx.workDir, "plugin");
      materializePlugin(pluginDir, compiled.plan, {
        demo: { serverUrl: "https://example.test/mcp" },
      });

      const requiredFiles = [
        "plugin.json",
        "mcp_config.json",
        "hooks/zoo-hook.js",
        "agents/dolphin.md",
        "agents/mola.md",
        "subagents/beaver.md",
        "agent-hooks/dolphin.json",
        "agent-hooks/mola.json",
        "agent-skills/beaver-tdd/SKILL.md",
      ];
      const missing = requiredFiles.filter(
        (rel) => !existsSync(join(pluginDir, rel)),
      );
      ctx.checks.add({
        id: "key_files_present",
        title: "关键插件资产已落盘到隔离目录",
        status: missing.length === 0,
        detail:
          missing.length === 0
            ? `已核验 ${requiredFiles.length} 个关键文件`
            : `缺少文件：${missing.join(", ")}`,
      });

      const valRes = spawnSync(
        ctx.agyBinary,
        ["plugin", "validate", pluginDir, "--strict", "--json"],
        { encoding: "utf-8", env: ctx.env },
      );
      let findings: Array<{ severity?: string; message?: string }> = [];
      let badFindings: Array<{ severity?: string; message?: string }> = [];
      let parseErr: string | undefined;
      try {
        const parsed = JSON.parse(valRes.stdout) as {
          findings?: Array<{ severity?: string; message?: string }>;
        };
        findings = parsed.findings ?? [];
        badFindings = findings.filter(
          (f) => f.severity === "error" || f.severity === "warning",
        );
      } catch (err) {
        parseErr = err instanceof Error ? err.message : String(err);
      }

      const valid =
        valRes.status === 0 &&
        parseErr === undefined &&
        badFindings.length === 0;
      ctx.checks.add({
        id: "agy_strict_validate",
        title: "agy plugin validate --strict --json 退出 0 且无 error/warning",
        status: valid,
        detail: valid
          ? `findings=${findings.length}（仅 note，无 error/warning）`
          : `status=${valRes.status} parseErr=${parseErr ?? "none"} bad=${JSON.stringify(badFindings)} stderr=${valRes.stderr}`,
      });
    },
  },
  {
    id: "hook-cli-e2e",
    title: "已编译 zoo-hook.js 覆盖四大 hook 事件的真实 stdin/stdout 链路",
    risk: "打包后的 hooks/zoo-hook.js 在 PreToolUse、PostToolUse、PreInvocation 或 Stop 行为漂移",
    run(ctx) {
      const compiled = compileAndParse(
        ctx.repoRoot,
        buildPolyInput(ctx.repoRoot),
        ctx.env,
      );
      if (
        compiled.status !== 0 ||
        compiled.stderr !== "" ||
        compiled.plan === null
      ) {
        ctx.checks.add({
          id: "compile_for_hooks",
          title: "编译含 hooks 的 bundle",
          status: false,
          detail: `编译失败：status=${compiled.status} stderr=${compiled.stderr}`,
        });
        return;
      }

      const pluginDir = join(ctx.workDir, "plugin");
      materializePlugin(pluginDir, compiled.plan);
      const hookScript = join(pluginDir, "hooks", "zoo-hook.js");

      // PreToolUse: shell permissions
      const shellAsk = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "PreToolUse",
          toolCall: {
            id: "1",
            name: "run_command",
            args: { CommandLine: "rm -rf /tmp/x" },
          },
        },
        ctx.env,
      );
      const shellDeny = runHookCli(
        hookScript,
        "kiwi",
        {
          hookEventName: "PreToolUse",
          toolCall: {
            id: "2",
            name: "run_command",
            args: { CommandLine: "echo ok && git checkout main" },
          },
        },
        ctx.env,
      );
      const shellAllow = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "PreToolUse",
          toolCall: {
            id: "3",
            name: "run_command",
            args: { CommandLine: "echo ok" },
          },
        },
        ctx.env,
      );
      ctx.checks.add({
        id: "pretooluse_shell",
        title: "PreToolUse shell 规则按 ask/deny/allow 生效",
        status:
          isCleanHook(shellAsk) &&
          shellAsk.data.decision === "ask" &&
          isCleanHook(shellDeny) &&
          shellDeny.data.decision === "deny" &&
          isCleanHook(shellAllow) &&
          shellAllow.data.decision === "allow",
        detail: formatHookDiag([
          ["ask", shellAsk],
          ["deny", shellDeny],
          ["allow", shellAllow],
        ]),
      });

      // PreToolUse: mola edit .ts deny vs .md allow
      const editDeny = runHookCli(
        hookScript,
        "mola",
        {
          hookEventName: "PreToolUse",
          cwd: "/repo",
          toolCall: {
            id: "4",
            name: "write_file",
            args: { Path: "/repo/src/app.ts" },
          },
        },
        ctx.env,
      );
      const editAllow = runHookCli(
        hookScript,
        "mola",
        {
          hookEventName: "PreToolUse",
          cwd: "/repo",
          toolCall: {
            id: "5",
            name: "edit_file",
            args: { Path: "/repo/.zoo/plans/spec.md" },
          },
        },
        ctx.env,
      );
      ctx.checks.add({
        id: "pretooluse_mola_edit",
        title: "PreToolUse mola 拒绝改写 .ts 且放行 .md",
        status:
          isCleanHook(editDeny) &&
          editDeny.data.decision === "deny" &&
          isCleanHook(editAllow) &&
          editAllow.data.decision === "allow",
        detail: formatHookDiag([
          ["ts", editDeny],
          ["md", editAllow],
        ]),
      });

      // PreToolUse: invoke_subagent 3-section validation
      const subDeny = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "PreToolUse",
          toolCall: {
            id: "6",
            name: "invoke_subagent",
            args: { Prompt: "**SUMMARY:** Only summary" },
          },
        },
        ctx.env,
      );
      const subAllow = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "PreToolUse",
          toolCall: {
            id: "7",
            name: "invoke_subagent",
            args: {
              Prompt:
                "**SUMMARY:** Find file.\n\n**CONTEXT:** Context.\n\n**ACCEPTANCE:** Report path.",
            },
          },
        },
        ctx.env,
      );
      ctx.checks.add({
        id: "pretooluse_subagent_prompt",
        title: "PreToolUse invoke_subagent 校验三段式结构",
        status:
          isCleanHook(subDeny) &&
          subDeny.data.decision === "deny" &&
          typeof subDeny.data.reason === "string" &&
          subDeny.data.reason.includes("CONTEXT") &&
          isCleanHook(subAllow) &&
          subAllow.data.decision === "allow",
        detail: formatHookDiag([
          ["incomplete", subDeny],
          ["complete", subAllow],
        ]),
      });

      // Fixtures for PostToolUse / PreInvocation / Stop
      const fixtureDir = join(ctx.workDir, "fixtures");
      mkdirSync(fixtureDir, { recursive: true });
      const transcriptFull = join(fixtureDir, "transcript_full.jsonl");
      writeFileSync(
        transcriptFull,
        `${[
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "invoke_subagent", args: { TypeName: "beaver" } },
            ],
          }),
          JSON.stringify({
            type: "SYSTEM_MESSAGE",
            content: "[Message] sender=beaver-1 content=done",
          }),
        ].join("\n")}\n`,
        "utf-8",
      );

      // PostToolUse: json-error-nudge & direct-work-nudge
      const jsonErr = runHookCli(
        hookScript,
        "mola",
        {
          hookEventName: "PostToolUse",
          cwd: fixtureDir,
          transcriptPath: transcriptFull,
          result: "",
          error: "Invalid JSON arguments",
          toolCall: { id: "8", name: "update_steps", args: {} },
        },
        ctx.env,
      );
      const directWork = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "PostToolUse",
          cwd: fixtureDir,
          transcriptPath: transcriptFull,
          result: "Updated file",
          error: "",
          toolCall: { id: "9", name: "edit_file", args: {} },
        },
        ctx.env,
      );
      const jsonOverwrite =
        isCleanHook(jsonErr) && typeof jsonErr.data.overwriteResult === "string"
          ? jsonErr.data.overwriteResult
          : "";
      const directOverwrite =
        isCleanHook(directWork) &&
        typeof directWork.data.overwriteResult === "string"
          ? directWork.data.overwriteResult
          : "";
      const postOk =
        isCleanHook(jsonErr) &&
        jsonOverwrite.includes(JSON_ERROR_REMINDER_MARKER) &&
        isCleanHook(directWork) &&
        directOverwrite.includes("你刚刚直接修改了文件");
      ctx.checks.add({
        id: "posttooluse_nudges",
        title:
          "PostToolUse json-error-nudge 与 direct-work-nudge 返回 overwriteResult",
        status: postOk,
        detail: postOk
          ? `jsonLen=${jsonOverwrite.length}, directLen=${directOverwrite.length}`
          : formatHookDiag([
              ["jsonErr", jsonErr],
              ["directWork", directWork],
            ]),
      });

      // PreInvocation: post-subagent-nudge
      const preInv = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "PreInvocation",
          cwd: fixtureDir,
          transcriptPath: transcriptFull,
        },
        ctx.env,
      );
      const injectSteps =
        isCleanHook(preInv) && Array.isArray(preInv.data.injectSteps)
          ? (preInv.data.injectSteps as Array<{
              systemMessage?: { systemMessage?: string };
            }>)
          : [];
      const injectedText = injectSteps[0]?.systemMessage?.systemMessage ?? "";
      const preInvOk =
        isCleanHook(preInv) && injectedText.includes("子 agent 声称完成了工作");
      ctx.checks.add({
        id: "preinvocation_post_subagent",
        title: "PreInvocation 读取 transcript_full.jsonl 返回 injectSteps",
        status: preInvOk,
        detail: preInvOk
          ? `steps=${injectSteps.length}, textLen=${injectedText.length}`
          : formatHookDiag([["preInv", preInv]]),
      });

      // Stop: todo-continuation continue & allow gates
      const stopTranscript = join(fixtureDir, "stop_transcript.jsonl");
      writeFileSync(
        stopTranscript,
        `${JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "update_steps",
              args: { steps: [{ title: "Real step", status: "pending" }] },
            },
          ],
        })}\n`,
        "utf-8",
      );
      const stopContinue = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "Stop",
          executionNum: 1,
          fullyIdle: true,
          terminationReason: "NO_TOOL_CALL",
          cwd: fixtureDir,
          transcriptPath: stopTranscript,
        },
        ctx.env,
      );
      const stopNotIdle = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "Stop",
          executionNum: 1,
          fullyIdle: false,
          terminationReason: "NO_TOOL_CALL",
          cwd: fixtureDir,
          transcriptPath: stopTranscript,
        },
        ctx.env,
      );
      const stopBudgetExhausted = runHookCli(
        hookScript,
        "dolphin",
        {
          hookEventName: "Stop",
          executionNum: 3,
          fullyIdle: true,
          terminationReason: "NO_TOOL_CALL",
          cwd: fixtureDir,
          transcriptPath: stopTranscript,
        },
        ctx.env,
      );
      ctx.checks.add({
        id: "stop_todo_continuation",
        title: "Stop 触发 continue 并按 fullyIdle/maxWakes 门禁放行 allow",
        status:
          isCleanHook(stopContinue) &&
          stopContinue.data.decision === "continue" &&
          typeof stopContinue.data.reason === "string" &&
          stopContinue.data.reason.includes("Real step") &&
          isCleanHook(stopNotIdle) &&
          stopNotIdle.data.decision === "allow" &&
          isCleanHook(stopBudgetExhausted) &&
          stopBudgetExhausted.data.decision === "allow",
        detail: formatHookDiag([
          ["wake", stopContinue],
          ["notIdle", stopNotIdle],
          ["maxWakes", stopBudgetExhausted],
        ]),
      });
    },
  },
  {
    id: "invalid-and-rejected",
    title: "缺失 dolphin 导出为空且非法运行态被入口严格拒绝",
    risk: "无效 profile 误导出部分文件或非法 runtimeState 绕过入口校验",
    run(ctx) {
      const missingDolphinInput: AntigravityCompileInput = {
        projectDir: ctx.repoRoot,
        runtimeState: {
          schemaVersion: 2,
          mode: "poly",
          profile: {
            agents: ["mola"],
            skills: ["wiki-query"],
            hooks: ["subagent-prompt"],
            tools: [],
            commands: [],
          },
          agents: {
            mola: { mode: "primary", tier: "whale", permissions: {} },
          },
        },
        tierMap: { whale: "pro" },
        version: "0.2.21",
      };
      const invalidRes = compileAndParse(
        ctx.repoRoot,
        missingDolphinInput,
        ctx.env,
      );
      const invalidOk =
        invalidRes.status === 0 &&
        invalidRes.stderr === "" &&
        invalidRes.plan !== null &&
        Object.keys(invalidRes.plan.writes).length === 0 &&
        Object.keys(invalidRes.plan.copies).length === 0 &&
        !Object.hasOwn(invalidRes.plan.writes, "plugin.json") &&
        invalidRes.plan.warnings.some((w) => w.includes("dolphin"));
      ctx.checks.add({
        id: "missing_dolphin_empty_bundle",
        title: "缺失 dolphin 的 poly 配置输出干净 JSON、无导出且含 warning",
        status: invalidOk,
        detail: invalidOk
          ? `warning=${invalidRes.plan?.warnings[0] ?? ""}`
          : `status=${invalidRes.status} stderr=${invalidRes.stderr} err=${invalidRes.parseError ?? ""} writes=${Object.keys(invalidRes.plan?.writes ?? {}).join(",")}`,
      });

      const malformedInput = {
        projectDir: ctx.repoRoot,
        runtimeState: {},
        tierMap: null,
        version: null,
      } as unknown as AntigravityCompileInput;
      const rejectedRes = runCompileEntrypoint(
        ctx.repoRoot,
        malformedInput,
        ctx.env,
      );
      const rejectedOk =
        rejectedRes.status !== null &&
        rejectedRes.status !== 0 &&
        rejectedRes.stdout === "" &&
        rejectedRes.stderr.includes("schemaVersion");
      ctx.checks.add({
        id: "malformed_runtime_rejected",
        title: "空 runtimeState {} 被 src/antigravity.ts 严格校验以非 0 拒绝",
        status: rejectedOk,
        detail: rejectedOk
          ? `status=${rejectedRes.status}`
          : `status=${rejectedRes.status} stdout=${rejectedRes.stdout} stderr=${rejectedRes.stderr}`,
      });
    },
  },
];
