import { isRecord } from "../../core/records.js";
import {
  type RunRegistry,
  TERMINAL_STATUSES,
} from "../../core/subagent/registry.js";

/** Wraps text in a 24-bit foreground color taken from a `#rrggbb` code. */
export function truecolorWrap(hex: string, text: string): string {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

/** Facts of a finished run for tool details; an unknown call yields none. */
export function terminalToolDetails(
  toolCallId: unknown,
  runs: RunRegistry,
): Record<string, unknown> {
  const run = typeof toolCallId === "string" ? runs.get(toolCallId) : undefined;
  if (run === undefined) return {};
  const details: Record<string, unknown> = {};
  if (run.sessionPath !== undefined) details.sessionPath = run.sessionPath;
  if (TERMINAL_STATUSES.has(run.status)) details.outcome = run.status;
  return details;
}

/** Contribution details first, then run facts overwrite the same keys. */
export function mergeTerminalToolDetails(
  toolCallId: unknown,
  contributionDetails: unknown,
  runs: RunRegistry,
): Record<string, unknown> {
  return {
    ...(isRecord(contributionDetails) ? contributionDetails : {}),
    ...terminalToolDetails(toolCallId, runs),
  };
}
