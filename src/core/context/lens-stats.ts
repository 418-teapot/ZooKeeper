import type { HostMessage } from "./lens.js";

/** Assistant usage summed over a transcript. */
export interface TokenBreakdownResult {
  cacheRead: number;
  input: number;
  output: number;
  total: number;
}

/**
 * Last two measurable cache hit rates and their difference in
 * percentage points.
 */
export interface CacheTrendResult {
  lastRate: number | null;
  previousRate: number | null;
  trend: number | null;
  hasTrendData: boolean;
  trendLabel: string | null;
}

/** Aggregate cache hit rate together with the totals it derives from. */
export interface CumulativeCacheResult {
  cumulativeRate: number | null;
  totalRead: number;
  totalDenominator: number;
}

function cacheRateOf(message: HostMessage): number | null {
  const usage = message.usage;
  if (!usage) return null;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const input = usage.input ?? 0;
  const denominator = input + cacheRead + cacheWrite;
  if (denominator <= 0) return null;
  return cacheRead / denominator;
}

/** Sums cache-read, input, and output tokens of assistant messages. */
export function computeTokenBreakdown(
  messages: HostMessage[],
): TokenBreakdownResult {
  let cacheRead = 0;
  let input = 0;
  let output = 0;

  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    const usage = message.usage;
    if (!usage) continue;
    cacheRead += usage.cacheRead ?? 0;
    input += usage.input ?? 0;
    output += usage.output ?? 0;
  }

  return { cacheRead, input, output, total: cacheRead + input + output };
}

/**
 * Compares the last two cache hit rates.
 *
 * Reports no trend when fewer than two messages carry usage.
 */
export function computeCacheTrend(messages: HostMessage[]): CacheTrendResult {
  let lastRate: number | null = null;
  let previousRate: number | null = null;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const rate = cacheRateOf(message);
    if (rate === null) continue;
    if (lastRate === null) {
      lastRate = rate;
    } else {
      previousRate = rate;
      break;
    }
  }

  const hasTrendData = lastRate !== null && previousRate !== null;
  const trend =
    hasTrendData && lastRate !== null && previousRate !== null
      ? (lastRate - previousRate) * 100
      : null;

  let trendLabel: string | null = null;
  if (trend !== null) {
    if (trend > 0) trendLabel = `↑${trend.toFixed(1)}%`;
    else if (trend < 0) trendLabel = `↓${Math.abs(trend).toFixed(1)}%`;
    else trendLabel = "-";
  }

  return { lastRate, previousRate, trend, hasTrendData, trendLabel };
}

/** Divides total cache reads by total prompt-side tokens. */
export function computeCumulativeCacheRate(
  messages: HostMessage[],
): CumulativeCacheResult {
  let totalInput = 0;
  let totalRead = 0;
  let totalWrite = 0;

  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    const usage = message.usage;
    if (!usage) continue;
    totalInput += usage.input ?? 0;
    totalRead += usage.cacheRead ?? 0;
    totalWrite += usage.cacheWrite ?? 0;
  }

  const denominator = totalInput + totalRead + totalWrite;
  return {
    cumulativeRate: denominator > 0 ? totalRead / denominator : null,
    totalRead,
    totalDenominator: denominator,
  };
}
