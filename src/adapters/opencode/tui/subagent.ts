import type { ZooRpcSubagentItem } from "../rpc.js";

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

/** Sums recorded token counters for a subagent run; returns undefined when absent. */
export function subagentTokens(
  item: Pick<
    ZooRpcSubagentItem,
    "tokensInput" | "tokensOutput" | "tokensCacheRead" | "tokensCacheWrite"
  >,
): number | undefined {
  const fields = [
    item.tokensInput,
    item.tokensOutput,
    item.tokensCacheRead,
    item.tokensCacheWrite,
  ];
  let seen = false;
  let total = 0;
  for (const val of fields) {
    if (typeof val === "number" && Number.isFinite(val)) {
      seen = true;
      total += val;
    }
  }
  return seen ? total : undefined;
}

/** Computes elapsed milliseconds for a running or finished subagent run. */
export function subagentElapsedMs(
  item: Pick<ZooRpcSubagentItem, "status" | "startedAt" | "completedAt">,
  now: number,
): number {
  const end =
    item.status === "running" ? now : (item.completedAt ?? item.startedAt);
  return Math.max(0, end - item.startedAt);
}
