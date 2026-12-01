import type { Capabilities } from "../core/ports/index.js";
import type {
  SubagentDriver,
  SubagentResult,
} from "../core/subagent/driver.js";
import type { UpdateRunPatch } from "../core/subagent/registry.js";
import { runSubagent } from "../core/subagent/run.js";
import { checkDelegationTarget } from "../core/subagent/target.js";
import {
  defineTool,
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
} from "../core/unit.js";
import { log } from "../utils/logger.js";

type SubagentToolInput = {
  agent: string;
  description: string;
  prompt: string;
};

let syntheticRunSeq = 0;

function validateSubagentArgs(args: unknown): SubagentToolInput {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(
      "subagent 工具参数格式错误：请提供包含 agent、description 与 prompt 三个字符串参数的对象后重试。",
    );
  }
  const input = args as Record<string, unknown>;
  const agent = input.agent;
  if (typeof agent !== "string" || agent.length === 0) {
    throw new Error(
      "subagent 工具参数错误：agent 必须是目标子 agent 名称字符串后重试。",
    );
  }
  const description = input.description;
  if (typeof description !== "string" || description.length === 0) {
    throw new Error(
      "subagent 工具参数错误：description 必须是任务的短标签字符串后重试。",
    );
  }
  const prompt = input.prompt;
  if (typeof prompt !== "string" || prompt.length === 0) {
    throw new Error(
      "subagent 工具参数错误：prompt 必须是委派任务的完整提示词字符串后重试。",
    );
  }
  return { agent, description, prompt };
}

function appendReason(text: string, reason: string): string {
  if (text.length === 0) return reason;
  return `${text}\n\n${reason}`;
}

const TIMEOUT_REASON = "子 agent 运行超时，未在限定时间内完成。";

function formatSubagentResult(result: SubagentResult): string {
  switch (result.kind) {
    case "ok":
      return result.text;
    case "aborted":
      return appendReason(result.text, "子 agent 运行被中止。");
    case "timeout":
      return appendReason(result.text, TIMEOUT_REASON);
    case "error":
      return appendReason(
        result.text,
        `子 agent 运行出错：${result.errorMessage}`,
      );
  }
}

/** Builds the subagent tool for the agent names the host allows. */
export function createSubagentTool(
  driver: SubagentDriver,
  caps: Pick<Capabilities, "resolveCallerAgent" | "runs"> &
    Partial<
      Pick<
        Capabilities,
        "agentModes" | "subagentModels" | "subagentTimeoutSeconds"
      >
    >,
  selectedAgents: readonly string[],
): ToolDefinition {
  const { runs } = caps;
  return {
    description:
      "将任务委派给一个专用的子 agent 执行。子 agent 使用全新上下文，不会继承当前会话，需要在 prompt 中提供完整的背景、目标、约束和验收标准。该工具会同步等待子 agent 完成，并返回其最终回复。",
    args: {
      agent: {
        type: "string",
        description: "用于执行该任务的专用子 agent 类型或名称。",
      },
      description: {
        type: "string",
        description: "展示给用户的任务短标签，建议使用 3-5 个词。",
      },
      prompt: {
        type: "string",
        description: `交由子 agent 执行的完整任务说明。`,
      },
    },
    required: ["agent", "description", "prompt"],
    async execute(args, call: ToolCallContext): Promise<ToolResult> {
      const input = validateSubagentArgs(args);

      const sessionID = call.sessionID;
      const caller = await caps.resolveCallerAgent(sessionID);
      if (caller === undefined) {
        return {
          text: "无法确定调用者身份：未配置主 agent，无法委派子 agent。",
        };
      }

      const verdict = checkDelegationTarget(
        input.agent,
        caps.agentModes,
        selectedAgents,
      );
      if (verdict.kind === "refused") {
        log.warn({
          hook: "subagent-tool",
          event: "target_role_blocked",
          sessionId: sessionID,
          caller,
          target: input.agent,
          reason: verdict.cause,
        });
        return { text: verdict.reason };
      }

      const signal = call.signal;

      const configuredModel = caps.subagentModels?.[input.agent];
      if (typeof configuredModel !== "string" || configuredModel.length === 0) {
        log.warn({
          hook: "subagent-tool",
          event: "model_missing",
          sessionId: sessionID,
          caller,
          target: input.agent,
        });
        return {
          text: `"${input.agent}" 未配置子 agent 模型：仅从 ~/.pi/agent/agents.json 读取模型配置，未找到该 agent 的 provider/model 条目（文件缺失、JSON 非法或该 agent 未配置 provider/model 均会导致此错误）。请运行 \`uv run python install.py\` 重新生成 agents.json 后重试。`,
        };
      }
      const model = configuredModel;

      // Keep ids unique: a duplicate reuses the existing run.
      const runId =
        call.callID ?? `${caller}-${input.agent}-${++syntheticRunSeq}`;
      const handle = runs.start({
        id: runId,
        agent: input.agent,
        parentSession: sessionID,
        label: input.description,
      });
      let finalPatch: UpdateRunPatch = {};

      const result = await runSubagent(
        driver,
        {
          agent: input.agent,
          prompt: input.prompt,
          parentSession: sessionID,
          model,
        },
        {
          signal,
          ...(caps.subagentTimeoutSeconds === undefined
            ? {}
            : { timeoutMs: caps.subagentTimeoutSeconds * 1000 }),
          log: handle.log,
          onProgress: (progress) => {
            const patch: UpdateRunPatch = {};
            if (progress.currentTool !== undefined) {
              patch.currentTool = progress.currentTool;
            }
            if (progress.tokens !== undefined) {
              patch.tokens = progress.tokens;
            }
            if (progress.model !== undefined) patch.model = progress.model;
            if (progress.childSession !== undefined) {
              patch.childSession = progress.childSession;
            }
            if (progress.sessionPath !== undefined) {
              patch.sessionPath = progress.sessionPath;
            }
            if (Object.keys(patch).length > 0) {
              if (progress.done) finalPatch = patch;
              else runs.update(runId, patch);
            }

            call.notifyChanged?.();
          },
        },
      );

      runs.finish(runId, {
        ...finalPatch,
        status:
          result.kind === "ok"
            ? "done"
            : result.kind === "error" || result.kind === "timeout"
              ? "error"
              : "aborted",
        ...(result.kind === "error"
          ? { error: result.errorMessage }
          : result.kind === "timeout"
            ? { error: TIMEOUT_REASON }
            : {}),
      });

      log.info({
        hook: "subagent-tool",
        event: "subagent_done",
        sessionId: sessionID,
        agent: input.agent,
        description: input.description,
        kind: result.kind,
      });

      return { text: formatSubagentResult(result) };
    },
  };
}

/** Registry unit of the subagent tool and its model settings. */
export const unit = defineTool({
  name: "subagent",
  needs: ["subagentDriver", "resolveCallerAgent", "runs"],
  wants: ["agentModes", "subagentModels", "subagentTimeoutSeconds"],
  uses: ["agents"],
  create(caps, uses) {
    return createSubagentTool(caps.subagentDriver, caps, uses.agents);
  },
});
