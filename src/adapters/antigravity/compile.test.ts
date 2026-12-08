import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isDirectEntrypoint,
  runAntigravityCompileJson,
} from "../../antigravity.js";
import { definePromptAgent } from "../../core/unit.js";
import {
  type AntigravityCompileInput,
  compileAntigravityPlugin,
  PLUGIN_SCHEMA,
  renderAgentMarkdown,
  resolveAntigravityTools,
} from "./compile.js";

function polyInput(
  overrides: Partial<AntigravityCompileInput> = {},
): AntigravityCompileInput {
  return {
    profile: {
      name: "poly",
      agents: ["dolphin", "mola", "beaver", "lynx", "spider", "eagle", "kiwi"],
      skills: [],
      hooks: [],
      tools: [],
      commands: [],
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

describe("compileAntigravityPlugin", () => {
  it("compiles all 7 poly agents and manifest via core assemble()", () => {
    const out = compileAntigravityPlugin(polyInput());
    assert.equal(out.agentCount, 7);
    assert.deepEqual(out.warnings, []);

    const manifest = JSON.parse(out.files["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.$schema, PLUGIN_SCHEMA);
    assert.equal(manifest.name, "zookeeper");
    assert.equal(manifest.version, "0.2.21");

    const dolphinMd = out.files["agents/dolphin.md"];
    assert.ok(dolphinMd.includes("<Agents>"));
    assert.ok(dolphinMd.includes("model: pro"));
    assert.ok(dolphinMd.includes("主编排代理"));

    const molaMd = out.files["agents/mola.md"];
    assert.ok(molaMd.includes("<Agents>"));
    assert.ok(!molaMd.includes("tools:"));
  });

  it("compiles mono profile without delegation sections", () => {
    const base = polyInput();
    const out = compileAntigravityPlugin({
      ...base,
      profile: {
        ...base.profile,
        name: "mono",
        agents: ["dolphin", "mola"],
      },
      version: null,
    });
    assert.equal(out.agentCount, 2);
    assert.deepEqual(Object.keys(out.files).sort(), [
      "agents/dolphin.md",
      "agents/mola.md",
      "plugin.json",
    ]);
    assert.ok(!out.files["agents/dolphin.md"].includes("<Agents>"));
    assert.ok(out.files["agents/dolphin.md"].includes("独立交付代理"));
    assert.ok(!out.files["agents/mola.md"].includes("<Agents>"));

    const manifest = JSON.parse(out.files["plugin.json"]) as Record<
      string,
      string
    >;
    assert.equal(manifest.version, undefined);
  });

  it("warns and skips invalid configs, bad tiers, and missing descriptions", () => {
    const units = [
      definePromptAgent("good", "Good prompt", "Good role"),
      definePromptAgent("no-desc", "No description prompt"),
      definePromptAgent("bad-mode", "Bad mode prompt", "Bad mode"),
      definePromptAgent("disabled", "Disabled prompt", "Disabled"),
      definePromptAgent("missing-cfg", "Missing cfg prompt", "Missing"),
      definePromptAgent("literal-model", "Literal prompt", "Literal"),
      definePromptAgent("unmapped-tier", "Unmapped prompt", "Unmapped"),
    ];
    const out = compileAntigravityPlugin(
      {
        profile: {
          name: "poly",
          agents: [
            "good",
            "no-desc",
            "bad-mode",
            "disabled",
            "missing-cfg",
            "literal-model",
            "unmapped-tier",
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
      units,
    );

    assert.equal(out.agentCount, 3);
    assert.ok(!out.files["agents/good.md"].includes("model:"));
    assert.ok(out.warnings.some((w) => w.includes("ultra")));
    assert.ok(out.warnings.some((w) => w.includes("no-desc")));
    assert.ok(out.warnings.some((w) => w.includes("bad-mode")));
    assert.ok(out.warnings.some((w) => w.includes("missing-cfg")));
    assert.ok(out.warnings.some((w) => w.includes("Provider/m")));
    assert.ok(out.warnings.some((w) => w.includes("UNKNOWN_VAR")));
  });

  it("returns empty files and warning when modelTiers is null and no agents remain", () => {
    const out = compileAntigravityPlugin({
      profile: {
        name: "poly",
        agents: ["dolphin"],
        skills: [],
        hooks: [],
        tools: [],
        commands: [],
      },
      agents: {},
      modelTiers: null,
      version: null,
    });
    assert.equal(out.agentCount, 0);
    assert.deepEqual(out.files, {});
    assert.ok(out.warnings.some((w) => w.includes("model_tiers")));
  });
});

describe("src/antigravity.ts entrypoint", () => {
  it("detects direct execution and compiles JSON via stdin/stdout", () => {
    const selfPath = fileURLToPath(import.meta.url);
    assert.equal(isDirectEntrypoint(import.meta.url, selfPath), true);
    assert.equal(isDirectEntrypoint(import.meta.url, undefined), false);
    assert.equal(isDirectEntrypoint(import.meta.url, ""), false);

    const base = polyInput();
    const mono: AntigravityCompileInput = {
      ...base,
      profile: { ...base.profile, name: "mono", agents: ["dolphin", "mola"] },
    };
    const inProc = runAntigravityCompileJson(JSON.stringify(mono));
    assert.equal(inProc.agentCount, 2);

    const entryPath = fileURLToPath(
      new URL("../../antigravity.ts", import.meta.url),
    );
    const stdout = execFileSync("bun", ["run", entryPath], {
      input: JSON.stringify(mono),
      encoding: "utf-8",
    });
    const parsed = JSON.parse(stdout) as { agentCount: number };
    assert.equal(parsed.agentCount, 2);
  });
});
