import {
  createOpenCodeHost,
  promptAndWaitSettled,
  type ScenarioDefinition,
} from "../harness/runtime.js";

const EXPECTED_DISABLED_BUILTINS = ["plan", "build", "general", "explore"];
const EXPECTED_COMMANDS = ["go", "debug"];
const EXPECTED_TOOLS = ["compress", "decompress", "todo", "subagent"];

export const startupSurface: ScenarioDefinition = {
  id: "startup-surface",
  title: "插件激活、Agent 合并、命令/Skill 与工具增强注册",
  risk: "ZooKeeper 插件未能激活，或 agent/command/skill/tool transform 未生效",
  async run(ctx) {
    const host = await createOpenCodeHost({ directory: ctx.directory });
    try {
      const plugins = await host.oc.plugin.list({
        location: { directory: ctx.directory },
      });
      const zkPlugin = plugins.data.find((p) => p.id === "zookeeper");
      ctx.checks.add({
        id: "plugin_active",
        title: "zookeeper 插件状态为 active",
        status: zkPlugin?.state.status === "active",
        detail: `state=${JSON.stringify(zkPlugin?.state ?? null)}`,
        evidence: "oc.plugin.list",
      });

      const agentsRes = await host.oc.agent.list({
        location: { directory: ctx.directory },
      });
      const agentMap = new Map(agentsRes.data.map((a) => [a.name, a]));
      const dolphin = agentMap.get("dolphin");
      const dolphinPrompt = dolphin?.system ?? "";
      ctx.checks.add({
        id: "dolphin_prompt_merged",
        title: "dolphin agent 存在且携带 ZooKeeper 提示词",
        status:
          dolphin !== undefined &&
          dolphin.mode === "primary" &&
          dolphinPrompt.includes("dolphin") &&
          dolphinPrompt.length > 200,
        detail: `mode=${dolphin?.mode ?? "missing"} systemLen=${dolphinPrompt.length}`,
        evidence: "oc.agent.list",
      });

      const defaultSession = await host.oc.session.create({
        location: { directory: ctx.directory },
        title: "default-agent-check",
      });
      ctx.checks.add({
        id: "default_agent_dolphin",
        title: "dolphin 为默认 agent（agent.list 首位且首轮执行使用 dolphin）",
        status: agentsRes.data[0]?.name === "dolphin",
        detail: `firstAgent=${JSON.stringify(agentsRes.data[0]?.name)} createAgent=${JSON.stringify(defaultSession.agent)}`,
        evidence: "oc.agent.list",
      });

      const leakedBuiltins = EXPECTED_DISABLED_BUILTINS.filter((name) => {
        const info = agentMap.get(name);
        return info !== undefined && info.hidden !== true;
      });
      ctx.checks.add({
        id: "builtins_disabled",
        title: "内置 plan/build/general/explore 已被禁用",
        status: leakedBuiltins.length === 0,
        detail: `visibleBuiltins=${JSON.stringify(leakedBuiltins)} totalAgents=${agentsRes.data.length}`,
        evidence: "oc.agent.list",
      });

      const commandsRes = await host.oc.command.list({
        location: { directory: ctx.directory },
      });
      const commandNames = commandsRes.data.map((c) => c.name);
      const missingCommands = EXPECTED_COMMANDS.filter(
        (name) => !commandNames.includes(name),
      );
      ctx.checks.add({
        id: "commands_registered",
        title: "/go 与 /debug 等 ZooKeeper 命令已注册",
        status: missingCommands.length === 0,
        detail: `commands=${JSON.stringify(commandNames)}`,
        evidence: "oc.command.list",
      });

      const skillsRes = await host.oc.skill.list({
        location: { directory: ctx.directory },
      });
      const skillNames = skillsRes.data.map((s) => s.name);
      ctx.checks.add({
        id: "skills_registered",
        title: "ZooKeeper skills 已加载注册",
        status:
          skillNames.includes("first-principles") &&
          skillNames.includes("git-commit") &&
          skillNames.includes("wiki-query"),
        detail: `skillsCount=${skillNames.length} sample=${JSON.stringify(skillNames.slice(0, 6))}`,
        evidence: "oc.skill.list",
      });

      ctx.mockLlm.setResponder(() => ({
        type: "text",
        text: "startup-surface-ok",
      }));
      const settled = await promptAndWaitSettled(host.oc, host.collector, {
        sessionID: defaultSession.id,
        text: "请确认当前可用工具",
      });
      const stepStarted = host.collector.events.find(
        (ev) =>
          ev.type === "session.step.started" &&
          (ev.data as { sessionID?: unknown } | undefined)?.sessionID ===
            defaultSession.id,
      );
      const stepAgent = (stepStarted?.data as { agent?: unknown } | undefined)
        ?.agent;
      const req = ctx.mockLlm.requests[0];
      const toolNames = req?.tools.map((t) => t.name) ?? [];
      const missingTools = EXPECTED_TOOLS.filter(
        (name) => !toolNames.includes(name),
      );
      const subagentTool = req?.tools.find((t) => t.name === "subagent");
      const promptProp = (
        subagentTool?.parameters?.properties as
          | Record<string, { description?: string }>
          | undefined
      )?.prompt;
      const enhancedPromptDesc = promptProp?.description ?? "";

      ctx.checks.add({
        id: "tools_registered_and_enhanced",
        title:
          "compress/decompress/todo/subagent 工具已注册且 subagent 描述已增强",
        status:
          settled.type === "session.execution.succeeded" &&
          stepAgent === "dolphin" &&
          missingTools.length === 0 &&
          enhancedPromptDesc.includes("**SUMMARY:**") &&
          enhancedPromptDesc.includes("**ACCEPTANCE:**"),
        detail: `settled=${settled.type} stepAgent=${JSON.stringify(stepAgent)} missingTools=${JSON.stringify(missingTools)} subagentPromptHint=${enhancedPromptDesc.includes("**SUMMARY:**")}`,
        evidence: "mock-llm request.tools",
      });
    } finally {
      await host.dispose();
    }
  },
};
