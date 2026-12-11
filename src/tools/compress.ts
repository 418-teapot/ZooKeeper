import type { ContextPruningConfig } from "../core/config-types.js";
import {
  type CompressOptions,
  type CompressRangeInput,
  compressRanges,
} from "../core/context/compress.js";
import { formatTokens } from "../core/context/context-report.js";
import { fold } from "../core/context/fold.js";
import type { Projection } from "../core/context/lens.js";
import { creditReclaim } from "../core/context/nudge.js";
import {
  buildProtectionMap,
  type ProtectionMap,
} from "../core/context/protection-map.js";
import type { ContextRuntime } from "../core/context/runtime.js";
import type { Block, SessionState } from "../core/context/state.js";
import { type NumberedItem, numberView } from "../core/context/view-refs.js";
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

type CompressToolInput = {
  ranges: CompressRangeInput[];
};

type CompressToolMetadata = Pick<
  ToolContribution,
  "description" | "args" | "required"
>;

function requireRangeFields(
  item: Record<string, unknown>,
  position: number,
): CompressRangeInput {
  const fields = ["fromRef", "toRef", "title", "summary"] as const;
  const values: Partial<Record<(typeof fields)[number], string>> = {};
  const bad: string[] = [];
  for (const field of fields) {
    const value = item[field];
    if (typeof value === "string") {
      values[field] = value;
    } else {
      bad.push(field);
    }
  }
  if (bad.length > 0) {
    throw new Error(
      `第 ${position} 个范围：${bad.join("、")} 参数必须是字符串` +
        (bad.length === fields.length
          ? "（四个字段全部缺失或类型错误）"
          : "（其余字段已提供）") +
        `。ranges 的每一项都必须同时包含 fromRef、toRef、title、summary 四个字符串，` +
        `请补齐该范围后重新提交整批范围。`,
    );
  }
  return values as CompressRangeInput;
}

/** Parses the ranges argument; malformed input throws a usage error. */
export function validateCompressArgs(args: unknown): CompressToolInput {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(
      "压缩工具参数格式错误：请提供包含 ranges 数组的对象（ranges 的每一项为 {fromRef, toRef, title, summary} 四个必填字符串）后重试。",
    );
  }
  const input = args as Record<string, unknown>;
  if (!Array.isArray(input.ranges)) {
    throw new Error(
      "压缩工具参数格式错误：ranges 必须是数组，其每一项为 {fromRef, toRef, title, summary} 四个必填字符串。请将想要压缩的每一段作为一个范围提交。",
    );
  }
  if (input.ranges.length === 0) {
    throw new Error(
      "压缩工具参数格式错误：ranges 不能为空。请至少提供一个范围（{fromRef, toRef, title, summary}），或分批提交。",
    );
  }
  const ranges: CompressRangeInput[] = [];
  for (let i = 0; i < input.ranges.length; i++) {
    const item = input.ranges[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(
        `第 ${i + 1} 个范围格式错误：ranges 的每一项必须是包含 fromRef、toRef、title、summary 四个必填字符串的对象。`,
      );
    }
    ranges.push(requireRangeFields(item as Record<string, unknown>, i + 1));
  }
  return { ranges };
}

function createdBlockIds(state: SessionState, created: Block[]): number[] {
  const idByBlock = new Map<Block, number>();
  for (const [id, block] of state.blocks) {
    idByBlock.set(block, id);
  }
  const ids: number[] = [];
  for (const block of created) {
    const id = idByBlock.get(block);
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

function buildCompressToolMetadata(
  _contextConfig: ContextPruningConfig,
): CompressToolMetadata {
  return {
    description:
      "将一段或多段连续的、不再需要逐字保留的历史消息压缩为摘要。每一段的压缩范围不能有重叠，且都应是独立的主题。" +
      "端点使用当轮视图的行号（如 m12）且两端都包含；行号仅对当轮有效，失效时重新读取视图。引用压缩块摘要行会把整个块纳入范围。",
    args: {
      ranges: {
        type: "array",
        description:
          "要压缩的范围数组，每项 {fromRef, toRef, title, summary}。任一范围校验失败时整批不生效，错误会列出全部失败范围。",
        items: {
          type: "object",
          description: "压缩范围（一段连续的历史消息）。",
          properties: {
            fromRef: {
              type: "string",
              description: "起点行号，该消息及其之后的内容会被压缩。",
            },
            toRef: {
              type: "string",
              description: "终点行号，该消息及其之前的内容会被压缩。",
            },
            title: {
              type: "string",
              description: "标题，不超过 80 字符的单行。",
            },
            summary: {
              type: "string",
              description: "摘要，用于替换压缩范围内的原文。",
            },
          },
          required: ["fromRef", "toRef", "title", "summary"],
        },
      },
    },
    required: ["ranges"],
  };
}

/** Builds the compress tool; each call needs an active context permit. */
export function createCompressTool(
  host: ToolHost,
  contextConfig: ContextPruningConfig,
  runtime: ContextRuntime,
  fetchHistory?: HistoryFetcher,
): ToolDefinition {
  return {
    ...buildCompressToolMetadata(contextConfig),
    async execute(args, call: ToolCallContext): Promise<ToolResult> {
      const sessionID = call.sessionID;
      const permit = call.permit;
      if (permit === undefined || !permit.isActive()) {
        throw new Error(
          "本次压缩未生效：本次调用没有有效的会话工作凭证，会话可能已停止或已取消，会话状态未改动。",
        );
      }
      const { ranges } = validateCompressArgs(args);

      const compressCfg = contextConfig.compress;
      if (
        !compressCfg ||
        compressCfg.thresholdTokens === undefined ||
        compressCfg.maxRanges === undefined
      ) {
        throw new Error(
          "[runtime.context.compress] 段缺失或非法：请在 config.toml 配置 " +
            "threshold_tokens（非负整数）与 max_ranges（正整数），" +
            "并重新安装生效。配置错误不会因重试本工具而消失：请停止重试并告知用户修正配置。",
        );
      }

      const { activeMessages, activeTokens } = contextConfig;
      if (activeMessages === undefined || activeTokens === undefined) {
        throw new Error(
          "[runtime.context] 段缺失或非法：请在 config.toml 的 [runtime.context] 段配置 " +
            "active_messages 与 active_tokens（非负整数），并重新安装生效。" +
            "配置错误不会因重试本工具而消失：请停止重试并告知用户修正配置。",
        );
      }

      const options: CompressOptions = {
        thresholdTokens: compressCfg.thresholdTokens,
        maxRanges: compressCfg.maxRanges,
      };

      const outcome = await runtime.commit(permit, async (state) => {
        const cached = runtime.roundView(sessionID);
        let snapshot: Projection;
        let numbered: NumberedItem[];
        let protection: ProtectionMap;
        if (cached !== undefined) {
          if (cached.protection === undefined) {
            throw new Error(
              "无法压缩：当轮上下文视图没有保护范围（active_messages 或 " +
                "active_tokens 未配置）。请修正 config.toml 后重新安装生效；" +
                "配置错误不会因重试本工具而消失。",
            );
          }
          snapshot = cached.projection;
          numbered = cached.numbered;
          protection = cached.protection;
        } else if (fetchHistory !== undefined) {
          snapshot = await fetchHistory(sessionID);
          const { items } = fold(snapshot, state);
          numbered = numberView(
            items,
            (ordinal) => snapshot.messages[ordinal].hidden,
          );
          protection = buildProtectionMap(
            snapshot.messages,
            activeMessages,
            activeTokens,
          );
        } else {
          log.warn({
            hook: "compress-tool",
            event: "no_round_view",
            sessionId: sessionID,
            reason: "no published round view and no host history fallback",
          });
          throw new Error(
            "无法压缩：尚未取得当轮上下文视图（上下文变换本轮还未运行），" +
              "当前宿主也不提供同源的历史回退——行号无法定位到模型看到的视图。" +
              "本轮内重试结果相同，请等下一轮上下文变换运行后再压缩；" +
              "若每轮都如此，属于宿主配置问题，请告知用户处理。",
          );
        }

        const result = compressRanges(
          snapshot,
          numbered,
          state,
          protection,
          options,
          ranges,
        );

        if (result.error !== undefined) {
          throw new Error(`本次压缩未生效（会话状态未改动）：${result.error}`);
        }
        if (result.failed.length > 0) {
          const detail = result.failed
            .map(
              (failure) =>
                `- 第 ${failure.index} 个范围（${failure.range.fromRef} → ${failure.range.toRef}）：${failure.error}`,
            )
            .join("\n");
          throw new Error(
            `本次压缩未生效：${result.failed.length}/${ranges.length} 个范围校验失败，` +
              `会话状态未改动。请按下列提示修正后重新提交：\n${detail}`,
          );
        }

        const blockIds = createdBlockIds(state, result.created)
          .map((id) => `b${id}`)
          .join("、");
        const msgCount = result.created.reduce(
          (sum, block) => sum + (block.end - block.start),
          0,
        );
        const reclaimed = result.created.reduce(
          (sum, block) => sum + (block.compressedTokens - block.summaryTokens),
          0,
        );

        creditReclaim(state, reclaimed);

        // Forces released-region rewrites; the pipeline consumes and clears it.
        state.pendingViewChange = true;

        return {
          ids: createdBlockIds(state, result.created),
          blockIds,
          msgCount,
          reclaimed,
          created: result.created,
        };
      });

      if (outcome === undefined) {
        throw new Error(
          "本次压缩未生效：会话已停止或本次调用已取消，会话状态未改动。",
        );
      }

      log.info({
        hook: "compress-tool",
        event: "compress_created",
        sessionId: sessionID,
        blockIds: outcome.ids,
        rangeCount: outcome.created.length,
        messageCount: outcome.msgCount,
        reclaimedTokens: outcome.reclaimed,
        titles: outcome.created.map((b) => b.title),
      });

      const notifyMsg =
        outcome.created.length === 1
          ? `上下文压缩：已压缩 ${outcome.msgCount} 条消息为压缩块 ${outcome.blockIds}：${outcome.created[0].title}，约回收 ${formatTokens(outcome.reclaimed)} tokens`
          : `上下文压缩：已压缩 ${outcome.created.length} 个范围，共 ${outcome.msgCount} 条消息（${outcome.blockIds}），约回收 ${formatTokens(outcome.reclaimed)} tokens`;
      try {
        await host.notify(sessionID, notifyMsg);
      } catch (err) {
        log.warn({
          hook: "compress-tool",
          event: "notify_failed",
          sessionId: sessionID,
          error: String(err),
        });
      }

      return { text: notifyMsg };
    },
  };
}

/** Registry unit of the compress tool; host, context config, and runtime. */
export const unit = defineTool({
  name: "compress",
  needs: ["toolHost", "contextConfig", "contextRuntime"],
  wants: ["fetchHistory"],
  create(caps) {
    return createCompressTool(
      caps.toolHost,
      caps.contextConfig,
      caps.contextRuntime,
      caps.fetchHistory,
    );
  },
});
