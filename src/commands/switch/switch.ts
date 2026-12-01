import type {
  SwitchHost,
  SwitchNewSessionOps,
} from "../../core/ports/switch.js";
import { log } from "../../utils/logger.js";

export type { SwitchHost } from "../../core/ports/switch.js";

/** Switches the session primary; a throw or a cancel restores the previous. */
export async function applySwitch(
  name: string,
  deniedTools: readonly string[],
  host: SwitchHost,
  sessionID: string,
): Promise<void> {
  const previous = host.getPrimary(sessionID);

  if (previous === name) {
    log.info({
      hook: "switch-command",
      event: "primary_switched",
      sessionId: sessionID,
      name,
      skipped: true,
    });
    return;
  }

  if (typeof host.newSession !== "function") {
    throw new Error(
      "pi session replacement API is not available. " +
        "Ensure the pi command context exposes newSession.",
    );
  }

  // pi copies the primary at newSession; a throw or cancel reverts.
  host.setPrimary(sessionID, name);

  const removed: string[] = [];
  let nextTools: string[] | undefined;
  const baseline = host.getBaselineTools();
  if (baseline !== undefined && baseline.length > 0) {
    const denied = new Set(deniedTools);
    nextTools = baseline.filter((tool) => {
      if (denied.has(tool)) {
        removed.push(tool);
        return false;
      }
      return true;
    });
  }

  let result: { cancelled: boolean };
  try {
    result = await host.newSession({
      parentSession: sessionID,
      withSession: (ops: SwitchNewSessionOps) => {
        if (nextTools !== undefined) {
          ops.setActiveTools(nextTools);
        }
        ops.setWidget("zoo", [name]);
      },
    });
  } catch (err) {
    host.setPrimary(sessionID, previous);
    throw err;
  }

  if (result.cancelled === true) {
    host.setPrimary(sessionID, previous);
    throw new Error(
      "Primary switch cancelled: the new session was not created.",
    );
  }

  log.info({
    hook: "switch-command",
    event: "primary_switched",
    sessionId: sessionID,
    name,
    removed,
  });
}
