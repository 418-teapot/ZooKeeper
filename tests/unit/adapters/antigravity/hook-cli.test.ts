import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateHookEvent,
  evaluatePreToolUse,
  isDirectEntrypoint,
  parseAgentArg,
} from "../../../../src/adapters/antigravity/hook-cli.js";
import type { AntigravityHookConfig } from "../../../../src/adapters/antigravity/types.js";
import type {
  EditRule,
  ShellRule,
} from "../../../../src/core/permissions/permission-rules.js";
import {
  DIRECT_WORK_NUDGE,
  JSON_ERROR_REMINDER_MARKER,
  PLAN_PROGRESS_NUDGE,
  TODO_PROGRESS_NUDGE,
  VERIFY_REMINDER,
} from "../../../../src/core/prompts.js";
import {
  _resetForTesting,
  silenceLogger,
} from "../../../../src/utils/logger.js";

const HOOK_CLI_PATH = fileURLToPath(
  new URL("../../../../src/adapters/antigravity/hook-cli.ts", import.meta.url),
);

const DOLPHIN_SHELL: readonly ShellRule[] = [
  { resource: "git checkout *", effect: "ask" },
  { resource: "git clean *", effect: "ask" },
  { resource: "git commit *", effect: "ask" },
  { resource: "git reset *", effect: "ask" },
  { resource: "git restore *", effect: "ask" },
  { resource: "git stash", effect: "ask" },
  { resource: "rm *", effect: "ask" },
];

const STRICT_SHELL: readonly ShellRule[] = [
  { resource: "git checkout *", effect: "ask" },
  { resource: "git clean *", effect: "deny" },
  { resource: "git commit *", effect: "deny" },
  { resource: "git reset *", effect: "deny" },
  { resource: "git restore *", effect: "deny" },
  { resource: "git stash", effect: "ask" },
  { resource: "rm *", effect: "deny" },
];

const KIWI_SHELL: readonly ShellRule[] = [
  { resource: "git checkout *", effect: "deny" },
  { resource: "git clean *", effect: "deny" },
  { resource: "git commit *", effect: "deny" },
  { resource: "git reset *", effect: "deny" },
  { resource: "git restore *", effect: "deny" },
  { resource: "git stash", effect: "deny" },
  { resource: "rm *", effect: "deny" },
];

const MOLA_EDIT: readonly EditRule[] = [
  { resource: "*", effect: "deny" },
  { resource: "**/*.md", effect: "allow" },
];

const TEST_CONFIG: AntigravityHookConfig = {
  limits: { contextWordLimit: 200, promptWordLimit: 500 },
  agents: {
    dolphin: {
      subagentPrompt: true,
      jsonErrorNudge: true,
      directWorkNudge: true,
      postSubagentNudge: true,
      shellRules: DOLPHIN_SHELL,
    },
    mola: {
      subagentPrompt: true,
      jsonErrorNudge: true,
      shellRules: STRICT_SHELL,
      editRules: MOLA_EDIT,
    },
    beaver: {
      subagentPrompt: true,
      jsonErrorNudge: true,
      postSubagentNudge: true,
      shellRules: DOLPHIN_SHELL,
    },
    lynx: {
      jsonErrorNudge: true,
      shellRules: STRICT_SHELL,
    },
    kiwi: {
      jsonErrorNudge: true,
      shellRules: KIWI_SHELL,
    },
  },
};

function makePostToolUsePayload(
  name: string,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    hookEventName: "PostToolUse",
    toolCall: { id: "call_post_1", name, args: {} },
    result: "",
    error: "",
    cwd: "",
    conversationId: "conv_1",
    rootConversationId: "conv_1",
    transcriptPath: "",
    ...overrides,
  });
}

function makePreInvocationPayload(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    hookEventName: "PreInvocation",
    invocationNum: 2,
    initialNumSteps: 3,
    cwd: "",
    conversationId: "conv_1",
    rootConversationId: "conv_1",
    transcriptPath: "",
    ...overrides,
  });
}

function makePreToolUsePayload(
  name: string,
  args: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    hookEventName: "PreToolUse",
    toolCall: {
      id: "call_1",
      name,
      args,
    },
    ...extra,
  });
}

describe("parseAgentArg", () => {
  it("extracts agent name from --agent flags and returns null otherwise", () => {
    assert.equal(parseAgentArg(["--agent", "dolphin"]), "dolphin");
    assert.equal(
      parseAgentArg(["bun", "zoo-hook.js", "--agent", "mola"]),
      "mola",
    );
    assert.equal(parseAgentArg([]), null);
    assert.equal(parseAgentArg(["--other", "dolphin"]), null);
    assert.equal(parseAgentArg(["--agent"]), null);
    assert.equal(parseAgentArg(["--agent", "   "]), null);
  });
});

describe("evaluatePreToolUse", () => {
  it("gates invoke_subagent only when enabled for that agent", () => {
    const errors: unknown[] = [];
    const badSubagentPayload = makePreToolUsePayload("invoke_subagent", {
      TypeName: "lynx",
      Role: "Codebase Researcher",
      Prompt: "**SUMMARY:** Find foo\n**CONTEXT:** Bar",
    });

    const denyDecision = evaluatePreToolUse(
      badSubagentPayload,
      "dolphin",
      TEST_CONFIG,
      (err) => errors.push(err),
    );
    assert.equal(denyDecision.decision, "deny");
    assert.ok("reason" in denyDecision);
    assert.ok(denyDecision.reason.includes("Subagent prompt format error"));
    assert.ok(denyDecision.reason.includes("ACCEPTANCE"));
    assert.deepEqual(errors, []);

    const disabledDecision = evaluatePreToolUse(
      badSubagentPayload,
      "lynx",
      TEST_CONFIG,
    );
    assert.deepEqual(disabledDecision, { decision: "allow" });

    const validDecision = evaluatePreToolUse(
      makePreToolUsePayload("invoke_subagent", {
        TypeName: "lynx",
        Role: "Codebase Researcher",
        Prompt: [
          "**SUMMARY:** Find auth handlers.",
          "**CONTEXT:** Need locations of login endpoints in src/.",
          "**ACCEPTANCE:** Report file paths and function names.",
        ].join("\n\n"),
      }),
      "dolphin",
      TEST_CONFIG,
    );
    assert.deepEqual(validDecision, { decision: "allow" });

    const emptyPromptDecision = evaluatePreToolUse(
      makePreToolUsePayload("invoke_subagent", {
        TypeName: "lynx",
        Prompt: "",
      }),
      "dolphin",
      TEST_CONFIG,
    );
    assert.equal(emptyPromptDecision.decision, "deny");
  });

  it("isolates dolphin and mola shell and edit decisions independently", () => {
    const molaRm = evaluatePreToolUse(
      makePreToolUsePayload("run_command", { CommandLine: "rm -rf /tmp/x" }),
      "mola",
      TEST_CONFIG,
    );
    assert.equal(molaRm.decision, "deny");

    const molaCommit = evaluatePreToolUse(
      makePreToolUsePayload("run_command", {
        CommandLine: "git commit -m ok",
      }),
      "mola",
      TEST_CONFIG,
    );
    assert.equal(molaCommit.decision, "deny");

    const dolphinRm = evaluatePreToolUse(
      makePreToolUsePayload("run_command", { CommandLine: "rm -rf /tmp/x" }),
      "dolphin",
      TEST_CONFIG,
    );
    assert.equal(dolphinRm.decision, "ask");

    for (const toolName of ["write_file", "edit_file"] as const) {
      const molaDenyTs = evaluatePreToolUse(
        makePreToolUsePayload(
          toolName,
          { Path: "/repo/src/foo.ts" },
          { cwd: "/repo" },
        ),
        "mola",
        TEST_CONFIG,
      );
      assert.equal(molaDenyTs.decision, "deny");
      assert.ok("reason" in molaDenyTs);
      assert.ok(molaDenyTs.reason.includes("src/foo.ts"));

      const molaAllowPlan = evaluatePreToolUse(
        makePreToolUsePayload(
          toolName,
          { Path: "/repo/.zoo/plans/plan.md" },
          { cwd: "/repo" },
        ),
        "mola",
        TEST_CONFIG,
      );
      assert.deepEqual(molaAllowPlan, { decision: "allow" });

      const molaAllowReadme = evaluatePreToolUse(
        makePreToolUsePayload(toolName, { Path: "README.md" }),
        "mola",
        TEST_CONFIG,
      );
      assert.deepEqual(molaAllowReadme, { decision: "allow" });

      const dolphinAllowTs = evaluatePreToolUse(
        makePreToolUsePayload(
          toolName,
          { Path: "/repo/src/foo.ts" },
          { cwd: "/repo" },
        ),
        "dolphin",
        TEST_CONFIG,
      );
      assert.deepEqual(dolphinAllowTs, { decision: "allow" });
    }
  });

  it("returns ask decision when an edit rule resolves to ask", () => {
    const askConfig: AntigravityHookConfig = {
      limits: {},
      agents: {
        beaver: {
          editRules: [{ resource: "config/*.toml", effect: "ask" }],
        },
      },
    };
    const decision = evaluatePreToolUse(
      makePreToolUsePayload(
        "edit_file",
        { Path: "/repo/config/app.toml" },
        { cwd: "/repo" },
      ),
      "beaver",
      askConfig,
    );
    assert.equal(decision.decision, "ask");
    assert.ok("reason" in decision);
    assert.ok(decision.reason.includes("config/*.toml"));
  });

  it("evaluates beaver, lynx, and kiwi per their individual configs", () => {
    assert.equal(
      evaluatePreToolUse(
        makePreToolUsePayload("invoke_subagent", {
          TypeName: "lynx",
          Prompt: "missing sections",
        }),
        "beaver",
        TEST_CONFIG,
      ).decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolUse(
        makePreToolUsePayload("run_command", {
          CommandLine: "echo hi && rm -rf tmp",
        }),
        "beaver",
        TEST_CONFIG,
      ).decision,
      "ask",
    );
    assert.equal(
      evaluatePreToolUse(
        makePreToolUsePayload("run_command", { CommandLine: "rm -rf tmp" }),
        "lynx",
        TEST_CONFIG,
      ).decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolUse(
        makePreToolUsePayload("run_command", { CommandLine: "git stash" }),
        "lynx",
        TEST_CONFIG,
      ).decision,
      "ask",
    );
    assert.equal(
      evaluatePreToolUse(
        makePreToolUsePayload("run_command", {
          CommandLine: "git checkout main",
        }),
        "kiwi",
        TEST_CONFIG,
      ).decision,
      "deny",
    );
  });

  it("fails open when agent name is missing or unknown", () => {
    const rmPayload = makePreToolUsePayload("run_command", {
      CommandLine: "rm -rf /",
    });
    assert.deepEqual(evaluatePreToolUse(rmPayload, null, TEST_CONFIG), {
      decision: "allow",
    });
    assert.deepEqual(evaluatePreToolUse(rmPayload, "", TEST_CONFIG), {
      decision: "allow",
    });
    assert.deepEqual(evaluatePreToolUse(rmPayload, "unknown", TEST_CONFIG), {
      decision: "allow",
    });
  });

  it("allows non-gated tool calls and non-PreToolUse events or omitted args", () => {
    const errors: unknown[] = [];
    assert.deepEqual(
      evaluatePreToolUse(
        makePreToolUsePayload("read_file", { Path: "/tmp/a.txt" }),
        "mola",
        TEST_CONFIG,
        (err) => errors.push(err),
      ),
      { decision: "allow" },
    );
    assert.deepEqual(
      evaluatePreToolUse(
        JSON.stringify({
          hookEventName: "PostToolUse",
          toolCall: {
            id: "1",
            name: "run_command",
            args: { CommandLine: "rm -rf /" },
          },
        }),
        "mola",
        TEST_CONFIG,
      ),
      { decision: "allow" },
    );
    assert.deepEqual(
      evaluatePreToolUse(
        makePreToolUsePayload("run_command", { CommandLine: "   " }),
        "mola",
        TEST_CONFIG,
      ),
      { decision: "allow" },
    );
    assert.deepEqual(
      evaluatePreToolUse(
        makePreToolUsePayload("write_file", { Path: "   " }),
        "mola",
        TEST_CONFIG,
      ),
      { decision: "allow" },
    );
    assert.deepEqual(
      evaluatePreToolUse(
        makePreToolUsePayload("invoke_subagent", { Prompt: 123 }),
        "dolphin",
        TEST_CONFIG,
      ),
      { decision: "allow" },
    );
    assert.deepEqual(errors, []);
  });

  it("fails open and reports error on malformed JSON or invalid payload", () => {
    for (const badInput of ["", "{bad json", "null", "[]", '"str"']) {
      const errors: unknown[] = [];
      const decision = evaluatePreToolUse(
        badInput,
        "dolphin",
        TEST_CONFIG,
        (err) => errors.push(err),
      );
      assert.deepEqual(decision, { decision: "allow" });
      assert.equal(errors.length, 1);
    }

    for (const badPayload of [
      { hookEventName: "PreToolUse" },
      { hookEventName: "PreToolUse", toolCall: null },
      { hookEventName: "PreToolUse", toolCall: [] },
    ]) {
      const errors: unknown[] = [];
      const decision = evaluatePreToolUse(
        JSON.stringify(badPayload),
        "dolphin",
        TEST_CONFIG,
        (err) => errors.push(err),
      );
      assert.deepEqual(decision, { decision: "allow" });
      assert.equal(errors.length, 1);
    }
  });
});

describe("hook-cli direct entrypoint", () => {
  it("detects direct execution only when argv1 matches module path", () => {
    assert.equal(isDirectEntrypoint(import.meta.url, undefined), false);
    assert.equal(isDirectEntrypoint(import.meta.url, ""), false);
  });

  it("exits 0 with allow JSON and writes to stderr on malformed stdin", () => {
    const res = spawnSync("bun", ["run", HOOK_CLI_PATH, "--agent", "mola"], {
      input: "{not-json",
      encoding: "utf-8",
    });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout), { decision: "allow" });
    assert.ok(res.stderr.length > 0);
  });

  it("executes bundled CLI with --agent flag for per-agent decisions and fail-open", async () => {
    const bunGlobal = (
      globalThis as unknown as {
        Bun: {
          build(options: {
            entrypoints: string[];
            target: string;
            format: string;
            minify: boolean;
            define: Record<string, string>;
          }): Promise<{
            success: boolean;
            outputs: readonly { text(): Promise<string> }[];
          }>;
        };
      }
    ).Bun;
    const buildOut = await bunGlobal.build({
      entrypoints: [HOOK_CLI_PATH],
      target: "bun",
      format: "esm",
      minify: false,
      define: {
        __ZOO_HOOK_CONFIG__: JSON.stringify(TEST_CONFIG),
      },
    });
    assert.equal(buildOut.success, true);
    const bundledCode = await buildOut.outputs[0].text();

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-cli-"));
    try {
      const scriptPath = join(scratch, "zoo-hook.js");
      writeFileSync(scriptPath, bundledCode, "utf-8");

      const molaDenyEdit = spawnSync("bun", [scriptPath, "--agent", "mola"], {
        input: makePreToolUsePayload(
          "write_file",
          { Path: "/repo/src/app.ts" },
          { cwd: "/repo" },
        ),
        encoding: "utf-8",
      });
      assert.equal(molaDenyEdit.status, 0);
      assert.equal(molaDenyEdit.stderr, "");
      assert.equal(
        (JSON.parse(molaDenyEdit.stdout) as { decision: string }).decision,
        "deny",
      );

      const dolphinAskShell = spawnSync(
        "bun",
        [scriptPath, "--agent", "dolphin"],
        {
          input: makePreToolUsePayload("run_command", {
            CommandLine: "rm -rf /tmp/x",
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(dolphinAskShell.status, 0);
      assert.equal(dolphinAskShell.stderr, "");
      assert.equal(
        (JSON.parse(dolphinAskShell.stdout) as { decision: string }).decision,
        "ask",
      );

      const noAgentAllow = spawnSync("bun", [scriptPath], {
        input: makePreToolUsePayload("run_command", {
          CommandLine: "rm -rf /tmp/x",
        }),
        encoding: "utf-8",
      });
      assert.equal(noAgentAllow.status, 0);
      assert.deepEqual(JSON.parse(noAgentAllow.stdout), { decision: "allow" });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("evaluateHookEvent PostToolUse", () => {
  before(() => {
    silenceLogger();
  });

  after(() => {
    _resetForTesting();
  });

  it("injects json-error-nudge on result or error and excludes read/shell/search/subagent tools", async () => {
    const resultHit = (await evaluateHookEvent(
      makePostToolUsePayload("mcp_gitlab_create_mr", {
        result: "Failed to parse JSON at position 4",
      }),
      "lynx",
      TEST_CONFIG,
    )) as { overwriteResult?: string };
    assert.ok(resultHit.overwriteResult?.includes(JSON_ERROR_REMINDER_MARKER));

    const errorOnlyHit = (await evaluateHookEvent(
      makePostToolUsePayload("ask_question", {
        result: "",
        error: "SyntaxError: Unexpected token } in JSON",
      }),
      "lynx",
      TEST_CONFIG,
    )) as { overwriteResult?: string };
    assert.ok(
      errorOnlyHit.overwriteResult?.includes(JSON_ERROR_REMINDER_MARKER),
    );

    const dualFieldHit = (await evaluateHookEvent(
      makePostToolUsePayload("update_steps", {
        result: "partial output",
        error: "Invalid JSON: expected '}'",
      }),
      "mola",
      TEST_CONFIG,
    )) as { overwriteResult?: string };
    assert.ok(dualFieldHit.overwriteResult?.startsWith("partial output"));
    assert.ok(
      dualFieldHit.overwriteResult?.includes(JSON_ERROR_REMINDER_MARKER),
    );

    const cleanResult = await evaluateHookEvent(
      makePostToolUsePayload("ask_question", {
        result: "User answered yes",
        error: "non-json notice",
      }),
      "mola",
      TEST_CONFIG,
    );
    assert.deepEqual(cleanResult, {});

    for (const excluded of [
      "read_file",
      "run_command",
      "search_web",
      "invoke_subagent",
    ]) {
      const skipped = await evaluateHookEvent(
        makePostToolUsePayload(excluded, {
          result: "Invalid JSON in file",
          error: "Failed to parse JSON",
        }),
        "dolphin",
        TEST_CONFIG,
      );
      assert.deepEqual(skipped, {});
    }
  });

  it("injects direct-work-nudge with plan and transcript todo progress for dolphin only", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "zoo-ag-direct-"));
    try {
      const plansDir = join(scratch, ".zoo", "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(
        join(plansDir, "active.md"),
        "---\nstatus: executing\nslug: active\n---\n- [x] Step 1\n- [ ] Step 2\n",
        "utf-8",
      );
      const transcriptPath = join(scratch, "transcript_full.jsonl");
      writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: [
                  { title: "One", status: "in_progress" },
                  { title: "Two", status: "pending" },
                ],
              },
            },
          ],
        }),
        "utf-8",
      );

      for (const toolName of ["edit_file", "write_file"]) {
        const res = (await evaluateHookEvent(
          makePostToolUsePayload(toolName, {
            result: "Updated file",
            cwd: scratch,
            transcriptPath,
          }),
          "dolphin",
          TEST_CONFIG,
        )) as { overwriteResult?: string };
        assert.ok(res.overwriteResult?.startsWith("Updated file"));
        assert.ok(res.overwriteResult?.includes(DIRECT_WORK_NUDGE));
        assert.ok(res.overwriteResult?.includes(TODO_PROGRESS_NUDGE));
        assert.ok(res.overwriteResult?.includes("PLAN PROGRESS — active"));
        assert.ok(
          res.overwriteResult?.includes(
            PLAN_PROGRESS_NUDGE.split("\n")[0]
              .replace("{slug}", "active")
              .replace(" ({done}/{total} TODOs completed)", ""),
          ),
        );
      }

      for (const nonOrchestrator of ["mola", "beaver"]) {
        const skipped = await evaluateHookEvent(
          makePostToolUsePayload("edit_file", {
            result: "Updated file",
            cwd: scratch,
            transcriptPath,
          }),
          nonOrchestrator,
          TEST_CONFIG,
        );
        assert.deepEqual(skipped, {});
      }

      const combined = (await evaluateHookEvent(
        makePostToolUsePayload("edit_file", {
          result: "Invalid JSON argument while editing",
          cwd: scratch,
          transcriptPath,
        }),
        "dolphin",
        TEST_CONFIG,
      )) as { overwriteResult?: string };
      assert.equal(
        combined.overwriteResult?.split(DIRECT_WORK_NUDGE).length,
        2,
      );
      assert.equal(
        combined.overwriteResult?.split(JSON_ERROR_REMINDER_MARKER).length,
        2,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("evaluateHookEvent PreInvocation, fail-open, and async CLI", () => {
  before(() => {
    silenceLogger();
  });

  after(() => {
    _resetForTesting();
  });

  it("injects post-subagent-nudge only for trailing subagent messages", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "zoo-ag-preinv-"));
    try {
      const plansDir = join(scratch, ".zoo", "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(
        join(plansDir, "active.md"),
        "---\nstatus: executing\nslug: active\n---\n- [ ] Verify subagent\n",
        "utf-8",
      );

      const trailingSubagent = join(scratch, "subagent.jsonl");
      writeFileSync(
        trailingSubagent,
        [
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            tool_calls: [
              {
                name: "invoke_subagent",
                args: { TypeName: "beaver" },
              },
              {
                name: "update_steps",
                args: {
                  steps: [
                    { title: "One", status: "in_progress" },
                    { title: "Two", status: "pending" },
                  ],
                },
              },
            ],
          }),
          JSON.stringify({
            type: "SYSTEM_MESSAGE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=beaver-1 content=done",
          }),
        ].join("\n"),
        "utf-8",
      );

      const res = (await evaluateHookEvent(
        makePreInvocationPayload({
          cwd: scratch,
          transcriptPath: trailingSubagent,
        }),
        "dolphin",
        TEST_CONFIG,
      )) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      assert.equal(res.injectSteps?.length, 1);
      const injected = res.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      assert.ok(injected.startsWith(VERIFY_REMINDER));
      assert.ok(injected.includes(TODO_PROGRESS_NUDGE));
      assert.ok(injected.includes("PLAN PROGRESS — active"));

      const disabledAgent = await evaluateHookEvent(
        makePreInvocationPayload({
          cwd: scratch,
          transcriptPath: trailingSubagent,
        }),
        "lynx",
        TEST_CONFIG,
      );
      assert.deepEqual(disabledAgent, {});

      const stopOnly = join(scratch, "stop-only.jsonl");
      writeFileSync(
        stopOnly,
        [
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "invoke_subagent", args: { TypeName: "beaver" } },
            ],
          }),
          JSON.stringify({
            type: "SYSTEM_MESSAGE",
            content: "<SYSTEM_MESSAGE>\nContinue without sender",
          }),
        ].join("\n"),
        "utf-8",
      );
      assert.deepEqual(
        await evaluateHookEvent(
          makePreInvocationPayload({ cwd: scratch, transcriptPath: stopOnly }),
          "dolphin",
          TEST_CONFIG,
        ),
        {},
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("ignores step-0 and parent-sent messages in subagent PreInvocation while nudging on child reports", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "zoo-ag-subagent-preinv-"));
    try {
      const stepZeroTranscript = join(scratch, "step-zero.jsonl");
      writeFileSync(
        stepZeroTranscript,
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=dolphin-root content=implement feature",
        }),
        "utf-8",
      );
      assert.deepEqual(
        await evaluateHookEvent(
          makePreInvocationPayload({
            cwd: scratch,
            conversationId: "beaver-1",
            rootConversationId: "dolphin-root",
            transcriptPath: stepZeroTranscript,
          }),
          "beaver",
          TEST_CONFIG,
        ),
        {},
      );

      const parentFollowupTranscript = join(scratch, "parent-followup.jsonl");
      writeFileSync(
        parentFollowupTranscript,
        [
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "invoke_subagent", args: { TypeName: "lynx" } },
            ],
          }),
          JSON.stringify({
            type: "SYSTEM_MESSAGE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:01Z sender=dolphin-root content=new constraint",
          }),
        ].join("\n"),
        "utf-8",
      );
      assert.deepEqual(
        await evaluateHookEvent(
          makePreInvocationPayload({
            cwd: scratch,
            conversationId: "beaver-1",
            rootConversationId: "dolphin-root",
            transcriptPath: parentFollowupTranscript,
          }),
          "beaver",
          TEST_CONFIG,
        ),
        {},
      );

      const childReportTranscript = join(scratch, "child-report.jsonl");
      writeFileSync(
        childReportTranscript,
        [
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "invoke_subagent", args: { TypeName: "lynx" } },
            ],
          }),
          JSON.stringify({
            type: "SYSTEM_MESSAGE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:02Z sender=lynx-1 content=search results",
          }),
        ].join("\n"),
        "utf-8",
      );
      const childRes = (await evaluateHookEvent(
        makePreInvocationPayload({
          cwd: scratch,
          conversationId: "beaver-1",
          rootConversationId: "dolphin-root",
          transcriptPath: childReportTranscript,
        }),
        "beaver",
        TEST_CONFIG,
      )) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      assert.equal(childRes.injectSteps?.length, 1);
      assert.ok(
        childRes.injectSteps?.[0]?.systemMessage?.systemMessage?.startsWith(
          VERIFY_REMINDER,
        ),
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("fails open per event type on malformed or incomplete payloads", async () => {
    const errors: unknown[] = [];
    const onError = (err: unknown) => errors.push(err);

    assert.deepEqual(
      await evaluateHookEvent("{bad json", "dolphin", TEST_CONFIG, onError),
      { decision: "allow" },
    );
    assert.deepEqual(
      await evaluateHookEvent(
        JSON.stringify({ hookEventName: "PreToolUse" }),
        "dolphin",
        TEST_CONFIG,
        onError,
      ),
      { decision: "allow" },
    );
    assert.deepEqual(
      await evaluateHookEvent(
        JSON.stringify({ hookEventName: "PostToolUse" }),
        "dolphin",
        TEST_CONFIG,
        onError,
      ),
      {},
    );
    assert.deepEqual(
      await evaluateHookEvent(
        JSON.stringify({ hookEventName: "UnknownEvent" }),
        "dolphin",
        TEST_CONFIG,
        onError,
      ),
      {},
    );
    assert.equal(errors.length, 3);
  });

  it("executes bundled async CLI for PostToolUse and PreInvocation without stderr noise", async () => {
    const bunGlobal = (
      globalThis as unknown as {
        Bun: {
          build(options: {
            entrypoints: string[];
            target: string;
            format: string;
            minify: boolean;
            define: Record<string, string>;
          }): Promise<{
            success: boolean;
            outputs: readonly { text(): Promise<string> }[];
          }>;
        };
      }
    ).Bun;
    const buildOut = await bunGlobal.build({
      entrypoints: [HOOK_CLI_PATH],
      target: "bun",
      format: "esm",
      minify: false,
      define: {
        __ZOO_HOOK_CONFIG__: JSON.stringify(TEST_CONFIG),
      },
    });
    assert.equal(buildOut.success, true);
    const bundledCode = await buildOut.outputs[0].text();

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-async-cli-"));
    try {
      const scriptPath = join(scratch, "zoo-hook.js");
      writeFileSync(scriptPath, bundledCode, "utf-8");

      const transcriptPath = join(scratch, "transcript_full.jsonl");
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "invoke_subagent", args: { TypeName: "beaver" } },
            ],
          }),
          JSON.stringify({
            type: "SYSTEM_MESSAGE",
            content: "[Message] sender=beaver-1 content=finished",
          }),
        ].join("\n"),
        "utf-8",
      );

      const postRes = spawnSync("bun", [scriptPath, "--agent", "dolphin"], {
        input: makePostToolUsePayload("edit_file", {
          result: "Edited file",
          cwd: scratch,
          transcriptPath,
        }),
        encoding: "utf-8",
      });
      assert.equal(postRes.status, 0);
      assert.equal(postRes.stderr, "");
      const postJson = JSON.parse(postRes.stdout) as {
        overwriteResult?: string;
      };
      assert.ok(postJson.overwriteResult?.includes(DIRECT_WORK_NUDGE));

      const preInvRes = spawnSync("bun", [scriptPath, "--agent", "dolphin"], {
        input: makePreInvocationPayload({
          cwd: scratch,
          transcriptPath,
        }),
        encoding: "utf-8",
      });
      assert.equal(preInvRes.status, 0);
      assert.equal(preInvRes.stderr, "");
      const preInvJson = JSON.parse(preInvRes.stdout) as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      assert.ok(
        preInvJson.injectSteps?.[0]?.systemMessage?.systemMessage?.startsWith(
          VERIFY_REMINDER,
        ),
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
