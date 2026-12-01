import { isRecord } from "../records.js";

/** Task lifecycle state; `blocked` carries a blocker reason. */
export type TodoStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "abandoned"
  | "blocked";

/** Operation names accepted by `applyEntries`. */
export type TodoOperation =
  | "init"
  | "start"
  | "done"
  | "rm"
  | "drop"
  | "block"
  | "unblock"
  | "append"
  | "view";

/** One task with its lifecycle state. */
export interface TodoItem {
  content: string;
  status: TodoStatus;
  blocker?: string;
}

/** Named group of tasks. */
export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

/** Read-only task projection used by nudge and source helpers. */
export interface TodoItemView {
  content: string;
  status: TodoStatus;
  blocker?: string;
}

/** Replacement list entry used by the `init` operation. */
export interface TodoInitPhase {
  phase: string;
  tasks: string[];
}

/** One requested operation; the target fields depend on `op`. */
export interface TodoEntry {
  op: TodoOperation;
  list?: TodoInitPhase[];
  tasks?: string[];
  phase?: string;
  task?: string;
  reason?: string;
}

/** True for tasks that still need work. */
export function isActiveTodoStatus(status: TodoStatus): boolean {
  return status === "pending" || status === "in_progress";
}

/** Type guard for persisted status strings. */
export function isTodoStatus(value: unknown): value is TodoStatus {
  return (
    value === "pending" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "abandoned" ||
    value === "blocked"
  );
}

/** Type guard for persisted phases. */
export function isTodoPhase(value: unknown): value is TodoPhase {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    !Array.isArray(value.tasks)
  ) {
    return false;
  }
  return value.tasks.every(
    (task) =>
      isRecord(task) &&
      typeof task.content === "string" &&
      isTodoStatus(task.status),
  );
}

function cloneTask(item: TodoItem): TodoItem {
  return item.blocker !== undefined
    ? { content: item.content, status: item.status, blocker: item.blocker }
    : { content: item.content, status: item.status };
}

/** Deep copy, so callers can mutate without touching the source. */
export function clonePhases(phases: readonly TodoPhase[]): TodoPhase[] {
  return phases.map((phase) => ({
    name: phase.name,
    tasks: phase.tasks.map(cloneTask),
  }));
}
