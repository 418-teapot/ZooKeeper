import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isDirectEntrypoint,
  runAntigravityCompileJson,
} from "../../antigravity.js";
import { definePromptAgent } from "../../core/unit.js";
import { renderAgentMarkdown, resolveAntigravityTools } from "./agents.js";
import { compileAntigravityBundle } from "./compile.js";
import { PLUGIN_SCHEMA } from "./manifest.js";
import type { AntigravityCompileInput, BundlePlan } from "./types.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

function polyInput(
  overrides: Partial<AntigravityCompileInput> = {},
): AntigravityCompileInput {
  return {
    projectDir: REPO_ROOT,
    profile: {
      name: "poly",
      agents: ["dolphin", "mola", "beaver", "lynx", "spider", "eagle", "kiwi"],
      skills: ["git-commit", "mola-plan"],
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
        permission: { websearch: "deny" },
      },
      mola: {
        mode: "primary",
        disable: false,
        modelRaw: "{env:ZOO_WHALE_MODEL}",
        modelEnvVar: "ZOO_WHALE_MODEL",
        permission: { edit: { "*": "deny", "**/*.md": "allow" } },
      },
      beaver: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_ANT_MODEL}",
        modelEnvVar: "ZOO_ANT_MODEL",
        permission: { fetch: "deny", websearch: "deny", ask: "deny" },
      },
      lynx: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_ANT_MODEL}",
        modelEnvVar: "ZOO_ANT_MODEL",
        permission: { edit: "deny", subagent: "deny", ask: "deny" },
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
        },
      },
      kiwi: {
        mode: "subagent",
        disable: false,
        modelRaw: "{env:ZOO_WHALE_MODEL}",
        modelEnvVar: "ZOO_WHALE_MODEL",
        permission: { edit: "deny", subagent: "deny", ask: "deny" },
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
  it("returns null when no top-level tool category is denied", () => {
    assert.equal(resolveAntigravityTools("primary", {}), null);
    assert.equal(
      resolveAntigravityTools("primary", {
        edit: { "*": "deny", "**/*.md": "allow" },
      }),
      null,
    );
  });

  it("maps permission denials to exact Antigravity tool allowlists", () => {
    const dolphinTools = resolveAntigravityTools("primary", {
      websearch: "deny",
    });
    assert.ok(dolphinTools !== null);
    assert.ok(!dolphinTools.includes("search_web"));
    assert.ok(dolphinTools.includes("update_steps"));
    assert.ok(dolphinTools.includes("invoke_subagent"));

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
  it("serializes frontmatter fields and prompt body cleanly", () => {
    const md = renderAgentMarkdown({
      name: "lynx",
      description: "只读：代码探索",
      mainAgent: false,
      subagent: true,
      prompt: "Body text\n\n",
      model: "flash",
      tools: ["read_file", "send_message"],
    });
    assert.ok(md.includes('description: "只读：代码探索"'));
    assert.ok(md.includes("mainAgent: false\nsubagent: true\nmodel: flash"));
    assert.ok(md.includes("tools:\n  - read_file\n  - send_message"));
    assert.ok(md.endsWith("Body text\n"));
  });
});

describe("compileAntigravityBundle", () => {
  it("compiles all 7 poly agents, skill copies, cleans, notices, and manifest", () => {
    const out = compileAntigravityBundle(polyInput());
    assert.deepEqual(out.warnings, []);
    assert.deepEqual(out.notices, [
      "Antigravity agents: 已导出 7 个",
      "Antigravity skills: 已导出 2 个",
    ]);
    assert.deepEqual(out.copies, {
      "skills/git-commit": resolve(REPO_ROOT, "skills", "git-commit"),
      "skills/mola-plan": resolve(REPO_ROOT, "skills", "mola-plan"),
    });
    assert.deepEqual(out.cleans, [
      { dir: "agents", suffix: ".md", backup: true },
      { dir: "skills", suffix: null, backup: false },
    ]);

    const manifest = JSON.parse(out.writes["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.$schema, PLUGIN_SCHEMA);
    assert.equal(manifest.name, "zookeeper");
    assert.equal(manifest.version, "0.2.21");

    const dolphinMd = out.writes["agents/dolphin.md"];
    assert.ok(dolphinMd.includes("<Agents>"));
    assert.ok(dolphinMd.includes("model: pro"));
    assert.ok(dolphinMd.includes("主编排代理"));

    const molaMd = out.writes["agents/mola.md"];
    assert.ok(molaMd.includes("<Agents>"));
    assert.ok(!molaMd.includes("tools:"));

    const spiderMd = out.writes["agents/spider.md"];
    assert.ok(spiderMd.includes("mainAgent: false\nsubagent: true"));
    assert.ok(spiderMd.includes("model: flash"));
    assert.ok(
      spiderMd.includes(
        "tools:\n  - read_file\n  - search_web\n  - send_message",
      ),
    );
  });

  it("compiles mono profile without delegation sections or version field", () => {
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
      { dir: "skills", suffix: null, backup: false },
    ]);
    assert.deepEqual(out.notices, ["Antigravity agents: 已导出 2 个"]);
    assert.ok(!out.writes["agents/dolphin.md"].includes("<Agents>"));
    assert.ok(out.writes["agents/dolphin.md"].includes("独立交付代理"));
    assert.ok(!out.writes["agents/mola.md"].includes("<Agents>"));

    const manifest = JSON.parse(out.writes["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.version, undefined);
  });

  it("warns and skips invalid configs, bad tiers, missing descriptions, and null modelRaw", () => {
    const units = [
      definePromptAgent("good", "Good prompt", "Good role"),
      definePromptAgent("no-model", "No model prompt", "No model"),
      definePromptAgent("no-desc", "No description prompt"),
      definePromptAgent("bad-mode", "Bad mode prompt", "Bad mode"),
      definePromptAgent("disabled", "Disabled prompt", "Disabled"),
      definePromptAgent("missing-cfg", "Missing cfg prompt", "Missing"),
      definePromptAgent("literal-model", "Literal prompt", "Literal"),
      definePromptAgent("unmapped-tier", "Unmapped prompt", "Unmapped"),
    ];
    const out = compileAntigravityBundle(
      {
        projectDir: ".",
        profile: {
          name: "poly",
          agents: [
            "good",
            "no-model",
            "no-desc",
            "bad-mode",
            "disabled",
            "missing-cfg",
            "literal-model",
            "unmapped-tier",
            "unknown-agent",
          ],
          skills: [],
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
            permission: {},
          },
          "no-model": {
            mode: "subagent",
            disable: false,
            modelRaw: null,
            modelEnvVar: null,
            permission: {},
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
            permission: {},
          },
          "unmapped-tier": {
            mode: "subagent",
            disable: false,
            modelRaw: "{env:UNKNOWN_VAR}",
            modelEnvVar: "UNKNOWN_VAR",
            permission: {},
          },
        },
        modelTiers: { BAD_TIER: "ultra" },
        version: "1.0.0",
      },
      { units },
    );

    assert.deepEqual(Object.keys(out.writes).sort(), [
      "agents/good.md",
      "agents/literal-model.md",
      "agents/no-model.md",
      "agents/unmapped-tier.md",
      "plugin.json",
    ]);
    assert.ok(!out.writes["agents/good.md"].includes("model:"));
    assert.ok(!out.writes["agents/no-model.md"].includes("model:"));
    assert.ok(out.warnings.some((w) => w.includes("ultra")));
    assert.ok(out.warnings.some((w) => w.includes("no-desc")));
    assert.ok(out.warnings.some((w) => w.includes("bad-mode")));
    assert.ok(out.warnings.some((w) => w.includes("missing-cfg")));
    assert.ok(out.warnings.some((w) => w.includes("Provider/m")));
    assert.ok(out.warnings.some((w) => w.includes("UNKNOWN_VAR")));
    assert.ok(out.warnings.some((w) => w.includes("unknown-agent")));
  });

  it("omits plugin.json and cleans when no component emits any output", () => {
    const out = compileAntigravityBundle({
      projectDir: REPO_ROOT,
      profile: {
        name: "poly",
        agents: ["dolphin"],
        skills: ["nonexistent-skill"],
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
    assert.deepEqual(Object.keys(inProc.copies), ["skills/git-commit"]);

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
      "skills/git-commit",
      "skills/mola-plan",
    ]);
    assert.equal(parsed.cleans.length, 2);
  });
});
