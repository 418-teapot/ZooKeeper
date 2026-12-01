import { stripLineStartRefs } from "../../core/context/reply-strip.js";
import {
  defineHook,
  type TextCompleteContribution,
  type TextCompleteInput,
  type TextCompleteOutput,
} from "../../core/unit.js";
import { log } from "../../utils/logger.js";

/** Text-complete handler that strips line-start refs and logs a warning. */
export function createReplyStripHandler(): TextCompleteContribution {
  return {
    name: "replyStrip",
    handle: (input: TextCompleteInput, output: TextCompleteOutput) => {
      const before = output.text;
      output.text = stripLineStartRefs(output.text);

      if (before !== output.text) {
        log.warn({
          hook: "reply-strip",
          event: "reply_ref_stripped",
          sessionId: input.sessionID,
          fragment: before.slice(0, 200),
        });
      }
    },
  };
}

/** Registry unit of the reply-strip text-complete hook. */
export const unit = defineHook({
  name: "reply-strip",
  needs: [],
  create() {
    return { textComplete: [createReplyStripHandler()] };
  },
});
