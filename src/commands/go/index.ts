import { executeHandoff } from "../../core/handoff.js";
import { defineCommand } from "../../core/unit.js";
import { notifySessionError } from "../notify.js";

/** Registry unit of the /go command, which hands the plan to execution. */
export const unit = defineCommand({
  name: "go",
  needs: ["handoffTarget", "directory"],
  wants: ["toolHost"],
  uses: ["orchestrator"],
  create(caps, uses) {
    const agent = uses.orchestrator;
    if (agent === undefined) {
      return { kind: "command", commands: [] };
    }
    return {
      kind: "command",
      commands: [
        {
          name: "go",
          description: "Approve plan and handoff to execution",
          replacesSession: true,
          handle: async (input) => {
            try {
              await executeHandoff({
                handoffTarget: caps.handoffTarget,
                agent,
                sessionID: input.sessionID,
                directory: caps.directory,
              });
            } catch (err) {
              await notifySessionError(
                caps.toolHost,
                input.sessionID,
                err,
                "go-command",
                "go_command_failed",
              );
            }
          },
        },
      ],
    };
  },
});
