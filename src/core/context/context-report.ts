/** Token totals per category; system absorbs the unmeasured remainder. */
export interface ContextCategoryBreakdown {
  user: number;
  assistant: number;
  tool: number;
  system: number;
}

/** Context usage snapshot with the exact and heuristic token split. */
export interface ContextReport {
  total: number;
  exact: number;
  heuristic: number;
  cacheHitRate: number | null;
  categories: ContextCategoryBreakdown;
}

/** Formats a token count, switching to K units at one thousand. */
export function formatTokens(n: number): string {
  if (n >= 1000) {
    const val = n / 1000;
    return val >= 1000 ? `${Math.round(val)}K` : `${val.toFixed(1)}K`;
  }
  return String(Math.round(n));
}

/** Renders a clamped ratio as a filled bar of the given width. */
export function progressBar(ratio: number, width: number = 10): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/**
 * Formats a 0 to 1 ratio as a percentage with one decimal; exact 0 and 1
 * become "0%" and "100%".
 */
export function formatPercent(ratio: number): string {
  const pct = ratio * 100;
  if (pct === 0) return "0%";
  if (pct === 100) return "100%";
  return `${pct.toFixed(1)}%`;
}
