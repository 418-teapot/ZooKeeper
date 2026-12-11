import { defaultAutoDebugFs } from "../../core/autodebug/workspace-fs.js";
import { defaultZdebugExec } from "../../core/autodebug/zdebug-exec.js";
import { defineHook } from "../../core/unit.js";
import { decide } from "./decide.js";

/** Registry unit of the auto-debug hook, which resumes failed cases. */
export const unit = defineHook({
  name: "auto-debug",
  needs: ["autoDebugConfig", "directory"],
  create(caps) {
    const config = caps.autoDebugConfig;
    const ports = {
      zdebugExec: defaultZdebugExec,
      fs: defaultAutoDebugFs,
    };
    return {
      onSettled: [
        {
          name: "autoDebug",
          maxWakes: config.maxWakes,
          handle: (input) =>
            decide(ports, {
              workspace: caps.directory,
              sessionID: input.sessionID,
              signal: input.signal,
            }),
        },
      ],
    };
  },
});
