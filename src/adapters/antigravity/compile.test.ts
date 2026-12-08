import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isDirectEntrypoint,
  runAntigravityCompileJson,
} from "../../antigravity.js";
import { definePromptAgent, defineSkill } from "../../core/unit.js";
import { renderAgentMarkdown, resolveAntigravityTools } from "./agents.js";
import { compileAntigravityBundle } from "./compile.js";
import { PLUGIN_SCHEMA } from "./manifest.js";
import type { AntigravityCompileInput, BundlePlan } from "./types.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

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
  it("splits primary agents and subagents with isolated delegation and skills", () => {
    const out = compileAntigravityBundle(polyInput());
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity agents: 已导出 7 个",
      "Antigravity skills: 已导出 5 个",
    ]);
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
      { dir: "agent-skills", suffix: null, backup: false },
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

  it("compiles mono profile without subagents, agents list, or invoke_subagent", () => {
    const base = polyInput();
    const out = compileAntigravityBundle({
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
      { dir: "agent-skills", suffix: null, backup: false },
    ]);
    assert.deepEqual(out.notices, ["Antigravity agents: 已导出 2 个"]);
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

  it("warns and skips invalid configs, fails closed on bad skill rules, and copies only referenced skills", () => {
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
    const out = compileAntigravityBundle(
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

  it("omits plugin.json, copies, and cleans when no agents are exported", () => {
    const out = compileAntigravityBundle({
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
    assert.ok(out.warnings.some((w) => w.includes("model_tiers")));
    assert.ok(out.warnings.some((w) => w.includes("nonexistent-skill")));
  });
});

describe("src/antigravity.ts entrypoint", () => {
  it("detects direct execution and compiles JSON via stdin/stdout without stderr noise", () => {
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
    const inProc = runAntigravityCompileJson(JSON.stringify(mono));
    assert.deepEqual(Object.keys(inProc.writes).sort(), [
      "agents/dolphin.md",
      "agents/mola.md",
      "plugin.json",
    ]);
    assert.deepEqual(Object.keys(inProc.copies), ["agent-skills/git-commit"]);

    const entryPath = fileURLToPath(
      new URL("../../antigravity.ts", import.meta.url),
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
    assert.equal(parsed.cleans.length, 3);
  });
});
