import { isRecord } from "../records.js";
import { normalizePhases } from "./normalize.js";
import type { TodoOperation, TodoPhase } from "./types.js";
import { clonePhases, isTodoStatus } from "./types.js";

/** Persisted operation that produced the phases. */
export interface TodoSnapshot {
  op: TodoOperation;
  phases: TodoPhase[];
}

/** Copy phases into a history snapshot. */
export function serializeSnapshot(
  op: TodoOperation,
  phases: readonly TodoPhase[],
): TodoSnapshot {
  return { op, phases: clonePhases(phases) };
}

/** Use the newest candidate that parses; return an empty list otherwise. */
export function restoreFromHistory(
  candidates: readonly unknown[],
): TodoPhase[] {
  for (const candidate of candidates) {
    const recovered = tryParseSnapshot(candidate);
    if (recovered) return normalizePhases(recovered);
  }
  return [];
}

function tryParseSnapshot(value: unknown): TodoPhase[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.phases)) return undefined;

  const phases: TodoPhase[] = [];
  for (const rawPhase of value.phases) {
    if (
      !isRecord(rawPhase) ||
      typeof rawPhase.name !== "string" ||
      !Array.isArray(rawPhase.tasks)
    ) {
      return undefined;
    }

    const tasks: TodoPhase["tasks"] = [];
    for (const rawTask of rawPhase.tasks) {
      if (!isRecord(rawTask) || typeof rawTask.content !== "string") {
        return undefined;
      }
      const blocker =
        typeof rawTask.blocker === "string"
          ? rawTask.blocker.replace(/\s+/g, " ").trim()
          : undefined;
      const hasBlocker = blocker !== undefined && blocker.length > 0;
      const status = isTodoStatus(rawTask.status) ? rawTask.status : "pending";
      tasks.push({
        content: rawTask.content,
        status: status === "blocked" && !hasBlocker ? "pending" : status,
        ...(hasBlocker ? { blocker } : {}),
      });
    }
    phases.push({ name: rawPhase.name, tasks });
  }
  return phases;
}
