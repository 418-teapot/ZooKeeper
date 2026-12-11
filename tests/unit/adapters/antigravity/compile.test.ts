import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  renderAgentMarkdown,
  resolveAntigravityTools,
} from "../../../../src/adapters/antigravity/agents.js";
import { compileAntigravityBundle } from "../../../../src/adapters/antigravity/compile.js";
import { PLUGIN_SCHEMA } from "../../../../src/adapters/antigravity/manifest.js";
import type {
  AntigravityCompileInput,
  BundlePlan,
} from "../../../../src/adapters/antigravity/types.js";
import {
  isDirectEntrypoint,
  runAntigravityCompileJson,
} from "../../../../src/antigravity.js";
import { definePromptAgent, defineSkill } from "../../../../src/core/unit.js";

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));

function makeSkillUnit(name: string) {
  return defineSkill({
    name,
    needs: [],
    create: () => ({ kind: "skill", skills: [{ name }] }),
  });
}

function polyInput(
  overrides: Partial<AntigravityCompileInput> = {},
): AntigravityCompileInput {
  return {
    projectDir: REPO_ROOT,
    profile: {
      name: "poly",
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
        disable: false,
        modelRaw: "{env:ZOO_WHALE_MODEL}",
        modelEnvVar: "ZOO_WHALE_MODEL",
        permission: {
          websearch: "deny",
          skill: { "beaver-*": "deny", "kiwi-*": "deny", "mola-*": "deny" },
        },
      },
      mola: {
        mode: "primary",
        disable: false,
        modelRaw: "{env:ZOO_WHALE_MODEL}",
        modelEnvVar: "ZOO_WHALE_MODEL",
        permission: {
          edit: { "*": "deny", "**/*.md": "allow" },
          skill: { "*": "deny", "mola-plan": "allow", "wiki-query": "allow" },
        },
      },
      beaver: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_ANT_MODEL}",
        modelEnvVar: "ZOO_ANT_MODEL",
        permission: {
          fetch: "deny",
          websearch: "deny",
          ask: "deny",
          skill: {
            "*": "deny",
            "beaver-tdd": "allow",
            "git-commit": "allow",
            "wiki-query": "allow",
          },
        },
      },
      lynx: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_ANT_MODEL}",
        modelEnvVar: "ZOO_ANT_MODEL",
        permission: {
          edit: "deny",
          subagent: "deny",
          ask: "deny",
          skill: { "*": "deny", "wiki-query": "allow" },
        },
      },
      spider: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_ANT_MODEL}",
        modelEnvVar: "ZOO_ANT_MODEL",
        permission: {
          edit: "deny",
          bash: "deny",
          subagent: "deny",
          ask: "deny",
          skill: { "*": "deny", "wiki-query": "allow" },
        },
      },
      eagle: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_HIPPO_MODEL}",
        modelEnvVar: "ZOO_HIPPO_MODEL",
        permission: {
          edit: "deny",
          subagent: "deny",
          websearch: "deny",
          ask: "deny",
          skill: { "*": "deny", "wiki-query": "allow" },
        },
      },
      kiwi: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_WHALE_MODEL}",
        modelEnvVar: "ZOO_WHALE_MODEL",
        permission: {
          edit: "deny",
          subagent: "deny",
          ask: "deny",
          skill: { "*": "deny", "kiwi-*": "allow" },
        },
      },
    },
    modelTiers: {
      ZOO_WHALE_MODEL: "pro",
      ZOO_HIPPO_MODEL: "pro",
      ZOO_ANT_MODEL: "flash",
    },
    version: "0.2.21",
    ...overrides,
  };
}

describe("resolveAntigravityTools", () => {
  it("always returns an explicit tool allowlist and gates subagent tools", () => {
    const fullPrimary = resolveAntigravityTools("primary", {
      edit: { "*": "deny", "**/*.md": "allow" },
    });
    assert.ok(fullPrimary.includes("write_file"));
    assert.ok(fullPrimary.includes("run_command"));
    assert.ok(fullPrimary.includes("search_web"));
    assert.ok(fullPrimary.includes("invoke_subagent"));
    assert.ok(fullPrimary.includes("update_steps"));

    const noSearchPrimary = resolveAntigravityTools(
      "primary",
      { websearch: "deny" },
      false,
    );
    assert.ok(!noSearchPrimary.includes("search_web"));
    assert.ok(!noSearchPrimary.includes("invoke_subagent"));
    assert.ok(!noSearchPrimary.includes("manage_subagents"));
    assert.ok(noSearchPrimary.includes("write_file"));

    const spiderTools = resolveAntigravityTools("subagent", {
      edit: "deny",
      bash: "deny",
      subagent: "deny",
      ask: "deny",
    });
    assert.deepEqual(spiderTools, ["read_file", "search_web", "send_message"]);
  });
});

describe("renderAgentMarkdown", () => {
  it("serializes frontmatter fields, agents, skills, and prompt body", () => {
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
    });
    assert.ok(md.includes('description: "代码实现"'));
    assert.ok(md.includes("mainAgent: false\nsubagent: true\nmodel: flash"));
    assert.ok(md.includes("tools:\n  - read_file\n  - invoke_subagent"));
    assert.ok(md.includes("agents:\n  - ./lynx.md\n  - ./spider.md"));
    assert.ok(md.includes("skills:\n  - ../agent-skills/beaver-tdd"));
    assert.ok(md.endsWith("Body text\n"));
  });
});

describe("compileAntigravityBundle", () => {
  it("splits primary agents and subagents with isolated delegation and skills", async () => {
    const out = await compileAntigravityBundle(polyInput());
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, ["Antigravity 插件: 7 agents, 5 skills"]);
    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agents/dolphin.md",
      "agents/mola.md",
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
      { dir: "hooks", suffix: null, backup: true },
    ]);

    const manifest = JSON.parse(out.writes["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.$schema, PLUGIN_SCHEMA);
    assert.equal(manifest.name, "zookeeper");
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

  it("compiles mono profile without subagents, agents list, or invoke_subagent", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      profile: {
        ...base.profile,
        name: "mono",
        agents: ["dolphin", "mola"],
        skills: [],
      },
      version: null,
    });
    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agents/dolphin.md",
      "agents/mola.md",
      "plugin.json",
    ]);
    assert.deepEqual(out.copies, {});
    assert.deepEqual(out.cleans, [
      { dir: "agents", suffix: ".md", backup: true },
      { dir: "subagents", suffix: ".md", backup: true },
      { dir: "agent-skills", suffix: null, backup: true },
      { dir: ".", suffix: "hooks.json", backup: true },
      { dir: "hooks", suffix: null, backup: true },
    ]);
    assert.deepEqual(out.notices, ["Antigravity 插件: 2 agents"]);
    assert.ok(!out.writes["agents/dolphin.md"].includes("<Agents>"));
    assert.ok(out.writes["agents/dolphin.md"].includes("独立交付代理"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("invoke_subagent"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("agents:"));
    assert.ok(!out.writes["agents/dolphin.md"].includes("skills:"));
    assert.ok(!out.writes["agents/mola.md"].includes("<Agents>"));
    assert.ok(!out.writes["agents/mola.md"].includes("invoke_subagent"));
    assert.ok(out.writes["agents/mola.md"].includes("write_file"));

    const manifest = JSON.parse(out.writes["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.version, undefined);
  });

  it("warns and skips invalid configs, fails closed on bad skill rules, and copies only referenced skills", async () => {
    const units = [
      definePromptAgent("good", "Good prompt", "Good role"),
      definePromptAgent("no-model", "No model prompt", "No model"),
      definePromptAgent("deny-all", "Deny all prompt", "Deny all"),
      definePromptAgent("bad-skill", "Bad skill prompt", "Bad skill"),
      definePromptAgent("no-desc", "No description prompt"),
      definePromptAgent("bad-mode", "Bad mode prompt", "Bad mode"),
      definePromptAgent("disabled", "Disabled prompt", "Disabled"),
      definePromptAgent("missing-cfg", "Missing cfg prompt", "Missing"),
      definePromptAgent("literal-model", "Literal prompt", "Literal"),
      definePromptAgent("unmapped-tier", "Unmapped prompt", "Unmapped"),
      makeSkillUnit("s-allow"),
      makeSkillUnit("s-ask"),
      makeSkillUnit("s-unused"),
    ];
    const out = await compileAntigravityBundle(
      {
        projectDir: ".",
        profile: {
          name: "poly",
          agents: [
            "good",
            "no-model",
            "deny-all",
            "bad-skill",
            "no-desc",
            "bad-mode",
            "disabled",
            "missing-cfg",
            "literal-model",
            "unmapped-tier",
            "unknown-agent",
          ],
          skills: ["s-allow", "s-ask", "s-unused"],
          hooks: [],
          tools: [],
          commands: [],
        },
        agents: {
          good: {
            mode: "primary",
            disable: false,
            modelRaw: "{env:BAD_TIER}",
            modelEnvVar: "BAD_TIER",
            permission: {
              skill: { bad: 123, "s-ask": "ask", "s-unused": "deny" },
            },
          },
          "no-model": {
            mode: "subagent",
            disable: false,
            modelRaw: null,
            modelEnvVar: null,
            permission: { skill: { "s-unused": "deny" } },
          },
          "deny-all": {
            mode: "subagent",
            disable: false,
            modelRaw: null,
            modelEnvVar: null,
            permission: { skill: "deny" },
          },
          "bad-skill": {
            mode: "subagent",
            disable: false,
            modelRaw: null,
            modelEnvVar: null,
            permission: { skill: 123 },
          },
          "no-desc": {
            mode: "subagent",
            disable: false,
            modelRaw: null,
            modelEnvVar: null,
            permission: {},
          },
          "bad-mode": {
            mode: "invalid",
            disable: false,
            modelRaw: null,
            modelEnvVar: null,
            permission: {},
          },
          disabled: {
            mode: "subagent",
            disable: true,
            modelRaw: null,
            modelEnvVar: null,
            permission: {},
          },
          "literal-model": {
            mode: "subagent",
            disable: false,
            modelRaw: "Provider/m",
            modelEnvVar: null,
            permission: { skill: "deny" },
          },
          "unmapped-tier": {
            mode: "subagent",
            disable: false,
            modelRaw: "{env:UNKNOWN_VAR}",
            modelEnvVar: "UNKNOWN_VAR",
            permission: { skill: "deny" },
          },
        },
        modelTiers: { BAD_TIER: "ultra" },
        version: "1.0.0",
      },
      { units },
    );

    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agents/good.md",
      "plugin.json",
      "subagents/bad-skill.md",
      "subagents/deny-all.md",
      "subagents/literal-model.md",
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
      out.warnings.some((w) => w.includes("[agent.good.permission.skill]")),
    );
    assert.ok(
      out.warnings.some((w) =>
        w.includes("[agent.bad-skill.permission.skill]"),
      ),
    );
    assert.ok(out.warnings.some((w) => w.includes("no-desc")));
    assert.ok(out.warnings.some((w) => w.includes("bad-mode")));
    assert.ok(out.warnings.some((w) => w.includes("missing-cfg")));
    assert.ok(out.warnings.some((w) => w.includes("Provider/m")));
    assert.ok(out.warnings.some((w) => w.includes("UNKNOWN_VAR")));
    assert.ok(out.warnings.some((w) => w.includes("unknown-agent")));
  });

  it("omits plugin.json, copies, and cleans when no agents are exported", async () => {
    const out = await compileAntigravityBundle({
      projectDir: REPO_ROOT,
      profile: {
        name: "poly",
        agents: ["dolphin"],
        skills: ["git-commit", "nonexistent-skill"],
        hooks: [],
        tools: [],
        commands: [],
      },
      agents: {},
      modelTiers: null,
      version: null,
    });
    assert.deepEqual(out.writes, {});
    assert.deepEqual(out.copies, {});
    assert.deepEqual(out.cleans, []);
    assert.deepEqual(out.notices, []);
    assert.ok(out.warnings.some((w) => w.includes("model_tiers")));
    assert.ok(out.warnings.some((w) => w.includes("nonexistent-skill")));
  });

  it("exports hooks.json and self-contained hooks/zoo-hook.js when subagent-prompt is enabled", async () => {
    const base = polyInput();
    const out = await compileAntigravityBundle({
      ...base,
      profile: {
        ...base.profile,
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
      zoo: {
        validation: { context_word_limit: 200, prompt_word_limit: 500 },
      },
    });
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity 插件: 7 agents, 5 skills, 1 hook",
    ]);
    assert.ok(Object.hasOwn(out.writes, "hooks.json"));
    assert.ok(Object.hasOwn(out.writes, "hooks/zoo-hook.js"));
    assert.ok(!Object.hasOwn(out.writes, "hooks/config.json"));

    const hooksConfig = JSON.parse(out.writes["hooks.json"]) as Record<
      string,
      unknown
    >;
    assert.deepEqual(hooksConfig, {
      zookeeper: {
        enabled: true,
        PreToolUse: [
          {
            matcher: "^invoke_subagent$",
            hooks: [
              {
                type: "command",
                command: "bun ./hooks/zoo-hook.js",
                timeout: 10,
              },
            ],
          },
        ],
      },
    });

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-test-"));
    try {
      const hookPath = join(scratch, "zoo-hook.js");
      writeFileSync(hookPath, out.writes["hooks/zoo-hook.js"], "utf-8");

      const denyRes = spawnSync("bun", [hookPath], {
        cwd: scratch,
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: {
            id: "1",
            name: "invoke_subagent",
            args: { Prompt: "**SUMMARY:** Only summary" },
          },
        }),
        encoding: "utf-8",
      });
      assert.equal(denyRes.status, 0);
      assert.equal(denyRes.stderr, "");
      const denyJson = JSON.parse(denyRes.stdout) as {
        decision: string;
        reason?: string;
      };
      assert.equal(denyJson.decision, "deny");
      assert.ok(denyJson.reason?.includes("CONTEXT"));

      const allowRes = spawnSync("bun", [hookPath], {
        cwd: scratch,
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
      });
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
      profile: {
        ...base.profile,
        agents: ["dolphin"],
        skills: ["git-commit"],
        hooks: ["subagent-prompt"],
      },
    });
    assert.deepEqual(oneEach.notices, [
      "Antigravity 插件: 1 agent, 1 skill, 1 hook",
    ]);

    const hooksOnly = await compileAntigravityBundle({
      ...base,
      profile: {
        ...base.profile,
        agents: [],
        skills: [],
        hooks: ["subagent-prompt"],
      },
    });
    assert.deepEqual(hooksOnly.notices, ["Antigravity 插件: 1 hook"]);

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
      profile: {
        ...realBase.profile,
        name: "mono",
        agents: ["dolphin", "mola"],
        skills: ["git-commit"],
      },
    };
    const inProc = await runAntigravityCompileJson(JSON.stringify(mono));
    assert.deepEqual(Object.keys(inProc.writes).sort(), [
      "agents/dolphin.md",
      "agents/mola.md",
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
    assert.equal(Object.keys(parsed.writes).length, 8);
    assert.deepEqual(Object.keys(parsed.copies).sort(), [
      "agent-skills/beaver-tdd",
      "agent-skills/git-commit",
      "agent-skills/kiwi-distill",
      "agent-skills/mola-plan",
      "agent-skills/wiki-query",
    ]);
    assert.equal(parsed.cleans.length, 5);
  });

  it("reports validation warnings and emits no stderr noise for invalid validation config", async () => {
    const base = polyInput();
    const invalidCfg: AntigravityCompileInput = {
      ...base,
      profile: {
        ...base.profile,
        hooks: ["subagent-prompt"],
      },
      zoo: { validation: { context_word_limit: -1 } },
    };

    const out = await compileAntigravityBundle(invalidCfg);
    assert.ok(
      out.warnings.some(
        (w) =>
          w.includes("[zoo.validation]") && w.includes("context_word_limit"),
      ),
    );
    assert.ok(Object.hasOwn(out.writes, "hooks/zoo-hook.js"));

    const nonObjectOut = await compileAntigravityBundle({
      ...invalidCfg,
      zoo: { validation: 123 },
    });
    assert.ok(
      nonObjectOut.warnings.some(
        (w) => w.includes("[zoo.validation]") && w.includes("配置无效"),
      ),
    );
    assert.ok(Object.hasOwn(nonObjectOut.writes, "hooks/zoo-hook.js"));

    const scratch = mkdtempSync(join(tmpdir(), "zoo-hook-nolimit-"));
    try {
      const hookPath = join(scratch, "zoo-hook.js");
      writeFileSync(hookPath, out.writes["hooks/zoo-hook.js"], "utf-8");
      const longContext = Array.from({ length: 250 }, () => "word").join(" ");
      const allowRes = spawnSync("bun", [hookPath], {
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
        zoo: { validation: { prompt_word_limit: "bad" } },
      }),
      encoding: "utf-8",
    });
    assert.equal(cliRes.status, 0);
    assert.equal(cliRes.stderr, "");
    const cliPlan = JSON.parse(cliRes.stdout) as BundlePlan;
    assert.ok(
      cliPlan.warnings.some(
        (w) =>
          w.includes("[zoo.validation]") && w.includes("prompt_word_limit"),
      ),
    );

    const cliNonObjRes = spawnSync("bun", ["run", entryPath], {
      input: JSON.stringify({
        ...invalidCfg,
        zoo: { validation: ["bad"] },
      }),
      encoding: "utf-8",
    });
    assert.equal(cliNonObjRes.status, 0);
    assert.equal(cliNonObjRes.stderr, "");
    const cliNonObjPlan = JSON.parse(cliNonObjRes.stdout) as BundlePlan;
    assert.ok(
      cliNonObjPlan.warnings.some(
        (w) => w.includes("[zoo.validation]") && w.includes("配置无效"),
      ),
    );
  });

  it("throws when Bun.build is missing or fails to produce hook bundle output", async () => {
    const base = polyInput();
    const withHook: AntigravityCompileInput = {
      ...base,
      profile: {
        ...base.profile,
        agents: ["dolphin"],
        skills: [],
        hooks: ["subagent-prompt"],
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
});
