import type { ComposedResult } from "../../core/compose.js";
import type { Capabilities } from "../../core/ports/index.js";
import type {
  AgentMaterialisation,
  HostMaterialisation,
  Selection,
} from "../../core/selection.js";
import type { AgentContribution } from "../../core/unit.js";
import { log } from "../../utils/logger.js";

function materialisedAgent(
  agents: Record<string, any>,
  name: string,
): Record<string, any> | null {
  const agent = agents[name];
  if (typeof agent !== "object" || agent === null) return null;
  if (agent.disable === true) return null;
  return agent;
}

function hostMaterialisation(config: any): AgentMaterialisation {
  const agents: string[] = [];
  const defaultAgents: string[] = [];
  const table = config?.agent;
  if (table === null || typeof table !== "object" || Array.isArray(table)) {
    return { agents, defaultAgents };
  }
  for (const name of Object.keys(table)) {
    const agent = materialisedAgent(table, name);
    if (agent === null) continue;
    agents.push(name);
    if (agent.mode === "subagent" || agent.hidden === true) continue;
    defaultAgents.push(name);
  }
  return { agents, defaultAgents };
}

/** Reads materialised host agents; failures return an unavailable fact set. */
export async function readHostMaterialisation(
  client: any,
): Promise<HostMaterialisation> {
  const api = client?.config;
  if (typeof api?.get !== "function") {
    return {
      kind: "unavailable",
      cause: "no-api",
      detail: "宿主 SDK 客户端缺少 config.get，无法预读宿主配置",
    };
  }
  let result: any;
  try {
    result = await api.get();
  } catch (err) {
    return {
      kind: "unavailable",
      cause: "request-failed",
      detail: String(err),
    };
  }
  const data = result?.data;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    const error = JSON.stringify(result?.error) ?? "无";
    return {
      kind: "unavailable",
      cause: "no-data",
      detail: `宿主 config.get 未返回配置数据（error: ${error}）`,
    };
  }
  return { kind: "available", facts: hostMaterialisation(data) };
}

function unmaterialisedSelection(
  agents: Record<string, any>,
  selection: Selection,
): string[] {
  const problems: string[] = [];
  const missing = selection.agents.filter(
    (name) => materialisedAgent(agents, name) === null,
  );
  if (missing.length > 0) {
    problems.push(
      `选中的 agent 未由宿主配置物化（缺失或被禁用）：${missing.join(", ")}`,
    );
  }
  const orchestrator = selection.orchestrator;
  if (orchestrator === undefined) return problems;
  const agent = materialisedAgent(agents, orchestrator);
  if (agent?.mode === "subagent") {
    problems.push(
      `orchestrator "${orchestrator}" 在宿主配置中是 subagent，不能作为默认 agent`,
    );
  }
  if (agent?.hidden === true) {
    problems.push(
      `orchestrator "${orchestrator}" 在宿主配置中是 hidden，不能作为默认 agent`,
    );
  }
  return problems;
}

function logPluginInit(
  agents: Record<string, any>,
  skills: string[],
  limits: Partial<Capabilities>["limits"],
): void {
  log.info({
    hook: "plugin",
    event: "plugin_init",
    agents: Object.keys(agents),
    skills,
    limits,
  });
}

function injectAgentPrompts(
  agents: Record<string, any>,
  agentContributions: AgentContribution[],
): void {
  for (const contribution of agentContributions) {
    const agent = agents[contribution.name];
    if (typeof agent !== "object" || agent === null) continue;
    if (contribution.prompt) {
      agent.prompt = contribution.prompt;
      log.debug({
        hook: "plugin",
        event: "agent_loaded",
        agent: contribution.name,
        prompt_len: contribution.prompt.length,
      });
    }
  }
}

function registerSkillPaths(config: any, skillPaths: readonly string[]): void {
  config.skills ??= {};
  config.skills.paths ??= [];
  config.skills.paths.push(...skillPaths);
}

function registerProfileToolsInConfig(
  config: any,
  profileTools: string[],
): void {
  if (
    !profileTools.includes("compress") &&
    !profileTools.includes("decompress")
  ) {
    return;
  }
  config.experimental ??= {};
  config.experimental.primary_tools ??= [];
  if (
    profileTools.includes("compress") &&
    !config.experimental.primary_tools.includes("compress")
  ) {
    config.experimental.primary_tools.push("compress");
  }
  if (
    profileTools.includes("decompress") &&
    !config.experimental.primary_tools.includes("decompress")
  ) {
    config.experimental.primary_tools.push("decompress");
  }
}

function registerCommands(config: any, composed: ComposedResult): void {
  for (const [name, contribution] of Object.entries(composed.commands)) {
    config.command ??= {};
    config.command[name] = {
      template: "",
      description: contribution.description,
    };
  }
}

/** Builds config hook; mutates host config, throws on an invalid profile. */
export function createConfigHook(
  composed: ComposedResult,
  deps: Partial<Capabilities>,
  selection: Selection,
  skillPaths: readonly string[],
): (config: any) => Promise<void> {
  return async (config: any): Promise<void> => {
    const agents = config.agent ?? {};
    logPluginInit(
      agents,
      composed.skills.map((s) => s.name),
      deps.limits,
    );
    if (selection.status !== "ready") return;

    const problems = unmaterialisedSelection(agents, selection);
    if (problems.length > 0) {
      throw new Error(`宿主配置无法运行选中的 profile：${problems.join("；")}`);
    }

    if (selection.orchestrator !== undefined) {
      config.default_agent = selection.orchestrator;
    }

    injectAgentPrompts(agents, composed.agents);
    registerSkillPaths(config, skillPaths);
    registerProfileToolsInConfig(config, Object.keys(composed.tools));
    registerCommands(config, composed);
  };
}
