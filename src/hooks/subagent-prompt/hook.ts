import {
  DELEGATION_FORMAT_TEXT,
  SUBAGENT_PROMPT_HINT,
} from "../../agents/parts.js";
import type { DelegationRefusal, DelegationRequest } from "../../core/gate.js";
import { applyNudge } from "../../core/nudge.js";
import { SUBAGENT_GUIDANCE_HEADER } from "../../core/prompts.js";
import type { ToolDefinitionView } from "../../core/unit.js";
import {
  type ValidationLimits,
  validateSubagentPrompt,
} from "../../core/validate.js";
import { log } from "../../utils/logger.js";

/** Appends the brief format to the subagent prompt parameter description. */
export function enhanceSubagentDefinition(view: ToolDefinitionView): void {
  if (view.name !== "subagent") return;

  const promptArg = view.args?.prompt;
  if (!promptArg || typeof promptArg !== "object") {
    log.debug({
      hook: "subagent-prompt",
      event: "definition_skipped",
      reason: "no_prompt_param",
    });
    return;
  }

  const existing = promptArg.description ?? "";
  promptArg.description = existing
    ? `${existing}\n\n${SUBAGENT_PROMPT_HINT}`
    : SUBAGENT_PROMPT_HINT;

  log.info({ hook: "subagent-prompt", event: "definition_enhanced" });
}

/** Refuses a malformed subagent brief and states the required format. */
export function judgeSubagentPrompt(
  req: DelegationRequest,
  limits: ValidationLimits,
): DelegationRefusal | null {
  if (req.prompt === undefined) return null;

  const result = validateSubagentPrompt(req.prompt, limits);
  if (!result.valid) {
    const details = result.errors.map((e) => `- ${e}`).join("\n");
    return {
      reason:
        "Subagent prompt format error:\n" +
        `${details}\n\n` +
        "Required format:\n" +
        `${DELEGATION_FORMAT_TEXT}\n\n` +
        "Please rewrite before delegating.",
    };
  }

  return null;
}

/** Warns after a subagent call whose brief misses some format parts. */
export function nudgeSubagentOutput(
  input: {
    tool: string;
    sessionID?: string;
    callID?: string;
    args?: Record<string, unknown>;
  },
  output: { output?: string },
  limits: ValidationLimits,
): void {
  const promptArg = input.args?.prompt;

  let validated: ReturnType<typeof validateSubagentPrompt> | undefined;
  const validateOnce = () => {
    validated ??= validateSubagentPrompt(promptArg as string, limits);
    return validated;
  };

  applyNudge({
    hook: "subagent-prompt",
    sessionID: input.sessionID ?? "",
    callID: input.callID,
    tool: input.tool,
    output,
    gateSkip: {
      event: "nudge_skipped",
      fields: { reason: "not_subagent" },
    },
    rules: [
      {
        matches: (tool) => tool === "subagent",
        guards: [
          () =>
            typeof promptArg !== "string"
              ? {
                  event: "nudge_skipped",
                  fields: { reason: "no_prompt_arg" },
                }
              : null,
          () =>
            validateOnce().warnings.length === 0
              ? { event: "nudge_skipped" }
              : null,
        ],
        text: () => {
          const nudgeText = validateOnce()
            .warnings.map((w) => `- ${w}`)
            .join("\n");
          return `${SUBAGENT_GUIDANCE_HEADER}\n${nudgeText}`;
        },
        event: "nudge_injected",
        fields: () => ({ warnings: validateOnce().warnings }),
      },
    ],
  });
}
