import type { HostMessage, TextRegion } from "./lens.js";
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "./message-parts.js";

export {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "./message-parts.js";

function estimateStringTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

/** Flattens a value to text for estimation; null yields empty text. */
export function serializeMeasuredValue(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Estimates the tokens of any value after serialization. */
export function estimateTokenCount(val: unknown): number {
  return estimateStringTokens(serializeMeasuredValue(val));
}

/** Selection rule for tool output replaced by a placeholder. */
export type PrunedRegionPredicate = (region: TextRegion) => boolean;

/**
 * Estimates the tokens of one message; hidden or missing messages count as
 * zero.
 */
export function estimateMessageHeuristic(
  msg: HostMessage | undefined | null,
  prunedToolOutput?: PrunedRegionPredicate,
): number {
  if (!msg || msg.hidden) return 0;
  let tokens = 0;
  for (const region of msg.regions) {
    if (!region) continue;
    if (
      region.kind === "tool-output" &&
      prunedToolOutput &&
      prunedToolOutput(region)
    ) {
      tokens += estimateTokenCount(PRUNED_TOOL_OUTPUT_REPLACEMENT);
      continue;
    }
    const text = region.get();
    if (text) {
      tokens += estimateStringTokens(text);
    }
  }
  return tokens;
}

/**
 * Index of the last assistant message that reports output usage, with its
 * exact token sum.
 */
export interface LastCompletedAssistantResult {
  index: number;
  exactTokens: number;
}

/**
 * Finds the last assistant message carrying usage; reports index -1 when
 * none exists.
 */
export function findLastCompletedAssistant(
  messages: HostMessage[],
): LastCompletedAssistantResult {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const usage = msg.usage;
    if (!usage || (usage.output ?? 0) <= 0) continue;
    const exactTokens =
      (usage.input ?? 0) +
      (usage.output ?? 0) +
      (usage.reasoning ?? 0) +
      (usage.cacheRead ?? 0) +
      (usage.cacheWrite ?? 0);
    return { index: i, exactTokens };
  }
  return { index: -1, exactTokens: 0 };
}

/** Prompt-side tokens of the last completed assistant message. */
export function promptSideTokens(messages: HostMessage[]): number {
  const { index } = findLastCompletedAssistant(messages);
  if (index < 0) return 0;
  const usage = messages[index]?.usage;
  return (
    (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0)
  );
}

/** Exact plus heuristic total and the count of visible messages. */
export interface MessageMeasure {
  exact: number;
  heuristic: number;
  total: number;
  messageCount: number;
}

/** Measures a transcript; null or empty input measures as zero. */
export function measureMessages(
  messages: HostMessage[] | undefined | null,
): MessageMeasure {
  if (!messages || messages.length === 0) {
    return { exact: 0, heuristic: 0, total: 0, messageCount: 0 };
  }
  const { index, exactTokens } = findLastCompletedAssistant(messages);
  const exact = index >= 0 ? exactTokens : 0;
  let heuristic = 0;
  const startIdx = index >= 0 ? index + 1 : 0;
  for (let i = startIdx; i < messages.length; i++) {
    heuristic += estimateMessageHeuristic(messages[i]);
  }
  const messageCount = messages.filter((m) => !m?.hidden).length;
  return { exact, heuristic, total: exact + heuristic, messageCount };
}

/** Tokens saved by a replacement; returns 0 when it saves nothing. */
export function netReclaimTokens(
  content: unknown,
  placeholder: string,
): number {
  const rawDiff = estimateTokenCount(content) - estimateTokenCount(placeholder);
  return rawDiff > 0 ? rawDiff : 0;
}
