import { log } from "../utils/logger.js";
import { allTodosDone, countOpenTodos, findPlanByStatus } from "./plan.js";
import {
  PLAN_DONE_NUDGE,
  PLAN_PROGRESS_NUDGE,
  PLAN_RESUME_NUDGE,
  TODO_DONE_NUDGE,
  TODO_PROGRESS_NUDGE,
  TODO_RESUME_NUDGE,
} from "./prompts.js";
import { decideTodoNudge } from "./todo/nudge.js";
import type { TodoSource } from "./todo/source.js";

/**
 * Returns a plan nudge for the session, or null when no plan needs work.
 * Read failures log a warning and yield null.
 */
export function checkPlanProgress(
  sessionID: string,
  planDir: string,
): string | null {
  try {
    const executingPlan = findPlanByStatus(planDir, "executing");

    if (executingPlan) {
      const openTodos = countOpenTodos(executingPlan.content);

      if (openTodos > 0) {
        const doneMatch = executingPlan.content.match(/^- \[[xX]\]/gm);
        const done = doneMatch ? doneMatch.length : 0;
        const total = done + openTodos;

        return PLAN_PROGRESS_NUDGE.replace("{slug}", executingPlan.slug)
          .replace("{path}", executingPlan.path)
          .replace("{done}", String(done))
          .replace("{total}", String(total));
      }

      if (allTodosDone(executingPlan.content)) {
        return PLAN_DONE_NUDGE.replace("{slug}", executingPlan.slug).replace(
          "{path}",
          executingPlan.path,
        );
      }
    }

    const donePlan = findPlanByStatus(planDir, "done");

    if (donePlan) {
      return PLAN_RESUME_NUDGE.replace("{slug}", donePlan.slug).replace(
        "{path}",
        donePlan.path,
      );
    }

    return null;
  } catch (err) {
    log.warn({
      hook: "checks",
      event: "plan_check_failed",
      sessionId: sessionID,
      error: String(err),
    });
    return null;
  }
}

/**
 * Returns a todo nudge for the session, or null when the source reports none.
 * Read failures log a warning and yield null.
 */
export async function checkTodoProgress(
  source: TodoSource,
  sessionID: string,
): Promise<string | null> {
  try {
    const tier = decideTodoNudge(await source(sessionID));

    switch (tier) {
      case "resume":
        return TODO_RESUME_NUDGE;
      case "done":
        return TODO_DONE_NUDGE;
      case "progress":
        return TODO_PROGRESS_NUDGE;
      default:
        return null;
    }
  } catch (err) {
    log.warn({
      hook: "checks",
      event: "todo_check_failed",
      sessionId: sessionID,
      error: String(err),
    });
    return null;
  }
}
