import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentsComponent,
  renderAgentMarkdown,
  resolveAntigravityTools,
} from "../../../../src/adapters/antigravity/agents.js";
import { compileAntigravityBundle } from "../../../../src/adapters/antigravity/compile.js";
import { PLUGIN_SCHEMA } from "../../../../src/adapters/antigravity/manifest.js";
import type {
  AntigravityCompileInput,
  AntigravityRuntimeState,
  BundlePlan,
} from "../../../../src/adapters/antigravity/types.js";
import {
  isDirectEntrypoint,
  runAntigravityCompileJson,
} from "../../../../src/antigravity.js";
import { definePromptAgent, defineSkill } from "../../../../src/core/unit.js";
import {
  _resetForTesting,
  silenceLogger,
} from "../../../../src/utils/logger.js";

beforeEach(() => {
  silenceLogger();
});

afterEach(() => {
  _resetForTesting();
});

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));

function makeSkillUnit(name: string) {
  return defineSkill({
    name,
    needs: [],
    create: () => ({ kind: "skill", skills: [{ name }] }),
  });
}

function polyRuntimeState(
  overrides: Partial<AntigravityRuntimeState> = {},
): AntigravityRuntimeState {
  return {
    schemaVersion: 2,
    mode: "poly",
    profile: {
      agents: ["dolphin", "mola", "beaver", "lynx", "spider", "eagle", "kiwi"],
      skills: [
        "beaver-tdd",
        "git-commit",
        "kiwi-distill",
        "mola-plan",
        "wiki-query",
      ],
      hooks: ["auto-debug", "context-pruning", "json-error-nudge"],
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
          skills: { "*": "deny", "mola-plan": "allow", "wiki-query": "allow" },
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
        },
      },
    },
    runtime: {},
    ...overrides,
  };
}

function polyInput(
  overrides: Partial<AntigravityCompileInput> = {},
): AntigravityCompileInput {
  return {
    projectDir: REPO_ROOT,
    runtimeState: polyRuntimeState(),
    tierMap: {
      whale: "pro",
      hippo: "pro",
      ant: "flash",
    },
    version: "0.2.21",
    ...overrides,
  };
}

describe("resolveAntigravityTools", () => {
  it("always returns an explicit tool allowlist and gates subagent tools", () => {
    const fullPrimary = resolveAntigravityTools("primary", {
      rules: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "edit", resource: "**/*.md", effect: "allow" },
      ],
    });
    assert.ok(fullPrimary.includes("write_file"));
    assert.ok(fullPrimary.includes("run_command"));
    assert.ok(fullPrimary.includes("search_web"));
    assert.ok(fullPrimary.includes("invoke_subagent"));
    assert.ok(fullPrimary.includes("update_steps"));

    const noSearchPrimary = resolveAntigravityTools(
      "primary",
      { deny: ["websearch"] },
      false,
    );
    assert.ok(!noSearchPrimary.includes("search_web"));
    assert.ok(!noSearchPrimary.includes("invoke_subagent"));
    assert.ok(!noSearchPrimary.includes("manage_subagents"));
    assert.ok(noSearchPrimary.includes("write_file"));

    const spiderTools = resolveAntigravityTools("subagent", {
      deny: ["edit", "shell", "subagent", "ask"],
    });
    assert.deepEqual(spiderTools, ["read_file", "search_web", "send_message"]);
  });
});

describe("renderAgentMarkdown", () => {
  it("serializes frontmatter fields, agents, skills, hooks, and prompt body", () => {
    const md = renderAgentMarkdown({
      name: "beaver",
      description: "代码实现",
      mainAgent: false,
      subagent: true,
      prompt: "Body text\n\n",
      model: "flash",
      tools: ["read_file", "invoke_subagent"],
      agents: ["./lynx.md", "./spider.md"],
      skills: ["../agent-skills/beaver-tdd"],
      hooks: ["../agent-hooks/beaver.json"],
    });
    assert.ok(md.includes('description: "代码实现"'));
    assert.ok(md.includes("mainAgent: false\nsubagent: true\nmodel: flash"));
    assert.ok(md.includes("tools:\n  - read_file\n  - invoke_subagent"));
    assert.ok(md.includes("agents:\n  - ./lynx.md\n  - ./spider.md"));
    assert.ok(md.includes("skills:\n  - ../agent-skills/beaver-tdd"));
    assert.ok(md.includes("hooks:\n  - ../agent-hooks/beaver.json"));
    assert.ok(md.endsWith("Body text\n"));
  });
});

describe("compileAntigravityBundle", () => {
  it("splits primary agents and subagents with isolated delegation, skills, and per-agent hooks", async () => {
    const out = await compileAntigravityBundle(polyInput());
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity 插件: 7 agents, 5 skills, 7 hooks",
    ]);
    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agent-hooks/beaver.json",
      "agent-hooks/dolphin.json",
      "agent-hooks/eagle.json",
      "agent-hooks/kiwi.json",
      "agent-hooks/lynx.json",
      "agent-hooks/mola.json",
      "agent-hooks/spider.json",
      "agents/dolphin.md",
      "agents/mola.md",
      "hooks/zoo-hook.js",
      "plugin.json",
      "subagents/beaver.md",
      "subagents/eagle.md",
      "subagents/kiwi.md",
      "subagents/lynx.md",
      "subagents/spider.md",
    ]);
    assert.deepEqual(out.copies, {
      "agent-skills/beaver-tdd": resolve(REPO_ROOT, "skills", "beaver-tdd"),
      "agent-skills/git-commit": resolve(REPO_ROOT, "skills", "git-commit"),
      "agent-skills/kiwi-distill": resolve(REPO_ROOT, "skills", "kiwi-distill"),
      "agent-skills/mola-plan": resolve(REPO_ROOT, "skills", "mola-plan"),
      "agent-skills/wiki-query": resolve(REPO_ROOT, "skills", "wiki-query"),
    });
    assert.deepEqual(out.cleans, [
      { dir: "agents", suffix: ".md", backup: true },
      { dir: "subagents", suffix: ".md", backup: true },
      { dir: "agent-skills", suffix: null, backup: true },
      { dir: ".", suffix: "hooks.json", backup: true },
      { dir: "agent-hooks", suffix: null, backup: true },
      { dir: "hooks", suffix: null, backup: true },
    ]);

    const manifest = JSON.parse(out.writes["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.$schema, PLUGIN_SCHEMA);
    assert.equal(manifest.name, "zookeeper");
    assert.equal(
      manifest.description,
      "ZooKeeper multi-agent orchestration plugin exported from config.toml.",
    );
    assert.equal(manifest.version, "0.2.21");

    const dolphinMd = out.writes["agents/dolphin.md"];
    assert.ok(!dolphinMd.includes("search_web"));
    assert.ok(dolphinMd.includes("  - ../subagents/beaver.md"));
    assert.ok(dolphinMd.includes("  - ../subagents/kiwi.md"));
    assert.ok(dolphinMd.includes("  - ../agent-skills/git-commit"));
    assert.ok(!dolphinMd.includes("beaver-tdd"));
    assert.ok(!dolphinMd.includes("kiwi-distill"));
    assert.ok(!dolphinMd.includes("mola-plan"));

    const molaMd = out.writes["agents/mola.md"];
    assert.ok(molaMd.includes("tools:\n  - read_file\n  - write_file"));
    assert.ok(
      molaMd.includes(
        "agents:\n  - ../subagents/lynx.md\n  - ../subagents/spider.md",
      ),
    );
    assert.ok(!molaMd.includes("../subagents/beaver.md"));
    assert.ok(
      molaMd.includes(
        "skills:\n  - ../agent-skills/mola-plan\n  - ../agent-skills/wiki-query",
      ),
    );

    const beaverMd = out.writes["subagents/beaver.md"];
    assert.ok(beaverMd.includes("agents:\n  - ./lynx.md\n  - ./spider.md"));
    assert.ok(!beaverMd.includes("beaver.md"));
    assert.ok(!beaverMd.includes("eagle.md"));
    assert.ok(beaverMd.includes("  - ../agent-skills/beaver-tdd"));
    assert.ok(!beaverMd.includes("kiwi-distill"));

    const spiderMd = out.writes["subagents/spider.md"];
    assert.ok(!spiderMd.includes("agents:"));
    assert.ok(spiderMd.includes("skills:\n  - ../agent-skills/wiki-query"));
    assert.ok(
      spiderMd.includes(
        "tools:\n  - read_file\n  - search_web\n  - send_message",
      ),
    );

    const kiwiMd = out.writes["subagents/kiwi.md"];
    assert.ok(kiwiMd.includes("skills:\n  - ../agent-skills/kiwi-distill"));
  });

  it("skips compress-usage and auto-debug skills when companion units or capabilities are absent", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin"],
          skills: ["auto-debug", "compress-usage", "git-commit"],
          tools: ["compress", "decompress"],
        },
      },
    });
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity 插件: 1 agent, 1 skill, 1 hook",
    ]);
    assert.deepEqual(out.copies, {
      "agent-skills/git-commit": resolve(REPO_ROOT, "skills", "git-commit"),
    });
    const dolphinMd = out.writes["agents/dolphin.md"];
    assert.ok(dolphinMd.includes("skills:\n  - ../agent-skills/git-commit"));
    assert.ok(!dolphinMd.includes("auto-debug"));
    assert.ok(!dolphinMd.includes("compress-usage"));
  });

  it("compiles mono profile without subagents, agents list, or invoke_subagent", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        mode: "mono",
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin", "mola"],
          skills: [],
        },
      },
      version: null,
    });
    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agent-hooks/dolphin.json",
      "agent-hooks/mola.json",
      "agents/dolphin.md",
      "agents/mola.md",
      "hooks/zoo-hook.js",
      "plugin.json",
    ]);
    assert.deepEqual(out.copies, {});
    assert.deepEqual(out.cleans, [
      { dir: "agents", suffix: ".md", backup: true },
      { dir: "subagents", suffix: ".md", backup: true },
      { dir: "agent-skills", suffix: null, backup: true },
      { dir: ".", suffix: "hooks.json", backup: true },
      { dir: "agent-hooks", suffix: null, backup: true },
      { dir: "hooks", suffix: null, backup: true },
    ]);
    assert.deepEqual(out.notices, ["Antigravity 插件: 2 agents, 2 hooks"]);
    assert.ok(!out.writes["agents/dolphin.md"].includes("<Agents>"));
    assert.ok(out.writes["agents/dolphin.md"].includes("独立交付代理"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("invoke_subagent"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("agents:"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("skills:"));
    assert.ok(
      out.writes["agents/dolphin.md"].includes(
        "hooks:\n  - ../agent-hooks/dolphin.json",
      ),
    );
    assert.ok(!out.writes["agents/mola.md"].includes("<Agents>"));
    assert.ok(!out.writes["agents/mola.md"].includes("invoke_subagent"));
    assert.ok(out.writes["agents/mola.md"].includes("write_file"));
    assert.ok(
      out.writes["agents/mola.md"].includes(
        "hooks:\n  - ../agent-hooks/mola.json",
      ),
    );

    const manifest = JSON.parse(out.writes["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(
      manifest.description,
      "ZooKeeper multi-agent orchestration plugin exported from config.toml.",
    );
    assert.equal(manifest.version, undefined);
  });

  it("exports nothing and emits a clear warning when orchestrator selection is invalid", async () => {
    const base = polyInput();
    const missingOrchestrator = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["mola"],
          skills: ["wiki-query"],
        },
      },
    });
    assert.deepEqual(missingOrchestrator.writes, {});
    assert.deepEqual(missingOrchestrator.copies, {});
    assert.deepEqual(missingOrchestrator.cleans, []);
    assert.deepEqual(missingOrchestrator.notices, []);
    assert.ok(missingOrchestrator.warnings.some((w) => w.includes("dolphin")));

    const nonPrimaryOrchestrator = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin"],
          skills: [],
        },
        agents: {
          dolphin: { mode: "subagent", tier: "whale", permissions: {} },
        },
      },
    });
    assert.deepEqual(nonPrimaryOrchestrator.writes, {});
    assert.deepEqual(nonPrimaryOrchestrator.copies, {});
    assert.deepEqual(nonPrimaryOrchestrator.cleans, []);
    assert.deepEqual(nonPrimaryOrchestrator.notices, []);
    assert.ok(
      nonPrimaryOrchestrator.warnings.some((w) => w.includes("dolphin")),
    );
  });

  it("warns and skips invalid configs, fails closed on bad skill rules, and copies only referenced skills", async () => {
    const units = [
      definePromptAgent("dolphin", "Dolphin prompt", "Orchestrator"),
      definePromptAgent("good", "Good prompt", "Good role"),
      definePromptAgent("no-model", "No model prompt", "No model"),
      definePromptAgent("deny-all", "Deny all prompt", "Deny all"),
      definePromptAgent("bad-skill", "Bad skill prompt", "Bad skill"),
      definePromptAgent("no-desc", "No description prompt"),
      definePromptAgent("bad-mode", "Bad mode prompt", "Bad mode"),
      definePromptAgent("missing-cfg", "Missing cfg prompt", "Missing"),
      definePromptAgent("unmapped-tier", "Unmapped prompt", "Unmapped"),
      makeSkillUnit("s-allow"),
      makeSkillUnit("s-ask"),
      makeSkillUnit("s-unused"),
    ];
    const out = await compileAntigravityBundle(
      {
        projectDir: ".",
        runtimeState: {
          schemaVersion: 2,
          mode: "poly",
          profile: {
            agents: [
              "dolphin",
              "good",
              "no-model",
              "deny-all",
              "bad-skill",
              "no-desc",
              "bad-mode",
              "missing-cfg",
              "unmapped-tier",
              "unknown-agent",
            ],
            skills: ["s-allow", "s-ask", "s-unused"],
            hooks: [],
            tools: [],
            commands: [],
          },
          agents: {
            dolphin: {
              mode: "primary",
              tier: null,
              permissions: { skills: "deny" },
            },
            good: {
              mode: "primary",
              tier: "bad_tier",
              permissions: {
                skills: { bad: 123, "s-ask": "ask", "s-unused": "deny" },
              },
            },
            "no-model": {
              mode: "subagent",
              tier: null,
              permissions: { skills: { "s-unused": "deny" } },
            },
            "deny-all": {
              mode: "subagent",
              tier: null,
              permissions: { skills: "deny" },
            },
            "bad-skill": {
              mode: "subagent",
              tier: null,
              permissions: { skills: 123 },
            },
            "no-desc": {
              mode: "subagent",
              tier: null,
              permissions: {},
            },
            "bad-mode": {
              mode: "invalid",
              tier: null,
              permissions: {},
            },
            "unmapped-tier": {
              mode: "subagent",
              tier: "unknown_tier",
              permissions: { skills: "deny" },
            },
          },
        },
        tierMap: { bad_tier: "ultra" },
        version: "1.0.0",
      },
      { units },
    );

    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agents/dolphin.md",
      "agents/good.md",
      "plugin.json",
      "subagents/bad-skill.md",
      "subagents/deny-all.md",
      "subagents/no-model.md",
      "subagents/unmapped-tier.md",
    ]);
    assert.deepEqual(Object.keys(out.copies).sort(), [
      "agent-skills/s-allow",
      "agent-skills/s-ask",
    ]);
    assert.ok(!out.writes["agents/good.md"].includes("model:"));
    assert.ok(out.writes["agents/good.md"].includes("../agent-skills/s-allow"));
    assert.ok(!out.writes["agents/good.md"].includes("s-ask"));
    assert.ok(!out.writes["subagents/no-model.md"].includes("model:"));
    assert.ok(
      out.writes["subagents/no-model.md"].includes("../agent-skills/s-ask"),
    );
    assert.ok(!out.writes["subagents/deny-all.md"].includes("skills:"));
    assert.ok(!out.writes["subagents/bad-skill.md"].includes("skills:"));
    assert.ok(out.warnings.some((w) => w.includes("ultra")));
    assert.ok(
      out.warnings.some((w) => w.includes("[agents.good.permissions.skills]")),
    );
    assert.ok(
      out.warnings.some((w) =>
        w.includes("[agents.bad-skill.permissions.skills]"),
      ),
    );
    assert.ok(out.warnings.some((w) => w.includes("no-desc")));
    assert.ok(out.warnings.some((w) => w.includes("bad-mode")));
    assert.ok(out.warnings.some((w) => w.includes("missing-cfg")));
    assert.ok(out.warnings.some((w) => w.includes("unknown_tier")));
    assert.ok(out.warnings.some((w) => w.includes("unknown-agent")));
  });

  it("omits plugin.json, copies, and cleans when no agents are exported", async () => {
    const out = await compileAntigravityBundle(
      {
        projectDir: REPO_ROOT,
        runtimeState: {
          schemaVersion: 2,
          mode: "poly",
          profile: {
            agents: ["dolphin"],
            skills: ["git-commit", "nonexistent-skill"],
            hooks: [],
            tools: [],
            commands: [],
          },
          agents: {
            dolphin: { mode: "primary", tier: null, permissions: {} },
          },
        },
        tierMap: null,
        version: null,
      },
      {
        units: [
          definePromptAgent("dolphin", "Prompt without description"),
          makeSkillUnit("git-commit"),
        ],
      },
    );
    assert.deepEqual(out.writes, {});
    assert.deepEqual(out.copies, {});
    assert.deepEqual(out.cleans, []);
    assert.deepEqual(out.notices, []);
    assert.ok(out.warnings.some((w) => w.includes("tier_map")));
    assert.ok(out.warnings.some((w) => w.includes("nonexistent-skill")));
  });

  it("exports per-agent agent-hooks/*.json and hooks/zoo-hook.js without root hooks.json", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          hooks: [
            "auto-debug",
            "context-pruning",
            "direct-work-nudge",
            "json-error-nudge",
            "post-subagent-nudge",
            "reply-strip",
            "subagent-delegation",
            "subagent-prompt",
            "todo-continuation",
          ],
        },
        runtime: {
          validation: { context_word_limit: 200, prompt_word_limit: 500 },
        },
      },
    });
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity 插件: 7 agents, 5 skills, 7 hooks",
    ]);
    assert.ok(!Object.hasOwn(out.writes, "hooks.json"));
    assert.ok(Object.hasOwn(out.writes, "agent-hooks/dolphin.json"));
    assert.ok(Object.hasOwn(out.writes, "agent-hooks/mola.json"));
    assert.ok(Object.hasOwn(out.writes, "agent-hooks/beaver.json"));
    assert.ok(Object.hasOwn(out.writes, "agent-hooks/spider.json"));
    assert.ok(Object.hasOwn(out.writes, "hooks/zoo-hook.js"));
    assert.ok(!Object.hasOwn(out.writes, "hooks/config.json"));

    const dolphinHook = JSON.parse(
      out.writes["agent-hooks/dolphin.json"],
    ) as Record<string, unknown>;
    assert.deepEqual(dolphinHook, {
      "zookeeper-dolphin": {
        enabled: true,
        PreToolUse: [
          {
            matcher: "^invoke_subagent$",
            hooks: [
              {
                type: "command",
                command: "bun ../hooks/zoo-hook.js --agent dolphin",
                timeout: 10,
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher:
              "^(write_file|edit_file|ask_question|update_steps|manage_task|manage_subagents|send_message|mcp_.*)$",
            hooks: [
              {
                type: "command",
                command: "bun ../hooks/zoo-hook.js --agent dolphin",
                timeout: 10,
              },
            ],
          },
        ],
        PreInvocation: [
          {
            type: "command",
            command: "bun ../hooks/zoo-hook.js --agent dolphin",
            timeout: 10,
          },
        ],
      },
    });

    const molaHook = JSON.parse(out.writes["agent-hooks/mola.json"]) as {
      "zookeeper-mola": { PreToolUse: Array<{ matcher: string }> };
    };
    assert.deepEqual(
      molaHook["zookeeper-mola"].PreToolUse.map((entry) => entry.matcher),
      ["^invoke_subagent$", "^(write_file|edit_file)$"],
    );

    assert.ok(
      out.writes["agents/dolphin.md"].includes(
        "hooks:\n  - ../agent-hooks/dolphin.json",
      ),
    );
    assert.ok(
      out.writes["subagents/beaver.md"].includes(
        "hooks:\n  - ../agent-hooks/beaver.json",
      ),
    );
    assert.ok(
      out.writes["subagents/spider.md"].includes(
        "hooks:\n  - ../agent-hooks/spider.json",
      ),
    );

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-test-"));
    try {
      const hooksDir = join(scratch, "hooks");
      const agentHooksDir = join(scratch, "agent-hooks");
      mkdirSync(hooksDir, { recursive: true });
      mkdirSync(agentHooksDir, { recursive: true });
      writeFileSync(
        join(hooksDir, "zoo-hook.js"),
        out.writes["hooks/zoo-hook.js"],
        "utf-8",
      );

      const denyRes = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "dolphin"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "1",
              name: "invoke_subagent",
              args: { Prompt: "**SUMMARY:** Only summary" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(denyRes.status, 0);
      assert.equal(denyRes.stderr, "");
      const denyJson = JSON.parse(denyRes.stdout) as {
        decision: string;
        reason?: string;
      };
      assert.equal(denyJson.decision, "deny");
      assert.ok(denyJson.reason?.includes("CONTEXT"));

      const allowRes = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "dolphin"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "2",
              name: "invoke_subagent",
              args: {
                Prompt:
                  "**SUMMARY:** Find file.\n\n**CONTEXT:** Context.\n\n**ACCEPTANCE:** Report path.",
              },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(allowRes.status, 0);
      assert.equal(allowRes.stderr, "");
      assert.deepEqual(JSON.parse(allowRes.stdout), { decision: "allow" });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    assert.match(out.writes["hooks/zoo-hook.js"], /contextWordLimit:\s*200/);
    assert.match(out.writes["hooks/zoo-hook.js"], /promptWordLimit:\s*500/);
  });

  it("formats singular/plural single-line notices across partial and extensible components", async () => {
    const base = polyInput();

    const oneEach = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin"],
          skills: ["git-commit"],
          hooks: [],
        },
        agents: {
          ...base.runtimeState.agents,
          dolphin: {
            ...base.runtimeState.agents.dolphin,
            permissions: {
              ...base.runtimeState.agents.dolphin.permissions,
              rules: [{ action: "shell", resource: "rm *", effect: "deny" }],
            },
          },
        },
      },
    });
    assert.deepEqual(oneEach.notices, [
      "Antigravity 插件: 1 agent, 1 skill, 1 hook",
    ]);

    const hooksOnly = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: [],
          skills: [],
          hooks: ["subagent-prompt"],
        },
      },
    });
    assert.deepEqual(hooksOnly.writes, {});
    assert.deepEqual(hooksOnly.notices, []);

    const custom = await compileAntigravityBundle(base, {
      components: [
        {
          name: "rules",
          compile: () => ({
            writes: { "rules/a.md": "a" },
            summary: [
              { singular: "rule", count: 0 },
              { singular: "rule", count: 2 },
              { singular: "mcp", plural: "mcp", count: 2 },
            ],
          }),
        },
        {
          name: "extra-hooks",
          compile: () => ({
            writes: { "hooks/a.js": "" },
            summary: [{ singular: "hook", count: 1 }],
          }),
        },
        {
          name: "more-hooks",
          compile: () => ({
            writes: { "hooks/b.js": "" },
            summary: [{ singular: "hook", count: 1 }],
          }),
        },
      ],
    });
    assert.deepEqual(custom.notices, [
      "Antigravity 插件: 2 rules, 2 mcp, 2 hooks",
    ]);

    const emptyWrites = await compileAntigravityBundle(base, {
      components: [
        {
          name: "noop",
          compile: () => ({
            summary: [{ singular: "rule", count: 3 }],
          }),
        },
      ],
    });
    assert.deepEqual(emptyWrites.notices, []);
  });

  it("emits isolated per-agent hooks for subagent-prompt, shell, and edit in poly mode", async () => {
    const base = polyInput();
    const askAll = [
      { action: "shell", resource: "git checkout *", effect: "ask" },
      { action: "shell", resource: "git clean *", effect: "ask" },
      { action: "shell", resource: "git commit *", effect: "ask" },
      { action: "shell", resource: "git reset *", effect: "ask" },
      { action: "shell", resource: "git restore *", effect: "ask" },
      { action: "shell", resource: "git stash", effect: "ask" },
      { action: "shell", resource: "rm *", effect: "ask" },
    ];
    const strictMix = [
      { action: "shell", resource: "git checkout *", effect: "ask" },
      { action: "shell", resource: "git clean *", effect: "deny" },
      { action: "shell", resource: "git commit *", effect: "deny" },
      { action: "shell", resource: "git reset *", effect: "deny" },
      { action: "shell", resource: "git restore *", effect: "deny" },
      { action: "shell", resource: "git stash", effect: "ask" },
      { action: "shell", resource: "rm *", effect: "deny" },
    ];
    const denyAll = askAll.map((r) => ({ ...r, effect: "deny" }));

    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          hooks: [...base.runtimeState.profile.hooks, "subagent-prompt"],
        },
        agents: {
          ...base.runtimeState.agents,
          dolphin: {
            ...base.runtimeState.agents.dolphin,
            permissions: {
              ...base.runtimeState.agents.dolphin.permissions,
              rules: askAll,
            },
          },
          mola: {
            ...base.runtimeState.agents.mola,
            permissions: {
              ...base.runtimeState.agents.mola.permissions,
              rules: [
                ...strictMix,
                { action: "edit", resource: "*", effect: "deny" },
                { action: "edit", resource: "**/*.md", effect: "allow" },
              ],
            },
          },
          beaver: {
            ...base.runtimeState.agents.beaver,
            permissions: {
              ...base.runtimeState.agents.beaver.permissions,
              rules: askAll,
            },
          },
          lynx: {
            ...base.runtimeState.agents.lynx,
            permissions: {
              ...base.runtimeState.agents.lynx.permissions,
              rules: strictMix,
            },
          },
          kiwi: {
            ...base.runtimeState.agents.kiwi,
            permissions: {
              ...base.runtimeState.agents.kiwi.permissions,
              rules: denyAll,
            },
          },
        },
      },
    });

    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity 插件: 7 agents, 5 skills, 7 hooks",
    ]);
    assert.ok(!Object.hasOwn(out.writes, "hooks.json"));
    assert.ok(Object.hasOwn(out.writes, "agent-hooks/spider.json"));
    assert.ok(Object.hasOwn(out.writes, "agent-hooks/eagle.json"));
    assert.ok(
      out.writes["subagents/spider.md"].includes(
        "hooks:\n  - ../agent-hooks/spider.json",
      ),
    );

    const readMatchers = (name: string) => {
      const parsed = JSON.parse(
        out.writes[`agent-hooks/${name}.json`],
      ) as Record<
        string,
        {
          PreToolUse: Array<{
            matcher: string;
            hooks: Array<{ command: string }>;
          }>;
        }
      >;
      const group = Object.values(parsed)[0];
      for (const entry of group.PreToolUse) {
        assert.equal(
          entry.hooks[0].command,
          `bun ../hooks/zoo-hook.js --agent ${name}`,
        );
      }
      return group.PreToolUse.map((entry) => entry.matcher);
    };

    assert.deepEqual(readMatchers("dolphin"), [
      "^invoke_subagent$",
      "^run_command$",
    ]);
    assert.deepEqual(readMatchers("mola"), [
      "^invoke_subagent$",
      "^run_command$",
      "^(write_file|edit_file)$",
    ]);
    assert.deepEqual(readMatchers("beaver"), [
      "^invoke_subagent$",
      "^run_command$",
    ]);
    assert.deepEqual(readMatchers("lynx"), ["^run_command$"]);
    assert.deepEqual(readMatchers("kiwi"), ["^run_command$"]);

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-shell-"));
    try {
      const hooksDir = join(scratch, "hooks");
      const agentHooksDir = join(scratch, "agent-hooks");
      mkdirSync(hooksDir, { recursive: true });
      mkdirSync(agentHooksDir, { recursive: true });
      writeFileSync(
        join(hooksDir, "zoo-hook.js"),
        out.writes["hooks/zoo-hook.js"],
        "utf-8",
      );

      const dolphinAsk = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "dolphin"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "1",
              name: "run_command",
              args: { CommandLine: "rm -rf tmp" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(dolphinAsk.status, 0);
      assert.equal(dolphinAsk.stderr, "");
      assert.equal(
        (JSON.parse(dolphinAsk.stdout) as { decision: string }).decision,
        "ask",
      );

      const molaDenyTs = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "mola"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            cwd: "/repo",
            toolCall: {
              id: "2",
              name: "edit_file",
              args: { Path: "/repo/src/app.ts" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(molaDenyTs.status, 0);
      assert.equal(
        (JSON.parse(molaDenyTs.stdout) as { decision: string }).decision,
        "deny",
      );

      const molaAllowMd = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "mola"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            cwd: "/repo",
            toolCall: {
              id: "3",
              name: "write_file",
              args: { Path: "/repo/.zoo/plans/spec.md" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(molaAllowMd.status, 0);
      assert.deepEqual(JSON.parse(molaAllowMd.stdout), { decision: "allow" });

      const kiwiDeny = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "kiwi"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "4",
              name: "run_command",
              args: { CommandLine: "echo ok && git checkout main" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(kiwiDeny.status, 0);
      assert.equal(
        (JSON.parse(kiwiDeny.stdout) as { decision: string }).decision,
        "deny",
      );

      const beaverAsk = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "beaver"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "5",
              name: "run_command",
              args: { CommandLine: "rm -rf tmp" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(beaverAsk.status, 0);
      assert.equal(
        (JSON.parse(beaverAsk.stdout) as { decision: string }).decision,
        "ask",
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("emits run_command hook in mono mode without subagent-prompt and skips shell-denied or invalid rules once", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        mode: "mono",
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin", "mola"],
          skills: [],
          hooks: ["auto-debug"],
        },
        agents: {
          ...base.runtimeState.agents,
          dolphin: {
            ...base.runtimeState.agents.dolphin,
            permissions: {
              deny: ["shell"],
              rules: [{ action: "shell", resource: "ls *", effect: "deny" }],
            },
          },
          mola: {
            ...base.runtimeState.agents.mola,
            permissions: {
              rules: [
                { action: "shell", resource: "rm *", effect: "deny" },
                { action: "shell", resource: "", effect: "deny" },
              ],
            },
          },
        },
      },
    });

    const ruleWarnings = out.warnings.filter((w) =>
      w.includes("[agents.mola.permissions.rules][1]"),
    );
    assert.equal(ruleWarnings.length, 1);
    assert.deepEqual(out.notices, ["Antigravity 插件: 2 agents, 1 hook"]);
    assert.ok(!Object.hasOwn(out.writes, "hooks.json"));
    assert.ok(!Object.hasOwn(out.writes, "agent-hooks/dolphin.json"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("hooks:"));
    assert.ok(
      out.writes["agents/mola.md"].includes(
        "hooks:\n  - ../agent-hooks/mola.json",
      ),
    );
    const molaHook = JSON.parse(out.writes["agent-hooks/mola.json"]) as {
      "zookeeper-mola": { PreToolUse: Array<{ matcher: string }> };
    };
    assert.deepEqual(
      molaHook["zookeeper-mola"].PreToolUse.map((entry) => entry.matcher),
      ["^run_command$"],
    );

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-mono-"));
    try {
      const hooksDir = join(scratch, "hooks");
      const agentHooksDir = join(scratch, "agent-hooks");
      mkdirSync(hooksDir, { recursive: true });
      mkdirSync(agentHooksDir, { recursive: true });
      writeFileSync(
        join(hooksDir, "zoo-hook.js"),
        out.writes["hooks/zoo-hook.js"],
        "utf-8",
      );

      const subagentSkipped = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "mola"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "1",
              name: "invoke_subagent",
              args: { Prompt: "x" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.deepEqual(JSON.parse(subagentSkipped.stdout), {
        decision: "allow",
      });

      const molaDeny = spawnSync(
        "bun",
        ["../hooks/zoo-hook.js", "--agent", "mola"],
        {
          cwd: agentHooksDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              id: "2",
              name: "run_command",
              args: { CommandLine: "rm -rf build" },
            },
          }),
          encoding: "utf-8",
        },
      );
      assert.equal(
        (JSON.parse(molaDeny.stdout) as { decision: string }).decision,
        "deny",
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("omits hooks frontmatter when agentsComponent is compiled without hooksComponent", async () => {
    const out = await compileAntigravityBundle(polyInput(), {
      components: [agentsComponent],
    });
    assert.ok(!Object.hasOwn(out.writes, "agent-hooks/mola.json"));
    assert.ok(!Object.hasOwn(out.writes, "hooks/zoo-hook.js"));
    assert.ok(!out.writes["agents/mola.md"].includes("hooks:"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("hooks:"));
  });

  it("wires json-error-nudge, direct-work-nudge, and post-subagent-nudge per agent while keeping auto-debug gated", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          skills: ["auto-debug", "git-commit"],
          hooks: [
            "auto-debug",
            "direct-work-nudge",
            "json-error-nudge",
            "post-subagent-nudge",
            "subagent-prompt",
          ],
        },
      },
    });

    assert.ok(!Object.hasOwn(out.copies, "agent-skills/auto-debug"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("auto-debug"));

    const dolphinHook = JSON.parse(out.writes["agent-hooks/dolphin.json"]) as {
      "zookeeper-dolphin": {
        enabled: boolean;
        PreToolUse?: Array<{ matcher: string }>;
        PostToolUse?: Array<{ matcher: string }>;
        PreInvocation?: Array<{
          type: string;
          command: string;
          timeout: number;
        }>;
      };
    };
    assert.deepEqual(
      dolphinHook["zookeeper-dolphin"].PreToolUse?.map((e) => e.matcher),
      ["^invoke_subagent$"],
    );
    assert.deepEqual(
      dolphinHook["zookeeper-dolphin"].PostToolUse?.map((e) => e.matcher),
      [
        "^(write_file|edit_file|ask_question|update_steps|manage_task|manage_subagents|send_message|mcp_.*)$",
      ],
    );
    assert.deepEqual(dolphinHook["zookeeper-dolphin"].PreInvocation, [
      {
        type: "command",
        command: "bun ../hooks/zoo-hook.js --agent dolphin",
        timeout: 10,
      },
    ]);

    const spiderHook = JSON.parse(out.writes["agent-hooks/spider.json"]) as {
      "zookeeper-spider": {
        enabled: boolean;
        PreToolUse?: unknown;
        PostToolUse?: Array<{ matcher: string }>;
        PreInvocation?: unknown;
      };
    };
    assert.equal(spiderHook["zookeeper-spider"].PreToolUse, undefined);
    assert.equal(spiderHook["zookeeper-spider"].PreInvocation, undefined);
    assert.equal(spiderHook["zookeeper-spider"].PostToolUse?.length, 1);

    const directOnly = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin", "mola", "beaver"],
          skills: [],
          hooks: ["direct-work-nudge"],
        },
        agents: {
          ...base.runtimeState.agents,
          mola: {
            ...base.runtimeState.agents.mola,
            permissions: {
              skills: base.runtimeState.agents.mola.permissions.skills,
            },
          },
        },
      },
    });
    assert.ok(Object.hasOwn(directOnly.writes, "agent-hooks/dolphin.json"));
    assert.ok(!Object.hasOwn(directOnly.writes, "agent-hooks/mola.json"));
    assert.ok(!Object.hasOwn(directOnly.writes, "agent-hooks/beaver.json"));
    const directDolphin = JSON.parse(
      directOnly.writes["agent-hooks/dolphin.json"],
    ) as {
      "zookeeper-dolphin": { PostToolUse?: Array<{ matcher: string }> };
    };
    assert.deepEqual(
      directDolphin["zookeeper-dolphin"].PostToolUse?.map((e) => e.matcher),
      ["^(write_file|edit_file)$"],
    );
  });

  it("mounts per-agent Stop hook for primary agents only and activates auto-debug skill when configs are valid", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          skills: ["auto-debug", "compress-usage", "git-commit"],
          hooks: ["auto-debug", "json-error-nudge", "todo-continuation"],
        },
        runtime: {
          continuation: { max_wakes: 3 },
          autodebug: { max_wakes: 2 },
        },
      },
    });

    assert.deepEqual(out.warnings, []);
    assert.ok(Object.hasOwn(out.copies, "agent-skills/auto-debug"));
    assert.ok(!Object.hasOwn(out.copies, "agent-skills/compress-usage"));
    assert.ok(
      out.writes["agents/dolphin.md"].includes("../agent-skills/auto-debug"),
    );
    assert.ok(!out.writes["agents/dolphin.md"].includes("compress-usage"));
    assert.ok(!out.writes["agents/mola.md"].includes("auto-debug"));

    for (const primary of ["dolphin", "mola"] as const) {
      const parsed = JSON.parse(out.writes[`agent-hooks/${primary}.json`]) as {
        [k: string]: {
          Stop?: Array<{ type: string; command: string; timeout: number }>;
        };
      };
      assert.deepEqual(parsed[`zookeeper-${primary}`].Stop, [
        {
          type: "command",
          command: `bun ../hooks/zoo-hook.js --agent ${primary}`,
          timeout: 300,
        },
      ]);
    }

    for (const sub of ["beaver", "eagle", "kiwi", "lynx", "spider"] as const) {
      const parsed = JSON.parse(out.writes[`agent-hooks/${sub}.json`]) as {
        [k: string]: { Stop?: unknown };
      };
      assert.equal(parsed[`zookeeper-${sub}`].Stop, undefined);
    }

    const todoOnly = await compileAntigravityBundle({
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin", "beaver"],
          skills: ["auto-debug", "git-commit"],
          hooks: ["todo-continuation"],
        },
        agents: {
          dolphin: {
            mode: "primary",
            tier: "whale",
            permissions: { deny: ["websearch"] },
          },
          beaver: base.runtimeState.agents.beaver,
        },
        runtime: {
          continuation: { max_wakes: 2 },
        },
      },
    });

    assert.deepEqual(todoOnly.warnings, []);
    assert.ok(!Object.hasOwn(todoOnly.copies, "agent-skills/auto-debug"));
    assert.ok(!Object.hasOwn(todoOnly.writes, "agent-hooks/beaver.json"));
    assert.ok(!todoOnly.writes["subagents/beaver.md"].includes("hooks:"));
    assert.ok(
      todoOnly.writes["agents/dolphin.md"].includes(
        "hooks:\n  - ../agent-hooks/dolphin.json",
      ),
    );
    const todoDolphin = JSON.parse(
      todoOnly.writes["agent-hooks/dolphin.json"],
    ) as {
      "zookeeper-dolphin": {
        Stop?: Array<{ type: string; command: string; timeout: number }>;
      };
    };
    assert.deepEqual(todoDolphin["zookeeper-dolphin"].Stop, [
      {
        type: "command",
        command: "bun ../hooks/zoo-hook.js --agent dolphin",
        timeout: 10,
      },
    ]);
  });
});

describe("src/antigravity.ts entrypoint", () => {
  it("detects direct execution and compiles JSON via stdin/stdout without stderr noise", async () => {
    const selfPath = fileURLToPath(import.meta.url);
    assert.equal(isDirectEntrypoint(import.meta.url, selfPath), true);
    assert.equal(isDirectEntrypoint(import.meta.url, undefined), false);
    assert.equal(isDirectEntrypoint(import.meta.url, ""), false);

    const realBase = polyInput();
    const mono: AntigravityCompileInput = {
      ...realBase,
      runtimeState: {
        ...realBase.runtimeState,
        mode: "mono",
        profile: {
          ...realBase.runtimeState.profile,
          agents: ["dolphin", "mola"],
          skills: ["git-commit"],
        },
      },
    };
    const inProc = await runAntigravityCompileJson(JSON.stringify(mono));
    assert.deepEqual(Object.keys(inProc.writes).sort(), [
      "agent-hooks/dolphin.json",
      "agent-hooks/mola.json",
      "agents/dolphin.md",
      "agents/mola.md",
      "hooks/zoo-hook.js",
      "plugin.json",
    ]);
    assert.deepEqual(Object.keys(inProc.copies), ["agent-skills/git-commit"]);

    const entryPath = fileURLToPath(
      new URL("../../../../src/antigravity.ts", import.meta.url),
    );
    const result = spawnSync("bun", ["run", entryPath], {
      input: JSON.stringify(realBase),
      encoding: "utf-8",
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout) as BundlePlan;
    assert.equal(Object.keys(parsed.writes).length, 16);
    assert.deepEqual(Object.keys(parsed.copies).sort(), [
      "agent-skills/beaver-tdd",
      "agent-skills/git-commit",
      "agent-skills/kiwi-distill",
      "agent-skills/mola-plan",
      "agent-skills/wiki-query",
    ]);
    assert.equal(parsed.cleans.length, 6);
  });

  it("reports validation warnings and emits no stderr noise for invalid validation config", async () => {
    const base = polyInput();
    const invalidCfg: AntigravityCompileInput = {
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          hooks: ["subagent-prompt"],
        },
        runtime: { validation: { context_word_limit: -1 } },
      },
    };

    const out = await compileAntigravityBundle(invalidCfg);
    assert.ok(
      out.warnings.some(
        (w) =>
          w.includes("[runtime.validation]") &&
          w.includes("context_word_limit"),
      ),
    );
    assert.ok(Object.hasOwn(out.writes, "hooks/zoo-hook.js"));

    const nonObjectOut = await compileAntigravityBundle({
      ...invalidCfg,
      runtimeState: {
        ...invalidCfg.runtimeState,
        runtime: { validation: 123 },
      },
    });
    assert.ok(
      nonObjectOut.warnings.some(
        (w) => w.includes("[runtime.validation]") && w.includes("配置无效"),
      ),
    );
    assert.ok(Object.hasOwn(nonObjectOut.writes, "hooks/zoo-hook.js"));

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-nolimit-"));
    try {
      const hookPath = join(scratch, "zoo-hook.js");
      writeFileSync(hookPath, out.writes["hooks/zoo-hook.js"], "utf-8");
      const longContext = Array.from({ length: 250 }, () => "word").join(" ");
      const allowRes = spawnSync("bun", [hookPath, "--agent", "dolphin"], {
        cwd: scratch,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: {
            id: "1",
            name: "invoke_subagent",
            args: {
              Prompt: `**SUMMARY:** Task.\n\n**CONTEXT:** ${longContext}\n\n**ACCEPTANCE:** Done.`,
            },
          },
        }),
        encoding: "utf-8",
      });
      assert.equal(allowRes.status, 0);
      assert.equal(allowRes.stderr, "");
      assert.deepEqual(JSON.parse(allowRes.stdout), { decision: "allow" });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    const entryPath = fileURLToPath(
      new URL("../../../../src/antigravity.ts", import.meta.url),
    );
    const cliRes = spawnSync("bun", ["run", entryPath], {
      input: JSON.stringify({
        ...invalidCfg,
        runtimeState: {
          ...invalidCfg.runtimeState,
          runtime: { validation: { prompt_word_limit: "bad" } },
        },
      }),
      encoding: "utf-8",
    });
    assert.equal(cliRes.status, 0);
    assert.equal(cliRes.stderr, "");
    const cliPlan = JSON.parse(cliRes.stdout) as BundlePlan;
    assert.ok(
      cliPlan.warnings.some(
        (w) =>
          w.includes("[runtime.validation]") && w.includes("prompt_word_limit"),
      ),
    );

    const cliNonObjRes = spawnSync("bun", ["run", entryPath], {
      input: JSON.stringify({
        ...invalidCfg,
        runtimeState: {
          ...invalidCfg.runtimeState,
          runtime: { validation: ["bad"] },
        },
      }),
      encoding: "utf-8",
    });
    assert.equal(cliNonObjRes.status, 0);
    assert.equal(cliNonObjRes.stderr, "");
    const cliNonObjPlan = JSON.parse(cliNonObjRes.stdout) as BundlePlan;
    assert.ok(
      cliNonObjPlan.warnings.some(
        (w) => w.includes("[runtime.validation]") && w.includes("配置无效"),
      ),
    );
  });

  it("warns and skips todo-continuation/auto-debug without stderr noise when runtime configs are invalid", async () => {
    const base = polyInput();
    const invalidStopCfg: AntigravityCompileInput = {
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          skills: ["auto-debug", "git-commit"],
          hooks: ["auto-debug", "json-error-nudge", "todo-continuation"],
        },
        runtime: {
          continuation: { max_wakes: 0 },
          autodebug: "bad",
        },
      },
    };

    const entryPath = fileURLToPath(
      new URL("../../../../src/antigravity.ts", import.meta.url),
    );
    const cliRes = spawnSync("bun", ["run", entryPath], {
      input: JSON.stringify(invalidStopCfg),
      encoding: "utf-8",
    });
    assert.equal(cliRes.status, 0);
    assert.equal(cliRes.stderr, "");
    const plan = JSON.parse(cliRes.stdout) as BundlePlan;
    assert.ok(
      plan.warnings.some(
        (w) =>
          w.includes("[runtime.continuation]") &&
          w.includes("todo-continuation"),
      ),
    );
    assert.ok(
      plan.warnings.some(
        (w) => w.includes("[runtime.autodebug]") && w.includes("auto-debug"),
      ),
    );
    assert.ok(!Object.hasOwn(plan.copies, "agent-skills/auto-debug"));
    assert.ok(!plan.writes["agents/dolphin.md"].includes("auto-debug"));
    const dolphinHook = JSON.parse(plan.writes["agent-hooks/dolphin.json"]) as {
      "zookeeper-dolphin": { Stop?: unknown };
    };
    assert.equal(dolphinHook["zookeeper-dolphin"].Stop, undefined);
  });

  it("throws when Bun.build is missing or fails to produce hook bundle output", async () => {
    const base = polyInput();
    const withHook: AntigravityCompileInput = {
      ...base,
      runtimeState: {
        ...base.runtimeState,
        profile: {
          ...base.runtimeState.profile,
          agents: ["dolphin", "beaver"],
          skills: [],
          hooks: ["subagent-prompt"],
        },
      },
    };
    const bunRef = (globalThis as { Bun?: { build?: unknown } }).Bun;
    assert.ok(bunRef);
    const originalBuild = bunRef.build;
    try {
      bunRef.build = undefined;
      await assert.rejects(
        () => compileAntigravityBundle(withHook),
        /Bun\.build is required to bundle Antigravity hooks/,
      );

      bunRef.build = async () => ({
        success: false,
        outputs: [],
        logs: [{ message: "syntax error" }],
      });
      await assert.rejects(
        () => compileAntigravityBundle(withHook),
        /Failed to bundle Antigravity hook CLI: syntax error/,
      );

      bunRef.build = async () => ({
        success: true,
        outputs: [],
        logs: [],
      });
      await assert.rejects(
        () => compileAntigravityBundle(withHook),
        /Failed to bundle Antigravity hook CLI$/,
      );
    } finally {
      bunRef.build = originalBuild;
    }

    const restored = await compileAntigravityBundle(withHook);
    assert.ok(Object.hasOwn(restored.writes, "hooks/zoo-hook.js"));
  });

  it("rejects missing or invalid runtimeState payloads", async () => {
    const valid = polyInput();
    const invalidPayloads: unknown[] = [
      null,
      [],
      "bad",
      {},
      { projectDir: "", runtimeState: valid.runtimeState },
      { projectDir: REPO_ROOT, runtimeState: null },
      { projectDir: REPO_ROOT, runtimeState: [] },
      {
        projectDir: REPO_ROOT,
        runtimeState: { ...valid.runtimeState, schemaVersion: 1 },
      },
      {
        projectDir: REPO_ROOT,
        runtimeState: { ...valid.runtimeState, schemaVersion: undefined },
      },
      {
        projectDir: REPO_ROOT,
        runtimeState: { ...valid.runtimeState, mode: "  " },
      },
      {
        projectDir: REPO_ROOT,
        runtimeState: { ...valid.runtimeState, profile: null },
      },
      {
        projectDir: REPO_ROOT,
        runtimeState: { ...valid.runtimeState, agents: [] },
      },
    ];
    for (const payload of invalidPayloads) {
      await assert.rejects(
        () => runAntigravityCompileJson(JSON.stringify(payload)),
        /Antigravity|runtimeState/,
      );
    }
  });
});
