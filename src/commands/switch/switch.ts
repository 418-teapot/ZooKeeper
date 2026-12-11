import type { SwitchHost } from "../../core/ports/switch.js";
import { log } from "../../utils/logger.js";

export type { SwitchHost, SwitchResult } from "../../core/ports/switch.js";

/** Switches the session primary when it differs from the active one. */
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

  const { removed } = await host.switchPrimary(sessionID, name, deniedTools);

  log.info({
    hook: "switch-command",
    event: "primary_switched",
    sessionId: sessionID,
    from: previous,
    to: name,
    removed,
  });
}
