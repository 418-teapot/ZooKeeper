/** Token category totals the panel renders as a breakdown. */
export interface CategoryInfo {
  user: number;
  assistant: number;
  tool: number;
  system: number;
  total: number;
}

/** Formats a run duration for the panel; invalid values render as a dash. */
export function formatDuration(ms: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m${String(sec).padStart(2, "0")}s`;
}
