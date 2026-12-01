import type { TodoPhase } from "./types.js";

/** Render the tool reply: errors, open items, totals, and order hints. */
export function formatSummary(
  phases: readonly TodoPhase[],
  errors: readonly string[],
  readOnly = false,
): string {
  const tasks = phases.flatMap((phase) => phase.tasks);

  if (tasks.length === 0) {
    if (errors.length > 0) return `Errors: ${errors.join("; ")}`;
    return readOnly ? "Todo list is empty." : "Todo list cleared.";
  }

  const lines: string[] = [];
  if (errors.length > 0) lines.push(`Errors: ${errors.join("; ")}`);

  const openEntries = tasks.filter(
    (task) => task.status === "pending" || task.status === "in_progress",
  );
  if (openEntries.length === 0) {
    lines.push("Remaining items: none.");
  } else {
    lines.push(`Remaining items (${openEntries.length}):`);
    for (const phase of phases) {
      for (const task of phase.tasks) {
        if (task.status !== "pending" && task.status !== "in_progress") {
          continue;
        }
        lines.push(`  - ${task.content} [${task.status}] (${phase.name})`);
      }
    }
  }

  const closed = tasks.filter(
    (task) => task.status === "completed" || task.status === "abandoned",
  ).length;
  const blocked = tasks.filter((task) => task.status === "blocked").length;
  const open = tasks.length - closed - blocked;
  lines.push(
    `Overall: ${closed}/${tasks.length} done, ${open} open` +
      (blocked > 0 ? `, ${blocked} blocked` : "") +
      ".",
  );

  const currentIdx = phases.findIndex((phase) =>
    phase.tasks.some(
      (task) => task.status === "pending" || task.status === "in_progress",
    ),
  );
  const workedAhead =
    currentIdx !== -1 &&
    phases.some(
      (phase, idx) =>
        idx > currentIdx &&
        phase.tasks.some(
          (task) => task.status === "completed" || task.status === "abandoned",
        ),
    );
  if (workedAhead) {
    lines.push(
      "The in-progress pointer sits in the earliest phase with open tasks; " +
        "completed or abandoned items in later phases mean work finished out " +
        "of order, so the pointer moving back is expected — nothing was reverted.",
    );
  }

  return lines.join("\n");
}
