export {
  DIRECT_WORK_NUDGE,
  SEARCH_DELEGATE_NUDGE,
} from "../../core/prompts.js";

import { defineHook } from "../../core/unit.js";
import { nudgeDirectWork, nudgeDirectWorkForAgent } from "./hook";

export { nudgeDirectWork, nudgeDirectWorkForAgent };

/** Registry unit of the direct-work nudge after-exec hook. */
export const unit = defineHook({
  name: "direct-work-nudge",
  needs: ["directory", "resolveAgent"],
  wants: ["todoSource"],
  uses: ["orchestrator"],
  create(caps, uses) {
    return {
      afterExec: [
        {
          name: "nudgeDirectWork",
          handle: (input, output) =>
            nudgeDirectWorkForAgent(input, output, {
              todoSource: caps.todoSource,
              planDir: caps.directory,
              agent: caps.resolveAgent(input.sessionID),
              orchestrator: uses.orchestrator,
            }),
        },
      ],
    };
  },
});
