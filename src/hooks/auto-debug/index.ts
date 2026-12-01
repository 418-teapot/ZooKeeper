import { defineHook } from "../../core/unit.js";
import { decide } from "./decide.js";
import { defaultAutoDebugFs } from "./workspace-fs.js";
import { defaultZdebugExec } from "./zdebug-exec.js";

/** Registry unit of the auto-debug hook, which resumes failed cases. */
export const unit = defineHook({
  name: "auto-debug",
  needs: ["autoDebugConfig", "directory"],
  wants: ["zdebugExec", "autoDebugFs"],
  create(caps) {
    const config = caps.autoDebugConfig;
    const ports = {
      zdebugExec: caps.zdebugExec ?? defaultZdebugExec,
      fs: caps.autoDebugFs ?? defaultAutoDebugFs,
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
