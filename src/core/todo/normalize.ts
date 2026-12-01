import type { TodoPhase } from "./types.js";

/** Keep one in-progress task, promoting the first pending when none is. */
export function normalizePhases(phases: TodoPhase[]): TodoPhase[] {
  const orderedTasks = phases.flatMap((phase) => phase.tasks);
  const inProgress = orderedTasks.filter(
    (task) => task.status === "in_progress",
  );

  for (const extra of inProgress.slice(1)) {
    extra.status = "pending";
  }

  if (inProgress.length === 0) {
    const firstPending = orderedTasks.find((task) => task.status === "pending");
    if (firstPending) firstPending.status = "in_progress";
  }

  return phases;
}
