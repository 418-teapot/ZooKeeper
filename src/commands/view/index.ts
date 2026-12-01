import { previewRound } from "../../core/context/pipeline.js";
import { formatViewPage } from "../../core/context/view-page.js";
import { defineCommand } from "../../core/unit.js";

/** Registry unit of the /view command, which prints the round view page. */
export const unit = defineCommand({
  name: "view",
  needs: ["adapter", "contextConfig", "contextRuntime", "viewHost"],
  uses: ["tools"],
  create(caps, uses) {
    return {
      kind: "command",
      commands: [
        {
          name: "view",
          description: "显示当轮上下文视图的 mN 行",
          handle: async (input, permit) => {
            if (permit === undefined) return;
            const state = caps.contextRuntime.read(permit, (committed) => {
              return committed;
            });
            if (state === undefined) return;
            caps.viewHost.present(
              input.sessionID,
              formatViewPage(
                // Runs on a cloned state and publishes nothing.
                previewRound({
                  runtime: caps.contextRuntime,
                  sessionId: input.sessionID,
                  state,
                  adapter: caps.adapter,
                  messages: input.messages,
                  config: caps.contextConfig,
                  hasCompressTool: uses.tools.includes("compress"),
                }),
              ),
            );
          },
        },
      ],
    };
  },
});
