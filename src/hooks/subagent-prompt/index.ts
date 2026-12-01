export { SUBAGENT_PROMPT_HINT } from "../../agents/parts.js";
export {
  type ValidationLimits,
  validateSubagentPrompt,
} from "../../core/validate.js";

import { defineHook } from "../../core/unit.js";
import {
  enhanceSubagentDefinition,
  judgeSubagentPrompt,
  nudgeSubagentOutput,
} from "./hook";

export { enhanceSubagentDefinition, judgeSubagentPrompt, nudgeSubagentOutput };

/** Registry unit of the subagent brief gate and its post-call nudge. */
export const unit = defineHook({
  name: "subagent-prompt",
  needs: ["limits"],
  create(caps) {
    return {
      afterExec: [
        {
          name: "nudgeSubagentOutput",
          handle: (input, output) =>
            nudgeSubagentOutput(input, output, caps.limits),
        },
      ],
      toolDefinition: [
        {
          name: "enhanceSubagentDefinition",
          handle: enhanceSubagentDefinition,
        },
      ],
      delegation: [
        {
          name: "judgeSubagentPrompt",
          judge: (req) => judgeSubagentPrompt(req, caps.limits),
        },
      ],
    };
  },
});
