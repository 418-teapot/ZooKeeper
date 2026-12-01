export {
  JSON_ERROR_REMINDER,
  JSON_ERROR_REMINDER_MARKER,
} from "../../core/prompts.js";

import {
  JSON_ERROR_PATTERNS,
  JSON_ERROR_TOOL_EXCLUDE_LIST,
  JSON_ERROR_TOOL_EXCLUDES,
  recoverJsonError,
} from "../../core/recovery.js";
import { defineHook } from "../../core/unit.js";

export {
  JSON_ERROR_PATTERNS,
  JSON_ERROR_TOOL_EXCLUDE_LIST,
  JSON_ERROR_TOOL_EXCLUDES,
  recoverJsonError,
};

/** Registry unit of the JSON error recovery after-exec hook. */
export const unit = defineHook({
  name: "json-error-nudge",
  needs: [],
  create() {
    return {
      afterExec: [
        {
          name: "recoverJsonError",
          handle: (input, output) => recoverJsonError(input, output),
        },
      ],
    };
  },
});
