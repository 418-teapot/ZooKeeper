import { defaultAutoDebugFs } from "../../core/autodebug/workspace-fs.js";
import { defaultZdebugExec } from "../../core/autodebug/zdebug-exec.js";
import { defineCommand } from "../../core/unit.js";
import { notifySessionError } from "../notify.js";
import { handleDebugCommand } from "./command.js";

/** Registry unit of the /debug command, which opens a debug case. */
export const unit = defineCommand({
  name: "debug",
  needs: ["directory", "autoDebugConfig"],
  wants: ["toolHost", "messageInjector"],
  create(caps) {
    return {
      kind: "command",
      commands: [
        {
          name: "debug",
          description: "创建调试 Case 并立即启动调查",
          handle: async (input, permit) => {
            const signal = permit?.signal ?? new AbortController().signal;
            try {
              await handleDebugCommand(
                caps.toolHost,
                input.sessionID,
                input.arguments,
                {
                  zdebugExec: defaultZdebugExec,
                  fs: defaultAutoDebugFs,
                  directory: caps.directory,
                  messageInjector: caps.messageInjector,
                  signal,
                },
              );
            } catch (err) {
              await notifySessionError(
                caps.toolHost,
                input.sessionID,
                err,
                "debug-command",
                "debug_command_failed",
              );
            }
          },
        },
      ],
    };
  },
});
