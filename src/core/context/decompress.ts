import type { HostMessage } from "./lens.js";
import { type Block, RECALL_MAX_CHARS, type SessionState } from "./state.js";

/** Target block with the action its status allows. */
export type ResolveTargetResult =
  | { kind: "restore"; blockId: number; block: Block }
  | { kind: "recall"; blockId: number; block: Block };

/** Fill-gate verdict; a denial carries a user-facing reason. */
export type GateResult = { allowed: true } | { allowed: false; reason: string };

/** Restored span and token accounting; the block turns consumed. */
export interface DecompressRestoreResult {
  blockId: number;
  summary: string;
  start: number;
  end: number;
  messageCount: number;
  restoredTokens: number;
  compressedTokens: number;
  summaryTokens: number;
}

function notFoundError(state: SessionState, blockId: number): string {
  const ids = [...state.blocks.keys()].sort((a, b) => a - b);
  if (ids.length === 0) {
    return `压缩块 b${blockId} 不存在。当前会话没有已创建的压缩块。`;
  }
  return (
    `压缩块 b${blockId} 不存在。当前会话共有 ${ids.length} 个压缩块：` +
    `${ids.map((id) => `b${id}`).join("、")}。` +
    `压缩块头形如 "[Block bN · K 条]"，请勿凭记忆编造编号。`
  );
}

/**
 * Parses a `b<N>` reference and classifies the block by its status.
 *
 * Throws when the reference is malformed or the block is unknown.
 */
export function resolveTarget(
  state: SessionState,
  ref: string,
): ResolveTargetResult {
  const match = /^b([1-9]\d*)$/.exec(ref);
  if (match === null) {
    throw new Error(
      `decompress 目标 "${ref}" 格式非法：只接受 "b<N>" 形式（N 为正整数，如 "b3"）。` +
        `有效编号可从当前会话可见内容中获取——压缩块头形如 "[Block bN · K 条]"，` +
        `索引行形如 "--- bN: <title> ---"，请勿凭记忆编造编号。`,
    );
  }
  const blockId = Number(match[1]);
  const block = state.blocks.get(blockId);
  if (block === undefined) {
    throw new Error(notFoundError(state, blockId));
  }
  return block.status === "active"
    ? { kind: "restore", blockId, block }
    : { kind: "recall", blockId, block };
}

/**
 * Rejects a restore that would push context past the fill limit.
 *
 * An unset context limit or fill percentage allows every restore.
 */
export function evaluateGate(
  currentPromptTokens: number,
  block: Block,
  blockId: number,
  contextLimit: number | undefined,
  maxFillPercent: number | undefined,
): GateResult {
  if (contextLimit === undefined) return { allowed: true };
  if (maxFillPercent === undefined || maxFillPercent === 0) {
    return { allowed: true };
  }
  const delta = block.compressedTokens - block.summaryTokens;
  const after = currentPromptTokens + delta;
  const threshold = (contextLimit * maxFillPercent) / 100;
  if (after > threshold) {
    const currentPct = Math.round((currentPromptTokens / contextLimit) * 100);
    const afterPct = Math.round((after / contextLimit) * 100);
    return {
      allowed: false,
      reason:
        `恢复压缩块 b${blockId} 后，预计上下文约 ${after} tokens` +
        `（当前约 ${currentPromptTokens} tokens，填充率将由约 ${currentPct}%` +
        ` 升至约 ${afterPct}%），超过解压阈值 ${threshold} tokens` +
        `（${maxFillPercent}% × ${contextLimit}）。` +
        `本次解压将回胀约 ${delta} tokens（原内容 ${block.compressedTokens}` +
        ` - 摘要 ${block.summaryTokens}）。请先压缩其他片段腾出空间后，再恢复该压缩块。`,
    };
  }
  return { allowed: true };
}

/** Marks the block consumed for good; run the fill gate before calling. */
export function applyDecompress(
  state: SessionState,
  blockId: number,
  history: HostMessage[],
): DecompressRestoreResult {
  const block = state.blocks.get(blockId);
  if (block === undefined) {
    throw new Error(notFoundError(state, blockId));
  }
  if (block.status !== "active") {
    throw new Error(
      block.status === "stale"
        ? `压缩块 b${blockId} 已失效，无法恢复：其中的原始消息已发生变化，` +
            `原文无法取回。再次调用 decompress 只能读取仍保存的摘要。`
        : `压缩块 b${blockId} 已不能恢复原文（它已经恢复过，或已被更大的压缩块覆盖）。` +
            `如需回顾结论，请再次调用 decompress 读取保存的摘要；本次不会恢复原文。`,
    );
  }
  block.status = "consumed";
  const messageCount = Math.max(
    0,
    Math.min(block.end, history.length) - block.start,
  );
  return {
    blockId,
    summary: block.summary,
    start: block.start,
    end: block.end,
    messageCount,
    restoredTokens: block.compressedTokens - block.summaryTokens,
    compressedTokens: block.compressedTokens,
    summaryTokens: block.summaryTokens,
  };
}

/** Caps a stored summary and appends the omitted character count. */
export function truncateRecallSummary(summary: string): string {
  if (summary.length <= RECALL_MAX_CHARS) return summary;
  const omitted = summary.length - RECALL_MAX_CHARS;
  return (
    summary.slice(0, RECALL_MAX_CHARS) +
    `\n[摘要过长已截断：省略 ${omitted} 字符，省略部分无法取回]`
  );
}

/**
 * Renders the stored summary with a note that no original returned.
 *
 * The note follows the block status: stale blocks state that the original
 * is unrecoverable.
 */
export function recallOutput(block: Block, blockId: number): string {
  const body = truncateRecallSummary(block.summary);
  const note =
    block.status === "stale"
      ? `【只读召回 · 未恢复原文】压缩块 b${blockId} 已失效：其原文区间已无法核对，原文不可能再被恢复，` +
        `以下是仅存的持久化摘要（视图未变动）：`
      : `【仅返回摘要，未恢复原文】压缩块 b${blockId} 已经恢复过，或已被更大的压缩块覆盖。` +
        `本次调用不改变状态，以下是保存的摘要：`;
  return `${note}\n${body}`;
}
