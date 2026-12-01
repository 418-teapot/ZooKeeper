import { checkPlanProgress, checkTodoProgress } from "../../core/checks.js";
import { applyNudge } from "../../core/nudge.js";
import { VERIFY_REMINDER } from "../../core/prompts.js";
import type { TodoSource } from "../../core/todo/source.js";

/** Nudges after a subagent call with verify, todo, and plan state. */
export async function nudgePostSubagent(
  source: TodoSource | null,
  input: { tool: string; sessionID: string; callID?: string },
  output: { output?: string },
  planDir: string,
): Promise<void> {
  let hasTodo = false;
  let hasPlan = false;

  await applyNudge({
    hook: "post-subagent-nudge",
    sessionID: input.sessionID,
    callID: input.callID,
    tool: input.tool,
    output,
    rules: [
      {
        matches: (tool) => tool === "subagent",
        guards: [() => (output.output == null ? {} : null)],
        text: async () => {
          const todoNudge = source
            ? await checkTodoProgress(source, input.sessionID)
            : null;
          const planNudge = checkPlanProgress(input.sessionID, planDir);
          hasTodo = !!todoNudge;
          hasPlan = !!planNudge;
          return [VERIFY_REMINDER, todoNudge, planNudge]
            .filter((part): part is string => part != null)
            .join("\n\n");
        },
        event: "nudge_injected",
        fields: () => ({ has_todo: hasTodo, has_plan: hasPlan }),
      },
    ],
  });
}
