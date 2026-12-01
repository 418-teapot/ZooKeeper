import type { Decision } from "../../core/loop/index.js";
import type { TodoItemView } from "../../core/todo/types.js";
import { isActiveTodoStatus } from "../../core/todo/types.js";

/** Why the todo continuation loop stays silent for this round. */
export type TodoSilenceReason = "empty" | "no-active";

/** Wake or silence decision the todo loop returns each round. */
export type TodoDecision = Decision<TodoSilenceReason>;

/** Instruction that resumes work on the remaining todo items. */
export const CONTINUATION_PROMPT = `Incomplete tasks remain in your todo list. Continue working on the next pending task.
- Proceed without asking for permission
- Mark each task complete when finished
- Do not stop until all tasks are done
- If you believe all work is already complete, the system is questioning your completion claim. Critically re-examine each todo item from a skeptical perspective, verify the work was actually done correctly, and update the todo list accordingly.
- If you cannot advance without the user (an approval, a decision, an answer, or credentials), mark the affected tasks blocked with what you are waiting on and stop; declaring a block is not asking permission, and a task you are waiting on must never stay in_progress`;

function isRemaining(status: TodoItemView["status"]): boolean {
  return status !== "completed" && status !== "abandoned";
}

function renderRemainingTask(task: TodoItemView): string {
  const line = `- [${task.status}] ${task.content}`;
  return task.status === "blocked" && task.blocker !== undefined
    ? `${line} (waiting on: ${task.blocker})`
    : line;
}

function renderContinuation(tasks: readonly TodoItemView[]): string {
  const completed = tasks.filter((task) => task.status === "completed").length;
  const remaining = tasks.filter((task) => isRemaining(task.status));

  const lines = [
    CONTINUATION_PROMPT,
    "",
    `[Status: ${completed}/${tasks.length} completed, ` +
      `${remaining.length} remaining]`,
    "Remaining tasks:",
    ...remaining.map(renderRemainingTask),
  ];
  return lines.join("\n");
}

/** Wakes with the remaining tasks while any task is still active. */
export function decide(tasks: readonly TodoItemView[]): TodoDecision {
  if (tasks.length === 0) {
    return { kind: "silence", reason: "empty" };
  }
  if (!tasks.some((task) => isActiveTodoStatus(task.status))) {
    return { kind: "silence", reason: "no-active" };
  }
  return { kind: "wake", text: renderContinuation(tasks) };
}
