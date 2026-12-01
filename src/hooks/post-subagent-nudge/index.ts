export {
  TODO_DONE_NUDGE,
  TODO_PROGRESS_NUDGE,
  TODO_RESUME_NUDGE,
  VERIFY_REMINDER,
} from "../../core/prompts.js";

import { defineHook } from "../../core/unit.js";
import { nudgePostSubagent } from "./hook.js";

export { nudgePostSubagent };

/** Registry unit of the post-subagent nudge after-exec hook. */
export const unit = defineHook({
  name: "post-subagent-nudge",
  needs: ["directory"],
  wants: ["todoSource"],
  create(caps) {
    return {
      afterExec: [
        {
          name: "nudgePostSubagent",
          handle: (input, output) =>
            nudgePostSubagent(
              caps.todoSource ?? null,
              input,
              output,
              caps.directory,
            ),
        },
      ],
    };
  },
});
