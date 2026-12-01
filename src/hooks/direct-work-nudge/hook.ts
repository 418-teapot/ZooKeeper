import { checkPlanProgress, checkTodoProgress } from "../../core/checks.js";
import { applyNudge, type NudgeGuard } from "../../core/nudge.js";
import {
  DIRECT_WORK_NUDGE,
  SEARCH_DELEGATE_NUDGE,
} from "../../core/prompts.js";
import type { TodoSource } from "../../core/todo/source.js";
import { log } from "../../utils/logger.js";

/** Appends a nudge after edits or searches; a missing output skips it. */
export async function nudgeDirectWork(
  input: { tool: string; sessionID: string; callID?: string },
  output: { output?: string },
  options?: { todoSource?: TodoSource | null; planDir?: string },
): Promise<void> {
  const tool = input.tool.toLowerCase();
  const isDirectEdit = tool === "edit" || tool === "write";
  const isSearch = tool === "grep" || tool === "glob";

  const hasOutput: NudgeGuard = () =>
    output.output == null
      ? {
          event: "nudge_skipped",
          fields: { tool: input.tool, reason: "no_output" },
        }
      : null;

  let hasTodo = false;
  let hasPlan = false;

  await applyNudge({
    hook: "direct-work-nudge",
    sessionID: input.sessionID,
    callID: input.callID,
    tool: input.tool,
    output,
    rules: [
      {
        matches: () => isDirectEdit,
        guards: [hasOutput],
        text: async () => {
          const todoNudge = options?.todoSource
            ? await checkTodoProgress(options.todoSource, input.sessionID)
            : null;
          const planNudge = checkPlanProgress(
            input.sessionID,
            options?.planDir ?? "",
          );
          hasTodo = todoNudge != null;
          hasPlan = planNudge != null;
          return [DIRECT_WORK_NUDGE, todoNudge, planNudge]
            .filter((part): part is string => part != null)
            .join("\n\n");
        },
        event: "nudge_injected",
        fields: () => ({
          tool: input.tool,
          nudge_type: "edit",
          has_todo: hasTodo,
          has_plan: hasPlan,
        }),
      },
      {
        matches: () => isSearch,
        guards: [hasOutput],
        text: () => SEARCH_DELEGATE_NUDGE,
        event: "nudge_injected",
        fields: () => ({ tool: input.tool, nudge_type: "search" }),
      },
    ],
  });
}

/** Runs the nudge only when the session agent is the orchestrator. */
export async function nudgeDirectWorkForAgent(
  input: { tool: string; sessionID: string; callID?: string },
  output: { output?: string },
  options: {
    todoSource?: TodoSource | null;
    planDir?: string;
    agent?: string;
    orchestrator?: string;
  },
): Promise<void> {
  if (
    options.orchestrator === undefined ||
    options.agent !== options.orchestrator
  ) {
    log.debug({
      hook: "direct-work-nudge",
      event: "nudge_skipped",
      sessionId: input.sessionID,
      callId: input.callID,
      tool: input.tool,
      reason: "not_orchestrator",
    });
    return;
  }
  return nudgeDirectWork(input, output, {
    todoSource: options.todoSource,
    planDir: options.planDir,
  });
}
