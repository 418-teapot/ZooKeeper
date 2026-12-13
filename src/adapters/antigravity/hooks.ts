import { fileURLToPath } from "node:url";
import {
  type AgentHookSpec,
  resolveAgentHookSpec,
  resolveDelegatedSubagents,
  resolveExportableAgents,
  resolveSelectedAntigravityHooks,
  type StopHookBudgets,
} from "./agents.js";
import { PLUGIN_NAME } from "./manifest.js";
import type {
  AntigravityAgentHookConfig,
  AntigravityHookConfig,
  BundleDelta,
  CleanSpec,
  CompileContext,
  PluginComponent,
} from "./types.js";

const LEGACY_HOOKS_FILE = "hooks.json";
const AGENT_HOOKS_DIR = "agent-hooks";
const HOOKS_DIR = "hooks";
const HOOK_SCRIPT_REL = `${HOOKS_DIR}/zoo-hook.js`;
const HOOK_CLI_ENTRY = fileURLToPath(new URL("./hook-cli.ts", import.meta.url));
const JSON_ERROR_POST_TOOL_MATCHER =
  "^(write_file|edit_file|ask_question|update_steps|manage_task|manage_subagents|send_message|mcp_.*)$";
const EDIT_TOOL_MATCHER = "^(write_file|edit_file)$";
const DEFAULT_HOOK_TIMEOUT_SECONDS = 10;
const AUTO_DEBUG_STOP_TIMEOUT_SECONDS = 300;

interface BunBuildOutput {
  readonly success: boolean;
  readonly outputs: readonly { text(): Promise<string> }[];
  readonly logs: readonly { message?: string }[];
}

interface BunGlobal {
  build(options: {
    entrypoints: string[];
    target?: "bun" | "browser" | "node";
    format?: "esm" | "cjs" | "iife";
    minify?: boolean;
    define?: Record<string, string>;
  }): Promise<BunBuildOutput>;
}

function getBunBuilder(): BunGlobal["build"] {
  const bun = (globalThis as { Bun?: Partial<BunGlobal> }).Bun;
  if (typeof bun?.build !== "function") {
    throw new Error("Bun.build is required to bundle Antigravity hooks");
  }
  return bun.build.bind(bun);
}

function makeHookCommand(
  agentName: string,
  timeout = DEFAULT_HOOK_TIMEOUT_SECONDS,
) {
  return {
    type: "command",
    command: `bun ../${HOOK_SCRIPT_REL} --agent ${agentName}`,
    timeout,
  };
}

function makeCommandEntry(agentName: string, matcher: string) {
  return {
    matcher,
    hooks: [makeHookCommand(agentName)],
  };
}

/** Renders a per-agent hook file under `agent-hooks/<name>.json`. */
export function renderAgentHookConfig(
  agentName: string,
  spec: AgentHookSpec,
): string {
  const preToolUse = [];
  if (spec.subagentPrompt) {
    preToolUse.push(makeCommandEntry(agentName, "^invoke_subagent$"));
  }
  if (spec.shellRules.length > 0) {
    preToolUse.push(makeCommandEntry(agentName, "^run_command$"));
  }
  if (spec.editRules.length > 0) {
    preToolUse.push(makeCommandEntry(agentName, EDIT_TOOL_MATCHER));
  }

  const postToolUse = [];
  if (spec.jsonErrorNudge) {
    postToolUse.push(makeCommandEntry(agentName, JSON_ERROR_POST_TOOL_MATCHER));
  } else if (spec.directWorkNudge) {
    postToolUse.push(makeCommandEntry(agentName, EDIT_TOOL_MATCHER));
  }

  const preInvocation = spec.postSubagentNudge
    ? [makeHookCommand(agentName)]
    : [];

  const hasStopHook =
    spec.todoContinuationMaxWakes !== undefined ||
    spec.autoDebugMaxWakes !== undefined;
  const stopTimeout =
    spec.autoDebugMaxWakes !== undefined
      ? AUTO_DEBUG_STOP_TIMEOUT_SECONDS
      : DEFAULT_HOOK_TIMEOUT_SECONDS;
  const stop = hasStopHook ? [makeHookCommand(agentName, stopTimeout)] : [];

  const group: Record<string, unknown> = {
    enabled: true,
    ...(preToolUse.length > 0 ? { PreToolUse: preToolUse } : {}),
    ...(postToolUse.length > 0 ? { PostToolUse: postToolUse } : {}),
    ...(preInvocation.length > 0 ? { PreInvocation: preInvocation } : {}),
    ...(stop.length > 0 ? { Stop: stop } : {}),
  };

  const config = {
    [`${PLUGIN_NAME}-${agentName}`]: group,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

async function bundleHookCli(config: AntigravityHookConfig): Promise<string> {
  const build = getBunBuilder();
  const result = await build({
    entrypoints: [HOOK_CLI_ENTRY],
    target: "bun",
    format: "esm",
    minify: false,
    define: {
      __ZOO_HOOK_CONFIG__: JSON.stringify(config),
    },
  });

  if (!result.success || result.outputs.length === 0) {
    const details = result.logs
      .map((entry) => entry.message)
      .filter((msg): msg is string => Boolean(msg))
      .join("; ");
    throw new Error(
      `Failed to bundle Antigravity hook CLI${details ? `: ${details}` : ""}`,
    );
  }

  return result.outputs[0].text();
}

export const hooksComponent: PluginComponent = {
  name: "hooks",
  categories: ["hooks"],
  async compile(ctx: CompileContext): Promise<BundleDelta> {
    const cleans: readonly CleanSpec[] = [
      { dir: ".", suffix: LEGACY_HOOKS_FILE, backup: true },
      { dir: AGENT_HOOKS_DIR, suffix: null, backup: true },
      { dir: HOOKS_DIR, suffix: null, backup: true },
    ];
    const warnings: string[] = [];

    const exportable = resolveExportableAgents(ctx);
    const exportedSubagents = exportable
      .filter((entry) => entry.mode === "subagent")
      .map((entry) => entry.name);
    const selectedHooks = resolveSelectedAntigravityHooks(
      ctx.selection.report.selected,
    );
    const stopBudgets: StopHookBudgets = {
      continuationMaxWakes: ctx.continuationConfig?.maxWakes,
      autoDebugMaxWakes: ctx.autoDebugConfig?.maxWakes,
    };

    const writes: Record<string, string> = {};
    const agentsConfig: Record<string, AntigravityAgentHookConfig> = {};
    let agentHookCount = 0;

    for (const agent of exportable) {
      const delegated = resolveDelegatedSubagents(agent, exportedSubagents);
      const spec = resolveAgentHookSpec(
        agent,
        selectedHooks,
        delegated.length > 0,
        (index) => {
          if (index < 0) {
            warnings.push(
              `[agents.${agent.name}.permissions.rules] 需为数组，已忽略`,
            );
          } else {
            warnings.push(
              `[agents.${agent.name}.permissions.rules][${index}] 无效，跳过`,
            );
          }
        },
        stopBudgets,
      );
      if (spec === null) continue;

      writes[`${AGENT_HOOKS_DIR}/${agent.name}.json`] = renderAgentHookConfig(
        agent.name,
        spec,
      );
      agentsConfig[agent.name] = {
        ...(spec.subagentPrompt ? { subagentPrompt: true } : {}),
        ...(spec.jsonErrorNudge ? { jsonErrorNudge: true } : {}),
        ...(spec.directWorkNudge ? { directWorkNudge: true } : {}),
        ...(spec.postSubagentNudge ? { postSubagentNudge: true } : {}),
        ...(spec.todoContinuationMaxWakes !== undefined
          ? { todoContinuationMaxWakes: spec.todoContinuationMaxWakes }
          : {}),
        ...(spec.autoDebugMaxWakes !== undefined
          ? { autoDebugMaxWakes: spec.autoDebugMaxWakes }
          : {}),
        ...(spec.shellRules.length > 0 ? { shellRules: spec.shellRules } : {}),
        ...(spec.editRules.length > 0 ? { editRules: spec.editRules } : {}),
      };
      agentHookCount += 1;
    }

    if (agentHookCount === 0) {
      return warnings.length > 0 ? { cleans, warnings } : { cleans };
    }

    writes[HOOK_SCRIPT_REL] = await bundleHookCli({
      limits: ctx.limits,
      agents: agentsConfig,
    });

    return {
      writes,
      cleans,
      warnings,
      summary: [{ singular: "hook", count: agentHookCount }],
    };
  },
};
