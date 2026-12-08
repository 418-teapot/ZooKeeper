import type {
  AntigravityAgentConfig,
  BundleDelta,
  CompileContext,
  PluginComponent,
} from "./types.js";

export const VALID_MODEL_TIERS: ReadonlySet<string> = new Set([
  "inherit",
  "flash_lite",
  "flash",
  "pro",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveModelTier(
  name: string,
  cfg: AntigravityAgentConfig,
  modelTiers: Record<string, unknown> | null,
  warnings: string[],
): string | null {
  if (!isPlainRecord(modelTiers) || cfg.modelRaw === null) {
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

export const agentsComponent: PluginComponent = {
  name: "agents",
  category: "agents",
  compile(ctx: CompileContext): BundleDelta {
    const warnings: string[] = [];
    const { agents: agentConfigs, modelTiers } = ctx.input;
    const validTiers = isPlainRecord(modelTiers) ? modelTiers : null;
    if (validTiers === null && ctx.selection.agents.length > 0) {
      warnings.push(
        "[antigravity.model_tiers] 未配置，跳过 agent 的 model 档位写入",
      );
    }

    const byName = new Map(
      ctx.composed.agents.map((agent) => [agent.name, agent]),
    );
    const writes: Record<string, string> = {};
    let count = 0;

    for (const name of ctx.selection.agents) {
      const contribution = byName.get(name);
      if (contribution === undefined) continue;

      const cfg = Object.hasOwn(agentConfigs, name)
        ? agentConfigs[name]
        : undefined;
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

      const model = resolveModelTier(name, cfg, validTiers, warnings);
      const tools = resolveAntigravityTools(cfg.mode, cfg.permission);
      writes[`agents/${name}.md`] = renderAgentMarkdown({
        name,
        description,
        mainAgent: cfg.mode === "primary",
        subagent: cfg.mode === "subagent",
        prompt: contribution.prompt,
        model,
        tools,
      });
      count += 1;
    }

    const cleans = [{ dir: "agents", suffix: ".md", backup: true }] as const;
    if (count === 0) {
      return { cleans, warnings };
    }

    return {
      writes,
      cleans,
      warnings,
      notices: [`Antigravity agents: 已导出 ${count} 个`],
    };
  },
};
