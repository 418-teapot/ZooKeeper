import { resolve } from "node:path";
import { isDelegationAllowed } from "../../core/delegation.js";
import { ORCHESTRATOR_AGENT_NAME } from "../../core/orchestrator.js";
import {
  type EditRule,
  parseAgentPermissionRules,
  type ShellRule,
} from "../../core/permissions/permission-rules.js";
import {
  filterAllowedSkills,
  parseAgentSkillRules,
} from "../../core/permissions/skill-permissions.js";
import { isRecord } from "../../core/records.js";
import type {
  AntigravityAgentConfig,
  AntigravityAgentPermissions,
  BundleDelta,
  CompileContext,
  PluginComponent,
  SummaryItem,
} from "./types.js";

const AGENTS_DIR = "agents";
const SUBAGENTS_DIR = "subagents";
const AGENT_SKILLS_DIR = "agent-skills";
const AGENT_HOOKS_DIR = "agent-hooks";

export const VALID_MODEL_TIERS: ReadonlySet<string> = new Set([
  "inherit",
  "flash_lite",
  "flash",
  "pro",
]);

function resolveModelTier(
  name: string,
  cfg: AntigravityAgentConfig,
  tierMap: Record<string, unknown> | null,
  warnings: string[],
): string | null {
  if (
    !isRecord(tierMap) ||
    typeof cfg.tier !== "string" ||
    cfg.tier.length === 0
  ) {
    return null;
  }
  if (!Object.hasOwn(tierMap, cfg.tier)) {
    warnings.push(
      `agents.${name} 引用的 tier ${JSON.stringify(cfg.tier)} 未在` +
        " [hosts.antigravity.tier_map] 中映射，跳过 model 字段",
    );
    return null;
  }
  const tier = tierMap[cfg.tier];
  if (typeof tier !== "string" || !VALID_MODEL_TIERS.has(tier)) {
    const valid = [...VALID_MODEL_TIERS].sort().join(", ");
    warnings.push(
      `[hosts.antigravity.tier_map].${cfg.tier} 的值无效` +
        `（${JSON.stringify(tier)}），仅支持 ${valid}，` +
        `跳过 agents.${name} 的 model 字段`,
    );
    return null;
  }
  return tier;
}

export function getDeniedVerbs(
  permissions: AntigravityAgentPermissions,
): Set<string> {
  if (!Array.isArray(permissions.deny)) return new Set();
  return new Set(
    permissions.deny.filter((item): item is string => typeof item === "string"),
  );
}

/**
 * Derives an explicit Antigravity built-in tool allowlist from agent mode and
 * permission denials. Always returns an explicit list because omitting `tools`
 * falls back to Antigravity's read-only default toolset.
 */
export function resolveAntigravityTools(
  mode: "primary" | "subagent",
  permissions: AntigravityAgentPermissions,
  allowSubagents = true,
): string[] {
  const denied = getDeniedVerbs(permissions);
  const tools: string[] = ["read_file"];
  if (!denied.has("edit")) tools.push("write_file", "edit_file");
  if (!denied.has("shell")) tools.push("run_command", "manage_task");
  if (!denied.has("websearch")) tools.push("search_web");
  if (allowSubagents && !denied.has("subagent")) {
    tools.push("invoke_subagent", "manage_subagents");
  }
  if (!denied.has("ask")) tools.push("ask_question");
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
  readonly tools: readonly string[];
  readonly agents?: readonly string[];
  readonly skills?: readonly string[];
  readonly hooks?: readonly string[];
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
  if (params.tools.length > 0) {
    lines.push("tools:");
    for (const tool of params.tools) {
      lines.push(`  - ${tool}`);
    }
  }
  if (params.agents && params.agents.length > 0) {
    lines.push("agents:");
    for (const agentPath of params.agents) {
      lines.push(`  - ${agentPath}`);
    }
  }
  if (params.skills && params.skills.length > 0) {
    lines.push("skills:");
    for (const skillPath of params.skills) {
      lines.push(`  - ${skillPath}`);
    }
  }
  if (params.hooks && params.hooks.length > 0) {
    lines.push("hooks:");
    for (const hookPath of params.hooks) {
      lines.push(`  - ${hookPath}`);
    }
  }
  lines.push("---");
  return `${lines.join("\n")}\n\n${params.prompt.replace(/\n+$/, "")}\n`;
}

export interface ExportableAgent {
  readonly name: string;
  readonly mode: "primary" | "subagent";
  readonly description: string;
  readonly prompt: string;
  readonly cfg: AntigravityAgentConfig;
}

/** Collects exported agents from selection and runtimeState config. */
export function resolveExportableAgents(
  ctx: CompileContext,
  warnings?: string[],
): ExportableAgent[] {
  const agentConfigs = isRecord(ctx.input.runtimeState.agents)
    ? ctx.input.runtimeState.agents
    : {};
  const byName = new Map(
    ctx.composed.agents.map((agent) => [agent.name, agent]),
  );
  const exportable: ExportableAgent[] = [];

  for (const name of ctx.selection.agents) {
    const contribution = byName.get(name);
    if (contribution === undefined) continue;

    const rawCfg = Object.hasOwn(agentConfigs, name)
      ? agentConfigs[name]
      : undefined;
    if (!isRecord(rawCfg)) {
      warnings?.push(`config.toml 缺少 [agents.${name}] 配置，跳过导出`);
      continue;
    }
    const cfg = rawCfg as unknown as AntigravityAgentConfig;

    if (cfg.mode !== "primary" && cfg.mode !== "subagent") {
      warnings?.push(
        `agents.${name} 的 mode 缺失或无效（${JSON.stringify(cfg.mode)}），跳过导出`,
      );
      continue;
    }

    const description = contribution.description?.trim() ?? "";
    if (description.length === 0) {
      warnings?.push(`agents.${name} 缺少 description 声明，跳过导出`);
      continue;
    }

    exportable.push({
      name,
      mode: cfg.mode,
      description,
      prompt: contribution.prompt,
      cfg: {
        mode: cfg.mode,
        tier: typeof cfg.tier === "string" ? cfg.tier : null,
        permissions: isRecord(cfg.permissions)
          ? (cfg.permissions as AntigravityAgentPermissions)
          : {},
      },
    });
  }

  return exportable;
}

export interface SelectedAntigravityHooks {
  readonly subagentPrompt: boolean;
  readonly jsonErrorNudge: boolean;
  readonly directWorkNudge: boolean;
  readonly postSubagentNudge: boolean;
  readonly todoContinuation: boolean;
  readonly autoDebug: boolean;
}

export interface StopHookBudgets {
  readonly continuationMaxWakes?: number;
  readonly autoDebugMaxWakes?: number;
}

export interface AgentHookSpec {
  readonly subagentPrompt: boolean;
  readonly jsonErrorNudge: boolean;
  readonly directWorkNudge: boolean;
  readonly postSubagentNudge: boolean;
  readonly todoContinuationMaxWakes?: number;
  readonly autoDebugMaxWakes?: number;
  readonly shellRules: readonly ShellRule[];
  readonly editRules: readonly EditRule[];
}

/** Extracts Antigravity-supported hook toggles from selected unit names. */
export function resolveSelectedAntigravityHooks(
  selected: readonly string[],
): SelectedAntigravityHooks {
  return {
    subagentPrompt: selected.includes("subagent-prompt"),
    jsonErrorNudge: selected.includes("json-error-nudge"),
    directWorkNudge: selected.includes("direct-work-nudge"),
    postSubagentNudge: selected.includes("post-subagent-nudge"),
    todoContinuation: selected.includes("todo-continuation"),
    autoDebug: selected.includes("auto-debug"),
  };
}

/** Resolves which exported subagents an agent may delegate to. */
export function resolveDelegatedSubagents(
  agent: ExportableAgent,
  exportedSubagents: readonly string[],
): string[] {
  const denied = getDeniedVerbs(agent.cfg.permissions);
  if (denied.has("subagent")) return [];
  return exportedSubagents.filter(
    (target) =>
      target !== agent.name && isDelegationAllowed(agent.name, target).allowed,
  );
}

/** Derives per-agent hook gates, or `null` when no hook is needed. */
export function resolveAgentHookSpec(
  agent: ExportableAgent,
  selectedHooks: SelectedAntigravityHooks,
  hasDelegated: boolean,
  onInvalidRule?: (index: number, item: unknown) => void,
  stopBudgets?: StopHookBudgets,
): AgentHookSpec | null {
  const denied = getDeniedVerbs(agent.cfg.permissions);
  const subagentPrompt =
    selectedHooks.subagentPrompt && !denied.has("subagent") && hasDelegated;
  const jsonErrorNudge = selectedHooks.jsonErrorNudge;
  const directWorkNudge =
    selectedHooks.directWorkNudge &&
    agent.name === ORCHESTRATOR_AGENT_NAME &&
    agent.mode === "primary" &&
    !denied.has("edit") &&
    hasDelegated;
  const postSubagentNudge =
    selectedHooks.postSubagentNudge && !denied.has("subagent") && hasDelegated;
  const todoContinuationMaxWakes =
    selectedHooks.todoContinuation &&
    agent.mode === "primary" &&
    stopBudgets?.continuationMaxWakes !== undefined
      ? stopBudgets.continuationMaxWakes
      : undefined;
  const autoDebugMaxWakes =
    selectedHooks.autoDebug &&
    agent.mode === "primary" &&
    stopBudgets?.autoDebugMaxWakes !== undefined
      ? stopBudgets.autoDebugMaxWakes
      : undefined;

  const allowShell = !denied.has("shell");
  const allowEdit = !denied.has("edit");
  const parsed =
    allowShell || allowEdit
      ? parseAgentPermissionRules(agent.cfg.permissions.rules, onInvalidRule)
      : { shell: [], edit: [] };
  const shellRules = allowShell ? parsed.shell : [];
  const editRules = allowEdit ? parsed.edit : [];

  if (
    !subagentPrompt &&
    !jsonErrorNudge &&
    !directWorkNudge &&
    !postSubagentNudge &&
    todoContinuationMaxWakes === undefined &&
    autoDebugMaxWakes === undefined &&
    shellRules.length === 0 &&
    editRules.length === 0
  ) {
    return null;
  }
  return {
    subagentPrompt,
    jsonErrorNudge,
    directWorkNudge,
    postSubagentNudge,
    ...(todoContinuationMaxWakes !== undefined
      ? { todoContinuationMaxWakes }
      : {}),
    ...(autoDebugMaxWakes !== undefined ? { autoDebugMaxWakes } : {}),
    shellRules,
    editRules,
  };
}

export const agentsComponent: PluginComponent = {
  name: "agents",
  categories: ["agents", "skills"],
  compile(ctx: CompileContext): BundleDelta {
    const warnings: string[] = [];
    const { tierMap } = ctx.input;
    const validTiers = isRecord(tierMap) ? tierMap : null;
    if (validTiers === null && ctx.selection.agents.length > 0) {
      warnings.push(
        "[hosts.antigravity.tier_map] 未配置，跳过 agent 的 model 档位写入",
      );
    }

    const exportable = resolveExportableAgents(ctx, warnings);

    const cleans = [
      { dir: AGENTS_DIR, suffix: ".md", backup: true },
      { dir: SUBAGENTS_DIR, suffix: ".md", backup: true },
      { dir: AGENT_SKILLS_DIR, suffix: null, backup: true },
    ] as const;

    if (exportable.length === 0) {
      return { cleans, warnings };
    }

    const exportedSubagents = exportable
      .filter((entry) => entry.mode === "subagent")
      .map((entry) => entry.name);
    const selectedHooks = resolveSelectedAntigravityHooks(
      ctx.selection.report.selected,
    );
    const hooksEnabled = ctx.hooksEnabled === true;
    const stopBudgets: StopHookBudgets = {
      continuationMaxWakes: ctx.continuationConfig?.maxWakes,
      autoDebugMaxWakes: ctx.autoDebugConfig?.maxWakes,
    };
    const selectedSkills = ctx.composed.skills.map((skill) => skill.name);
    const referencedSkills = new Set<string>();
    const writes: Record<string, string> = {};

    for (const entry of exportable) {
      const { name, mode, description, prompt, cfg } = entry;
      const delegated = resolveDelegatedSubagents(entry, exportedSubagents);
      const agentPaths = delegated.map((target) =>
        mode === "primary"
          ? `../${SUBAGENTS_DIR}/${target}.md`
          : `./${target}.md`,
      );
      const skillRules =
        cfg.permissions.skills === undefined
          ? undefined
          : parseAgentSkillRules(cfg.permissions, (key) => {
              warnings.push(
                `[agents.${name}.permissions.skills].${key} 的值无效，跳过`,
              );
            });
      const allowedSkills = filterAllowedSkills(selectedSkills, skillRules);
      for (const skill of allowedSkills) referencedSkills.add(skill);
      const skillPaths = allowedSkills.map(
        (skill) => `../${AGENT_SKILLS_DIR}/${skill}`,
      );
      const hookPaths =
        hooksEnabled &&
        resolveAgentHookSpec(
          entry,
          selectedHooks,
          delegated.length > 0,
          undefined,
          stopBudgets,
        ) !== null
          ? [`../${AGENT_HOOKS_DIR}/${name}.json`]
          : undefined;

      const model = resolveModelTier(name, cfg, validTiers, warnings);
      const tools = resolveAntigravityTools(
        mode,
        cfg.permissions,
        agentPaths.length > 0,
      );
      const dir = mode === "primary" ? AGENTS_DIR : SUBAGENTS_DIR;
      writes[`${dir}/${name}.md`] = renderAgentMarkdown({
        name,
        description,
        mainAgent: mode === "primary",
        subagent: mode === "subagent",
        prompt,
        model,
        tools,
        agents: agentPaths,
        skills: skillPaths,
        hooks: hookPaths,
      });
    }

    const copies: Record<string, string> = {};
    const skillsRoot = resolve(ctx.input.projectDir, "skills");
    for (const skill of selectedSkills) {
      if (referencedSkills.has(skill)) {
        copies[`${AGENT_SKILLS_DIR}/${skill}`] = resolve(skillsRoot, skill);
      }
    }

    const summary: SummaryItem[] = [
      { singular: "agent", count: exportable.length },
    ];
    if (referencedSkills.size > 0) {
      summary.push({ singular: "skill", count: referencedSkills.size });
    }

    return { writes, copies, cleans, warnings, summary };
  },
};
