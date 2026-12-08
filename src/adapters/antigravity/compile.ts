import { capabilityBindings } from "../../core/bindings.js";
import { assemble } from "../../core/compose.js";
import type { AgentModeMap, ModeProfile } from "../../core/config-types.js";
import type { UnitDescriptor } from "../../core/unit.js";
import { REGISTRY } from "../../registry.js";

/** Antigravity plugin identifier and manifest schema constants. */
export const PLUGIN_NAME = "zookeeper";
export const PLUGIN_SCHEMA =
  "https://antigravity.google/schemas/v1/plugin.json";

/** Accepted Antigravity custom agent model tier values. */
export const VALID_MODEL_TIERS: ReadonlySet<string> = new Set([
  "inherit",
  "flash_lite",
  "flash",
  "pro",
]);

/** Per-agent configuration projected from config.toml into the compiler. */
export interface AntigravityAgentConfig {
  readonly mode: string | null;
  readonly disable: boolean;
  readonly modelRaw: string | null;
  readonly modelEnvVar: string | null;
  readonly permission: Record<string, unknown>;
}

/** Structured input consumed by the pure Antigravity plugin compiler. */
export interface AntigravityCompileInput {
  readonly profile: ModeProfile;
  readonly agents: Record<string, AntigravityAgentConfig>;
  readonly modelTiers: Record<string, unknown> | null;
  readonly version: string | null;
}

/** Compiled relative-path files and diagnostics produced without disk I/O. */
export interface AntigravityCompileOutput {
  readonly files: Record<string, string>;
  readonly warnings: string[];
  readonly agentCount: number;
}

function buildAgentModes(
  agents: Record<string, AntigravityAgentConfig>,
): AgentModeMap {
  const modes: AgentModeMap = {};
  for (const [name, cfg] of Object.entries(agents)) {
    if (cfg.mode === "primary" || cfg.mode === "subagent") {
      modes[name] = cfg.mode;
    }
  }
  return modes;
}

function resolveModelTier(
  name: string,
  cfg: AntigravityAgentConfig,
  modelTiers: Record<string, unknown> | null,
  warnings: string[],
): string | null {
  if (modelTiers === null || cfg.modelRaw === null) {
    return null;
  }
  if (cfg.modelEnvVar === null) {
    warnings.push(
      `agent.${name} 的 model 不是环境变量档位引用` +
        `（${JSON.stringify(cfg.modelRaw)}），跳过 model 字段`,
    );
    return null;
  }
  if (!Object.hasOwn(modelTiers, cfg.modelEnvVar)) {
    warnings.push(
      `agent.${name} 引用的 ${cfg.modelEnvVar} 未在` +
        " [antigravity.model_tiers] 中映射，跳过 model 字段",
    );
    return null;
  }
  const tier = modelTiers[cfg.modelEnvVar];
  if (typeof tier !== "string" || !VALID_MODEL_TIERS.has(tier)) {
    const valid = [...VALID_MODEL_TIERS].sort().join(", ");
    warnings.push(
      `[antigravity.model_tiers].${cfg.modelEnvVar} 的值无效` +
        `（${JSON.stringify(tier)}），仅支持 ${valid}，` +
        `跳过 agent.${name} 的 model 字段`,
    );
    return null;
  }
  return tier;
}

/**
 * Derives an Antigravity built-in tool allowlist from top-level permission
 * denials. Returns null when no tool category is denied so the host grants
 * its full built-in toolset.
 */
export function resolveAntigravityTools(
  mode: "primary" | "subagent",
  permission: Record<string, unknown>,
): string[] | null {
  const denyEdit = permission.edit === "deny";
  const denyBash = permission.bash === "deny";
  const denyWebsearch = permission.websearch === "deny";
  const denySubagent = permission.subagent === "deny";
  const denyAsk = permission.ask === "deny";

  if (!denyEdit && !denyBash && !denyWebsearch && !denySubagent && !denyAsk) {
    return null;
  }

  const tools: string[] = ["read_file"];
  if (!denyEdit) tools.push("write_file", "edit_file");
  if (!denyBash) tools.push("run_command", "manage_task");
  if (!denyWebsearch) tools.push("search_web");
  if (!denySubagent) tools.push("invoke_subagent", "manage_subagents");
  if (!denyAsk) tools.push("ask_question");
  if (mode === "primary") tools.push("update_steps");
  tools.push("send_message");
  return tools;
}

/** Serializes one Antigravity custom agent definition to Markdown. */
export function renderAgentMarkdown(params: {
  readonly name: string;
  readonly description: string;
  readonly mainAgent: boolean;
  readonly subagent: boolean;
  readonly prompt: string;
  readonly model: string | null;
  readonly tools: readonly string[] | null;
}): string {
  const lines = [
    "---",
    `name: ${params.name}`,
    `description: ${JSON.stringify(params.description)}`,
    `mainAgent: ${params.mainAgent ? "true" : "false"}`,
    `subagent: ${params.subagent ? "true" : "false"}`,
  ];
  if (params.model !== null) {
    lines.push(`model: ${params.model}`);
  }
  if (params.tools !== null) {
    lines.push("tools:");
    for (const tool of params.tools) {
      lines.push(`  - ${tool}`);
    }
  }
  lines.push("---");
  return `${lines.join("\n")}\n\n${params.prompt.replace(/\n+$/, "")}\n`;
}

function renderPluginManifest(version: string | null): string {
  const manifest: Record<string, string> = {
    $schema: PLUGIN_SCHEMA,
    name: PLUGIN_NAME,
    displayName: "ZooKeeper",
    description: "ZooKeeper multi-agent orchestration plugin.",
  };
  if (version !== null && version.length > 0) {
    manifest.version = version;
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Compiles the Antigravity plugin bundle purely from config input and the
 * core unit registry via `assemble()`.
 */
export function compileAntigravityPlugin(
  input: AntigravityCompileInput,
  units: readonly UnitDescriptor[] = REGISTRY,
): AntigravityCompileOutput {
  const warnings: string[] = [];
  if (input.modelTiers === null) {
    warnings.push(
      "[antigravity.model_tiers] 未配置，跳过 agent 的 model 档位写入",
    );
  }

  const assembly = assemble({
    profile: input.profile,
    units,
    bindings: capabilityBindings({ values: {} }),
    agentModes: buildAgentModes(input.agents),
  });

  const byName = new Map(
    assembly.composed.agents.map((agent) => [agent.name, agent]),
  );

  const agentFiles: Record<string, string> = {};
  let agentCount = 0;

  for (const name of assembly.selection.agents) {
    const contribution = byName.get(name);
    if (contribution === undefined) continue;

    const cfg = input.agents[name];
    if (cfg === undefined) {
      warnings.push(`config.toml 缺少 [agent.${name}] 配置，跳过导出`);
      continue;
    }
    if (cfg.disable) continue;

    if (cfg.mode !== "primary" && cfg.mode !== "subagent") {
      warnings.push(
        `agent.${name} 的 mode 缺失或无效（${JSON.stringify(cfg.mode)}），跳过导出`,
      );
      continue;
    }

    const description = contribution.description?.trim() ?? "";
    if (description.length === 0) {
      warnings.push(`agent.${name} 缺少 description 声明，跳过导出`);
      continue;
    }

    const model = resolveModelTier(name, cfg, input.modelTiers, warnings);
    const tools = resolveAntigravityTools(cfg.mode, cfg.permission);
    agentFiles[`agents/${name}.md`] = renderAgentMarkdown({
      name,
      description,
      mainAgent: cfg.mode === "primary",
      subagent: cfg.mode === "subagent",
      prompt: contribution.prompt,
      model,
      tools,
    });
    agentCount += 1;
  }

  if (agentCount === 0) {
    return { files: {}, warnings, agentCount: 0 };
  }

  return {
    files: {
      "plugin.json": renderPluginManifest(input.version),
      ...agentFiles,
    },
    warnings,
    agentCount,
  };
}
