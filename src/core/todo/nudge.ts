import type { TodoItemView } from "./types.js";
import { isActiveTodoStatus } from "./types.js";

/** Reminder kind: continue work, wrap up, or resume the list. */
export type TodoNudgeTier = "progress" | "done" | "resume";

/** Pick the reminder for the list, or null when it has no tasks. */
export function decideTodoNudge(
  items: readonly TodoItemView[],
): TodoNudgeTier | null {
  if (items.length === 0) {
    return null;
  }
  let inProgress = 0;
  let active = 0;
  for (const item of items) {
    if (!isActiveTodoStatus(item.status)) {
      continue;
    }
    active += 1;
    if (item.status === "in_progress") {
      inProgress += 1;
    }
  }
  if (active === 0) {
    return "resume";
  }
  if (inProgress === 1 && active === 1) {
    return "done";
  }
  return "progress";
}
