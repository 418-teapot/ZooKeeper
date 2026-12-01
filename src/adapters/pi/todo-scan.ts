import type { PiHistoryEntry } from "./subagent-scan.js";

const TODO_TOOL_NAME = "todo";

interface TodoResultCandidate {
  role?: unknown;
  toolName?: unknown;
  details?: unknown;
}

function isSnapshotObject(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Collects todo snapshots from tool results, newest first. */
export function scanTodoSnapshots(entries: PiHistoryEntry[]): unknown[] {
  const snapshots: unknown[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = entries[i]?.message;
    if (message === null || typeof message !== "object") continue;
    const msg = message as TodoResultCandidate;
    if (msg.role !== "toolResult") continue;
    if (msg.toolName !== TODO_TOOL_NAME) continue;
    if (!isSnapshotObject(msg.details)) continue;
    snapshots.push(msg.details);
  }
  return snapshots;
}
