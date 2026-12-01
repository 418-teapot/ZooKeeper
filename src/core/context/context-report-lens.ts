import type { ContextReport } from "./context-report.js";
import type { HostMessage, ViewItem } from "./lens.js";
import {
  estimateMessageHeuristic,
  estimateTokenCount,
  findLastCompletedAssistant,
} from "./measure.js";
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "./message-parts.js";
import { blockIdOf, type SessionState } from "./state.js";
import { formatSummaryText } from "./view-refs.js";

function categoryStartIndex(messages: HostMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.compaction === true) return i;
  }
  return 0;
}

/**
 * Builds the context report from the last exact usage plus later heuristics.
 *
 * Indexes from zero when the transcript has no completed assistant message;
 * a null transcript is reported as empty.
 */
export function computeContextReportLens(
  messages: HostMessage[] | undefined | null,
): ContextReport {
  const transcript = messages ?? [];
  const catStartIdx = categoryStartIndex(transcript);
  const { index: lastAssistantIdx, exactTokens } =
    findLastCompletedAssistant(transcript);
  const exact = lastAssistantIdx >= 0 ? exactTokens : 0;

  let cacheHitRate: number | null = null;
  if (lastAssistantIdx >= 0) {
    const usage = transcript[lastAssistantIdx]?.usage;
    if (usage) {
      const cacheRead = usage.cacheRead ?? 0;
      const cacheWrite = usage.cacheWrite ?? 0;
      const inputTokens = usage.input ?? 0;
      const denominator = inputTokens + cacheRead + cacheWrite;
      if (denominator > 0) {
        cacheHitRate = cacheRead / denominator;
      }
    }
  }

  let heuristic = 0;
  const startIdx = lastAssistantIdx >= 0 ? lastAssistantIdx + 1 : 0;
  for (let i = startIdx; i < transcript.length; i++) {
    heuristic += estimateMessageHeuristic(transcript[i]);
  }

  const total = exact + heuristic;

  let userTokens = 0;
  let toolTokens = 0;
  let assistantTokens = 0;

  for (let i = catStartIdx; i < transcript.length; i++) {
    const msg = transcript[i];
    if (!msg || msg.hidden) continue;
    for (const region of msg.regions) {
      if (!region) continue;
      if (region.kind === "tool-input") {
        toolTokens += estimateTokenCount(region.get());
      } else if (region.kind === "tool-output") {
        toolTokens += region.get().startsWith(PRUNED_TOOL_OUTPUT_REPLACEMENT)
          ? estimateTokenCount(PRUNED_TOOL_OUTPUT_REPLACEMENT)
          : estimateTokenCount(region.get());
      } else if (msg.role === "user") {
        userTokens += estimateTokenCount(region.get());
      }
    }
  }

  for (let i = catStartIdx; i < transcript.length; i++) {
    const msg = transcript[i];
    if (!msg || msg.hidden) continue;
    if (msg.role !== "assistant") continue;
    const apiOutput = msg.usage?.output ?? 0;
    if (apiOutput > 0) {
      assistantTokens += apiOutput;
    } else {
      for (const region of msg.regions) {
        if (!region) continue;
        if (region.kind === "tool-input" || region.kind === "tool-output") {
          continue;
        }
        assistantTokens += estimateTokenCount(region.get());
      }
    }
  }

  const systemTokens = Math.max(
    0,
    total - userTokens - assistantTokens - toolTokens,
  );

  return {
    total,
    exact,
    heuristic,
    cacheHitRate,
    categories: {
      user: userTokens,
      assistant: assistantTokens,
      tool: toolTokens,
      system: systemTokens,
    },
  };
}

/**
 * Folds the view into a transcript, replacing summary items with their text.
 *
 * Returns undefined when the view holds no summary item.
 */
export function foldedLensTranscript(
  items: ViewItem[],
  messages: HostMessage[],
  state: SessionState,
): HostMessage[] | undefined {
  let hasSummary = false;
  const folded: HostMessage[] = [];
  for (const item of items) {
    if (item.type === "summary") {
      hasSummary = true;
      const text = formatSummaryText({
        ...item.block,
        id: blockIdOf(state, item.block.start, item.block.end),
      });
      folded.push({
        role: "user",
        hidden: false,
        regions: [{ kind: "content", get: () => text }],
      });
    } else {
      for (let ordinal = item.start; ordinal < item.end; ordinal++) {
        folded.push(messages[ordinal]);
      }
    }
  }
  return hasSummary ? folded : undefined;
}
