import { defineCommand } from "../../core/unit.js";
import { notifySessionError } from "../notify.js";
import { applySwitch } from "./switch.js";

export type { SwitchHost } from "../../core/ports/switch.js";
export { applySwitch };

/** Registry unit of the /switch commands, one per known primary agent. */
export const unit = defineCommand({
  name: "switch",
  needs: ["switchHost"],
  wants: ["agentPermissions", "toolHost"],
  uses: ["primaries"],
  create(caps, uses) {
    const host = caps.switchHost;
    const primaries = uses.primaries;
    if (primaries.length === 0) {
      return { kind: "command", commands: [] };
    }

    const permissions = caps.agentPermissions ?? {};
    return {
      kind: "command",
      commands: primaries.map((name) => ({
        name,
        description: `切换主 agent 到 ${name}`,
        replacesSession: true,
        handle: async (input) => {
          try {
            await applySwitch(
              name,
              permissions[name] ?? [],
              host,
              input.sessionID,
            );
          } catch (err) {
            await notifySessionError(
              caps.toolHost,
              input.sessionID,
              err,
              "switch-command",
              "switch_command_failed",
            );
          }
        },
      })),
    };
  },
});
