import { defineCommand } from "../../core/unit.js";
import { defaultAutoDebugFs } from "../../hooks/auto-debug/workspace-fs.js";
import { defaultZdebugExec } from "../../hooks/auto-debug/zdebug-exec.js";
import { notifySessionError } from "../notify.js";
import { handleDebugCommand } from "./command.js";

/** Registry unit of the /debug command, which opens a debug case. */
export const unit = defineCommand({
  name: "debug",
  needs: ["directory", "autoDebugConfig"],
  wants: ["zdebugExec", "autoDebugFs", "toolHost", "messageInjector"],
  create(caps) {
    const zdebugExec = caps.zdebugExec ?? defaultZdebugExec;
    const fs = caps.autoDebugFs ?? defaultAutoDebugFs;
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
                  zdebugExec,
                  fs,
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
