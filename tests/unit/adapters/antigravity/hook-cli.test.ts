import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluatePreToolUse,
  isDirectEntrypoint,
  parseAgentArg,
} from "../../../../src/adapters/antigravity/hook-cli.js";
import type { AntigravityHookConfig } from "../../../../src/adapters/antigravity/types.js";
import type {
  EditRule,
  ShellRule,
} from "../../../../src/core/permissions/permission-rules.js";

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
      shellRules: DOLPHIN_SHELL,
    },
    mola: {
      subagentPrompt: true,
      shellRules: STRICT_SHELL,
      editRules: MOLA_EDIT,
    },
    beaver: {
      subagentPrompt: true,
      shellRules: DOLPHIN_SHELL,
    },
    lynx: {
      shellRules: STRICT_SHELL,
    },
    kiwi: {
      shellRules: KIWI_SHELL,
    },
  },
};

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
