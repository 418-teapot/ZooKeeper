import type {
  HostAdapter,
  Projection,
  RegionEdit,
  RenderEntry,
} from "../../core/context/lens.js";
import { history } from "./history.js";
import { applyEdits, materialize } from "./render.js";
import type { OpenCodeMessage, OpenCodeUserMessage } from "./types.js";

/** Builds the OpenCode 2 host adapter; mutating operations return copies. */
export function createOpenCodeAdapter(): HostAdapter<OpenCodeMessage[]> {
  return {
    history(conversation: OpenCodeMessage[]): Projection {
      return history(conversation);
    },
    applyEdits(
      conversation: OpenCodeMessage[],
      edits: RegionEdit[],
    ): OpenCodeMessage[] {
      return applyEdits(conversation, edits);
    },
    materialize(
      conversation: OpenCodeMessage[],
      plan: RenderEntry[],
    ): OpenCodeMessage[] {
      return materialize(conversation, plan);
    },
    appendUserMessage(
      conversation: OpenCodeMessage[],
      id: string,
      _sessionId: string,
      text: string,
    ): OpenCodeMessage[] {
      const synthetic: OpenCodeUserMessage = {
        id,
        role: "user",
        content: [{ type: "text", text }],
        metadata: { zooSynthetic: true },
      };
      return [...conversation, synthetic];
    },
  };
}
