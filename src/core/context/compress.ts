import type { HostMessage, Projection } from "./lens.js";
import { estimateMessageHeuristic, estimateTokenCount } from "./measure.js";
import type { ProtectionMap } from "./protection-map.js";
import { computeSpanHash } from "./spanhash.js";
import type { Block, SessionState } from "./state.js";
import { allocateBlockId, clearConsumedBlockRange } from "./state.js";
import type { NumberedItem } from "./view-refs.js";
import {
  itemAtOrdinal,
  itemInterval,
  refAtOrdinal,
  resolveRange,
} from "./view-refs.js";

/** Headline that separates a summary from its consumed-block index. */
export const SUPERSEDED_BLOCKS_LEAD_IN = "=== Superseded Blocks ===";

/** One requested compression: ref span, one-line title, and summary. */
export interface CompressRangeInput {
  fromRef: string;
  toRef: string;
  title: string;
  summary: string;
}

/** Limits checked against every range of one call. */
export interface CompressOptions {
  /** Minimum estimated tokens a range must span to pay off. */
  thresholdTokens: number;
  /** Maximum ranges per call; unset means no limit. */
  maxRanges?: number;
}

/** Inclusive span, or a user-facing reason why the refs failed. */
export type SpanResolution = { start: number; end: number } | { error: string };

/** Active block and its id, reported before a range is committed. */
export interface ConsumedBlockRef {
  id: number;
  block: Block;
}

/** Gate outcome for one range; a null error means the range may proceed. */
export interface RangeValidation {
  error: string | null;
  swallowed: ConsumedBlockRef[];
  coveredInactive: ConsumedBlockRef[];
}

/** Rejected range with its one-based call index and reason. */
export interface RangeFailure {
  index: number;
  range: CompressRangeInput;
  error: string;
}

/** Created blocks and swallowed mark count; a call error empties both. */
export interface CompressResult {
  created: Block[];
  failed: RangeFailure[];
  swallowedMarks: number;
  error?: string;
}

function spanLabel(items: NumberedItem[], start: number, end: number): string {
  const from = refAtOrdinal(items, start);
  const to = end > start ? refAtOrdinal(items, end - 1) : from;
  if (from !== undefined && to !== undefined) return `范围 ${from} 至 ${to}`;
  return "当前范围无法用本轮可见行号完整定位，请重新读取当前视图后选择范围";
}

function blockViewRef(items: NumberedItem[], block: Block): string | undefined {
  const entry = itemAtOrdinal(items, block.start);
  if (entry === undefined || entry.item.type !== "summary") return undefined;
  const { start, end } = itemInterval(entry.item);
  return start === block.start && end === block.end ? `m${entry.n}` : undefined;
}

function lastFreeRef(
  items: NumberedItem[],
  boundary: number,
): string | undefined {
  let last: string | undefined;
  for (const entry of items) {
    if (itemInterval(entry.item).end <= boundary) last = `m${entry.n}`;
  }
  return last;
}

function enrichCoveredOrdinalHint(error: string, state: SessionState): string {
  if (!error.includes("不存在")) return error;
  const activeIds: number[] = [];
  for (const [id, block] of state.blocks) {
    if (block.status === "active") activeIds.push(id);
  }
  if (activeIds.length === 0) return error;
  const blockList = activeIds.map((id) => `b${id}`).join("、");
  return (
    `${error} 若目标内容已被压缩块（${blockList}）覆盖而不再占行号，` +
    `可先用 decompress 恢复该块后再压缩。`
  );
}

/** Resolves refs to an inclusive span and adds covered-ordinal hints. */
export function resolveSpan(
  items: NumberedItem[],
  state: SessionState,
  fromRef: string,
  toRef: string,
): SpanResolution {
  const resolved = resolveRange(fromRef, toRef, items);
  if ("error" in resolved) {
    return { error: enrichCoveredOrdinalHint(resolved.error, state) };
  }
  return { start: resolved.start, end: resolved.end };
}

function estimateIntervalTokens(
  history: HostMessage[],
  start: number,
  end: number,
): number {
  let total = 0;
  for (let i = start; i < end; i++) {
    total += estimateMessageHeuristic(history[i]);
  }
  return total;
}

/**
 * Applies the protection, overlap, and size gates to one span.
 *
 * Returns the active blocks the span would consume and inactive blocks it
 * would cover, so the caller can price the summary against them.
 */
export function validateRange(
  snapshot: Projection,
  items: NumberedItem[],
  state: SessionState,
  protection: ProtectionMap,
  options: CompressOptions,
  start: number,
  end: number,
): RangeValidation {
  const history = snapshot.messages;
  const failed = (error: string): RangeValidation => ({
    error,
    swallowed: [],
    coveredInactive: [],
  });
  const span = spanLabel(items, start, end);

  if (end > protection.activeStart) {
    const lastFree = lastFreeRef(items, protection.activeStart);
    if (lastFree === undefined) {
      return failed(
        `${span} 无法压缩：本轮可见的最近对话内容都在活跃保护区内。` +
          `请等对话继续产生更多历史后再选择范围；本轮内重复提交不会成功。`,
      );
    }
    const firstProtected = refAtOrdinal(items, protection.activeStart);
    return failed(
      `${span} 包含受保护的最近活跃对话内容` +
        `${firstProtected === undefined ? "" : `（从 ${firstProtected} 开始）`}，不能压缩。` +
        `请将终点改为 ${lastFree} 或更早。`,
    );
  }

  const instructions = protection.instructions.filter(
    (ordinal) => start <= ordinal && ordinal < end,
  );
  if (instructions.length > 0) {
    const refs = instructions
      .map((ordinal) => refAtOrdinal(items, ordinal))
      .filter((ref): ref is string => ref !== undefined);
    const missing = refs.length < instructions.length;
    const named = refs.length > 0 ? `（${refs.join("、")}）` : "";
    return failed(
      `${span} 包含用户指令${named}` +
        (missing
          ? "（部分指令不占当前视图行号，无法按行号完整定位）。"
          : "。") +
        `所有非隐藏用户指令都受保护、不可压缩。` +
        `请把范围调整为不含用户指令的连续工作内容：从该指令之后开始，或到该指令之前结束。`,
    );
  }

  const swallowed: ConsumedBlockRef[] = [];
  const coveredInactive: ConsumedBlockRef[] = [];
  for (const [id, block] of state.blocks) {
    const intersects = Math.max(block.start, start) < Math.min(block.end, end);
    if (!intersects) continue;
    const fullyCovered = start <= block.start && block.end <= end;
    if (block.status === "active") {
      if (!fullyCovered) {
        const blockRef = blockViewRef(items, block);
        return failed(
          `${span} 与活跃压缩块 b${id}` +
            (blockRef === undefined
              ? "（本轮视图中不占摘要行）"
              : `（摘要行 ${blockRef}）`) +
            ` 部分重叠：压缩块只能整块消费。` +
            (blockRef === undefined
              ? "请扩大范围以完整覆盖该块，或收窄范围到完全不触碰它。"
              : `请将范围扩展到完整覆盖 ${blockRef}，或收窄范围到完全不触碰 ${blockRef}。`),
        );
      }
      swallowed.push({ id, block });
    } else if (fullyCovered) {
      coveredInactive.push({ id, block });
    }
  }

  const segTokens = estimateIntervalTokens(history, start, end);
  if (segTokens < options.thresholdTokens) {
    return failed(
      `${span} 预计只有约 ${segTokens} tokens，低于最小压缩规模` +
        ` ${options.thresholdTokens}，无法带来足够收益。请扩大到更多同一主题的历史；` +
        `如果没有适合合并的内容，请不要压缩这段。`,
    );
  }

  return { error: null, swallowed, coveredInactive };
}

interface PreparedRange {
  summary: string;
  summaryTokens: number;
  compressedTokens: number;
  markCount: number;
}

function pendingMarkStats(
  state: SessionState,
  start: number,
  end: number,
): { tokens: number; count: number } {
  let tokens = 0;
  let count = 0;
  for (const mark of state.marks.values()) {
    if (mark.effective) continue;
    if (mark.anchorOrdinal >= start && mark.anchorOrdinal < end) {
      tokens += mark.contentTokens ?? 0;
      count += 1;
    }
  }
  return { tokens, count };
}

function mergeSummary(
  modelSummary: string,
  validation: RangeValidation,
): string {
  const indexBlocks = [
    ...validation.swallowed,
    ...validation.coveredInactive,
  ].sort((a, b) => a.id - b.id);
  if (indexBlocks.length === 0) {
    return modelSummary.trim().length > 0 ? modelSummary : "";
  }
  const lines: string[] = [];
  if (modelSummary.trim().length > 0) lines.push(modelSummary);
  lines.push(SUPERSEDED_BLOCKS_LEAD_IN);
  for (const { id, block } of indexBlocks) {
    lines.push(`--- b${id}: ${block.title ?? "（无标题）"} ---`);
  }
  return lines.join("\n");
}

function nettedCoveredInactiveTokens(validation: RangeValidation): number {
  return validation.coveredInactive.reduce((sum, ref) => {
    const nested = validation.swallowed.some(
      (parent) =>
        parent.block.start <= ref.block.start &&
        ref.block.end <= parent.block.end &&
        (parent.block.start < ref.block.start ||
          ref.block.end < parent.block.end),
    );
    return nested ? sum + ref.block.compressedTokens : sum;
  }, 0);
}

function prepareRange(
  history: HostMessage[],
  state: SessionState,
  range: { start: number; end: number; title: string; summary: string },
  validation: RangeValidation,
): { prepared: PreparedRange; error: string | null } {
  const intervalTokens = estimateIntervalTokens(
    history,
    range.start,
    range.end,
  );
  const markStats = pendingMarkStats(state, range.start, range.end);
  const consumedTokens = validation.swallowed.reduce(
    (sum, ref) => sum + ref.block.compressedTokens,
    0,
  );
  const coveredInactiveTokens = nettedCoveredInactiveTokens(validation);
  const compressedTokens =
    intervalTokens + markStats.tokens - consumedTokens - coveredInactiveTokens;

  if (compressedTokens <= 0) {
    return {
      prepared: {
        summary: "",
        summaryTokens: 0,
        compressedTokens: 0,
        markCount: 0,
      },
      error:
        "范围内没有带来新的可压缩内容（所涉及的消息均已被现有压缩块覆盖），" +
        "请扩大范围以包含尚未压缩的新消息。",
    };
  }

  const summary = mergeSummary(range.summary, validation);
  const summaryTokens = estimateTokenCount(summary);

  if (summaryTokens >= compressedTokens) {
    return {
      prepared: {
        summary: "",
        summaryTokens: 0,
        compressedTokens: 0,
        markCount: 0,
      },
      error:
        `压缩收益为负：合并后的摘要约 ${summaryTokens} tokens，不低于待压缩内容` +
        `约 ${compressedTokens} tokens。请提供更精简的摘要或扩大压缩范围。`,
    };
  }

  return {
    prepared: {
      summary,
      summaryTokens,
      compressedTokens,
      markCount: markStats.count,
    },
    error: null,
  };
}

function commitPreparedRange(
  snapshot: Projection,
  state: SessionState,
  range: { start: number; end: number; title: string },
  validation: RangeValidation,
  prepared: PreparedRange,
): Block {
  for (const { block } of validation.swallowed) {
    block.status = "consumed";
  }
  clearConsumedBlockRange(state, range.start, range.end);

  const id = allocateBlockId(state);
  const block: Block = {
    start: range.start,
    end: range.end,
    title: range.title,
    summary: prepared.summary,
    spanHash: computeSpanHash(snapshot, range.start, range.end),
    status: "active",
    compressedTokens: prepared.compressedTokens,
    summaryTokens: prepared.summaryTokens,
    createdAt: Date.now(),
  };
  state.blocks.set(id, block);
  return block;
}

function validateRangeTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `title 不能为空：请用一行不超过 80 字符的主题说明` +
        `概括这段压缩内容（将来此块被更大范围压缩时，该主题会作为索引行展示）。`,
    );
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      throw new Error(`title 必须用单行纯文本概括主题，不含换行或控制字符。`);
    }
  }
  if (/-{3,}/.test(trimmed)) {
    throw new Error(
      `title 不能包含三个及以上连续连字符（---），` +
        `否则会破坏压缩块索引行的分隔格式。请改用其他标点（如破折号 ——）或文字分隔。`,
    );
  }
  if (trimmed.length > 80) {
    throw new Error(
      `title 过长（${trimmed.length} 字符，超过 80 字符上限）：` +
        `请压缩到 80 字符以内后重试。一行主题足够，详细内容请放进 summary。`,
    );
  }
  return trimmed;
}

interface ValidatedRange {
  index: number;
  range: CompressRangeInput;
  title: string;
  start: number;
  end: number;
}

/** All-or-nothing: one failed range creates no blocks and changes nothing. */
export function compressRanges(
  snapshot: Projection,
  items: NumberedItem[],
  state: SessionState,
  protection: ProtectionMap,
  options: CompressOptions,
  ranges: CompressRangeInput[],
): CompressResult {
  const history = snapshot.messages;
  if (options.maxRanges !== undefined && ranges.length > options.maxRanges) {
    return {
      created: [],
      failed: [],
      swallowedMarks: 0,
      error:
        `一次调用最多提交 ${options.maxRanges} 个压缩范围，本次提交了 ` +
        `${ranges.length} 个。请分批提交：每批不超过 ${options.maxRanges} ` +
        `个范围，分多次调用完成。`,
    };
  }

  const failures: RangeFailure[] = [];
  const validated: ValidatedRange[] = [];
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    let title: string;
    try {
      title = validateRangeTitle(range.title);
    } catch (err) {
      failures.push({
        index: i + 1,
        range,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const span = resolveSpan(items, state, range.fromRef, range.toRef);
    if ("error" in span) {
      failures.push({ index: i + 1, range, error: span.error });
      continue;
    }
    validated.push({
      index: i + 1,
      range,
      title,
      start: span.start,
      end: span.end,
    });
  }
  if (failures.length > 0)
    return { created: [], failed: failures, swallowedMarks: 0 };

  const gateResults: RangeValidation[] = [];
  for (const entry of validated) {
    const result = validateRange(
      snapshot,
      items,
      state,
      protection,
      options,
      entry.start,
      entry.end,
    );
    if (result.error !== null) {
      failures.push({
        index: entry.index,
        range: entry.range,
        error: result.error,
      });
    }
    gateResults.push(result);
  }
  if (failures.length > 0)
    return { created: [], failed: failures, swallowedMarks: 0 };

  for (let i = 1; i < validated.length; i++) {
    const seg = validated[i];
    for (let j = 0; j < i; j++) {
      const prev = validated[j];
      if (prev.start >= seg.start && prev.end <= seg.end) {
        failures.push({
          index: seg.index,
          range: seg.range,
          error:
            `第 ${seg.index} 个范围（${spanLabel(items, seg.start, seg.end)}）会消费第 ${prev.index} 个范围` +
            `（${spanLabel(items, prev.start, prev.end)}）产生的压缩块：` +
            `同一调用内不允许消费本调用创建的块。请将这两个范围合并为一个更大的范围，` +
            `或调整边界避免覆盖其他范围的消息。`,
        });
      }
    }
  }
  if (failures.length > 0)
    return { created: [], failed: failures, swallowedMarks: 0 };

  for (let i = 1; i < validated.length; i++) {
    const seg = validated[i];
    for (let j = 0; j < i; j++) {
      const prev = validated[j];
      if (seg.start < prev.end && seg.end > prev.start) {
        failures.push({
          index: seg.index,
          range: seg.range,
          error:
            `第 ${seg.index} 个范围（${spanLabel(items, seg.start, seg.end)}）与第 ${prev.index} 个范围` +
            `（${spanLabel(items, prev.start, prev.end)}）重叠。` +
            `ranges 必须互不重叠，请调整边界后重试。`,
        });
      }
    }
  }
  if (failures.length > 0)
    return { created: [], failed: failures, swallowedMarks: 0 };

  const preparedList: Array<{
    entry: ValidatedRange;
    result: RangeValidation;
    prepared: PreparedRange;
  }> = [];
  for (let i = 0; i < validated.length; i++) {
    const entry = validated[i];
    const result = gateResults[i];
    const outcome = prepareRange(
      history,
      state,
      {
        start: entry.start,
        end: entry.end,
        title: entry.title,
        summary: entry.range.summary,
      },
      result,
    );
    if (outcome.error !== null) {
      failures.push({
        index: entry.index,
        range: entry.range,
        error: outcome.error,
      });
      continue;
    }
    preparedList.push({ entry, result, prepared: outcome.prepared });
  }
  if (failures.length > 0)
    return { created: [], failed: failures, swallowedMarks: 0 };

  const created: Block[] = [];
  let swallowedMarks = 0;
  for (const { entry, result, prepared } of preparedList) {
    created.push(
      commitPreparedRange(
        snapshot,
        state,
        { start: entry.start, end: entry.end, title: entry.title },
        result,
        prepared,
      ),
    );
    swallowedMarks += prepared.markCount;
  }
  return { created, failed: [], swallowedMarks };
}
