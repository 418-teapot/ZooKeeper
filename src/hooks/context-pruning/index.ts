import {
  contextPruningTransformHandler,
  handleContextPruning,
} from "../../core/context/pipeline.js";
import { defineHook } from "../../core/unit.js";

export { contextPruningTransformHandler, handleContextPruning };

/** Registry unit of the context-pruning transform hook. */
export const unit = defineHook({
  name: "context-pruning",
  needs: ["adapter", "contextConfig", "contextRuntime"],
  wants: ["toolHost"],
  uses: ["tools"],
  create(caps, uses) {
    return {
      transform: [
        {
          name: "contextPruning",
          handle: async (output, _sessionID, permit) => {
            if (permit === undefined) return;
            await handleContextPruning(
              caps.contextRuntime,
              permit,
              output,
              caps.contextConfig,
              caps.toolHost,
              uses.tools.includes("compress"),
              caps.adapter,
            );
          },
        },
      ],
    };
  },
});
