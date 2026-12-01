import type { ViewHost } from "../../core/ports/view.js";
import { log } from "../../utils/logger.js";
import type { PiAppendEntry } from "./tool-host.js";

/** Data of the `zoo-view` custom entry pi appends. */
export interface PiViewEntryData {
  lines: string[];
}

/** Views become `zoo-view` entries; a missing append hook drops them. */
export function createPiViewHost(appendEntry?: PiAppendEntry): ViewHost {
  return {
    present(sessionID, lines) {
      if (!appendEntry) {
        log.debug({
          hook: "view-host",
          event: "present_skipped",
          sessionId: sessionID,
          reason: "appendEntry unavailable",
        });
        return;
      }

      try {
        const data: PiViewEntryData = { lines: [...lines] };
        appendEntry("zoo-view", data);
      } catch (err) {
        log.warn({
          hook: "view-host",
          event: "present_failed",
          sessionId: sessionID,
          error: String(err),
        });
      }
    },
  };
}
