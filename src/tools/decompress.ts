import type { ContextPruningConfig } from "../core/config-types.js";
import { formatTokens } from "../core/context/context-report.js";
import {
  applyDecompress,
  evaluateGate,
  recallOutput,
  resolveTarget,
} from "../core/context/decompress.js";
import { measureMessages } from "../core/context/measure.js";
import type { ContextRuntime } from "../core/context/runtime.js";
import type { HistoryFetcher } from "../core/ports/history.js";
import type { ToolHost } from "../core/ports/tool-host.js";
import {
  defineTool,
  type ToolCallContext,
  type ToolContribution,
  type ToolDefinition,
  type ToolResult,
} from "../core/unit.js";
import { log } from "../utils/logger.js";

type DecompressToolInput = {
  blockId: string;
};

type DecompressToolMetadata = Pick<
  ToolContribution,
  "description" | "args" | "required"
>;

function validateDecompressArgs(args: unknown): DecompressToolInput {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(
      "解压工具参数格式错误：请提供包含 blockId 字符串参数的对象后重试。",
    );
  }

  const input = args as Record<string, unknown>;
  const blockId = input.blockId;
  if (typeof blockId !== "string") {
    throw new Error(
      'blockId 参数必须是字符串：请按工具参数说明提供要恢复的块 ID（如 "b3"）后重试。',
    );
  }
  return { blockId };
}

function buildDecompressToolMetadata(
  _contextConfig: ContextPruningConfig,
): DecompressToolMetadata {
  return {
    description:
      "根据块 ID 恢复被压缩块隐藏的原始消息；恢复将在下一轮上下文中生效，原文过长时会拒绝恢复。" +
      "只有当前仍显示为 [Block bN · K 条] 的块可以恢复；已经恢复过、被更大范围覆盖或已经失效的块不能恢复原文，" +
      "调用只会返回保存的摘要，不会改变状态。",
    args: {
      blockId: {
        type: "string",
        description:
          '要恢复的压缩块 id（形如 "b3"，取自当前视图的块头 [Block bN · K 条] 或索引行 --- bN: 标题 ---）',
      },
    },
    required: ["blockId"],
  };
}

/** Builds the decompress tool; each call needs an active context permit. */
export function createDecompressTool(
  host: ToolHost,
  contextConfig: ContextPruningConfig,
  runtime: ContextRuntime,
  fetchHistory?: HistoryFetcher,
): ToolDefinition {
  return {
    ...buildDecompressToolMetadata(contextConfig),
    async execute(args, call: ToolCallContext): Promise<ToolResult> {
      const sessionID = call.sessionID;
      const permit = call.permit;
      if (permit === undefined || !permit.isActive()) {
        throw new Error(
          "本次解压未生效：本次调用没有有效的会话工作凭证，会话可能已停止或已取消，会话状态未改动。",
        );
      }
      const input = validateDecompressArgs(args);

      const decompressCfg = contextConfig.decompress;
      if (!decompressCfg || decompressCfg.maxFillPercent === undefined) {
        throw new Error(
          "[runtime.context.decompress] 段缺失或非法：请在 config.toml 配置 " +
            "max_fill_percent（1-100 的整数），并重新安装生效。" +
            "配置错误不会因重试本工具而消失：请停止重试并告知用户修正配置。",
        );
      }

      const recall = runtime.read(permit, (state) => {
        const target = resolveTarget(state, input.blockId);
        return target.kind === "recall"
          ? {
              text: recallOutput(target.block, target.blockId),
              blockId: target.blockId,
              status: target.block.status,
            }
          : null;
      });
      if (recall === undefined) {
        throw new Error(
          "本次解压未生效：会话已停止或本次调用已取消，会话状态未改动。",
        );
      }
      if (recall !== null) {
        log.info({
          hook: "decompress-tool",
          event: "decompress_recalled",
          sessionId: sessionID,
          blockId: recall.blockId,
          kind: "recall",
          status: recall.status,
        });
        return { text: recall.text };
      }

      const outcome = await runtime.commit(permit, async (state) => {
        const target = resolveTarget(state, input.blockId);
        if (target.kind !== "restore") {
          throw new Error(
            "本次解压未生效：块状态在本次调用中已改变，会话状态未改动。",
          );
        }
        const cached = runtime.roundView(sessionID);
        const history =
          cached !== undefined
            ? cached.projection
            : await fetchHistory?.(sessionID);
        if (history === undefined) {
          throw new Error(
            "无法解压：尚未取得当轮上下文视图（上下文变换本轮还未运行），" +
              "且当前宿主不提供同源的历史回退，无法评估恢复后的上下文水位。" +
              "本轮内重试结果相同，请等下一轮上下文变换运行后再恢复；" +
              "若每轮都如此，属于宿主配置问题，请告知用户处理。",
          );
        }
        const view = history.messages;
        const currentPromptTokens = measureMessages(view).total;
        const contextLimit = runtime.modelLimit(sessionID)?.context;

        const gate = evaluateGate(
          currentPromptTokens,
          target.block,
          target.blockId,
          contextLimit,
          decompressCfg.maxFillPercent,
        );
        if (!gate.allowed) {
          throw new Error(gate.reason);
        }

        const restored = applyDecompress(state, target.blockId, view);
        state.pendingViewChange = true;
        return { restored, delta: restored.restoredTokens };
      });
      if (outcome === undefined) {
        throw new Error(
          "本次解压未生效：会话已停止或本次调用已取消，会话状态未改动。",
        );
      }

      log.info({
        hook: "decompress-tool",
        event: "decompress_restored",
        sessionId: sessionID,
        blockId: outcome.restored.blockId,
        kind: "restore",
        messageCount: outcome.restored.messageCount,
        deltaTokens: outcome.delta,
      });

      const notifyMsg = `上下文解压：已恢复压缩块 b${outcome.restored.blockId} 的 ${outcome.restored.messageCount} 条原始消息，约回胀 ${formatTokens(outcome.delta)} tokens，下一轮上下文生效——本轮请勿引用其原文。`;
      try {
        await host.notify(sessionID, notifyMsg);
      } catch (err) {
        log.warn({
          hook: "decompress-tool",
          event: "notify_failed",
          sessionId: sessionID,
          error: String(err),
        });
      }

      return { text: notifyMsg };
    },
  };
}

/** Registry unit of the decompress tool; it needs the same host ports. */
export const unit = defineTool({
  name: "decompress",
  needs: ["toolHost", "contextConfig", "contextRuntime"],
  wants: ["fetchHistory"],
  create(caps) {
    return createDecompressTool(
      caps.toolHost,
      caps.contextConfig,
      caps.contextRuntime,
      caps.fetchHistory,
    );
  },
});
