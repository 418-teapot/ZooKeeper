import type {
  HostAdapter,
  Projection,
  RegionEdit,
  RenderEntry,
} from "../../core/context/lens.js";
import { history } from "./history.js";
import {
  applyEdits as applyEditsToMessages,
  materialize as materializePiPlan,
} from "./render.js";
import type { PiAgentMessage, PiUserMessage } from "./types.js";

/** Maps pi message arrays onto the core projection contract. */
export function createPiAdapter(): HostAdapter<PiAgentMessage[]> {
  return {
    history(conversation: PiAgentMessage[]): Projection {
      return history(conversation);
    },
    applyEdits(
      conversation: PiAgentMessage[],
      edits: RegionEdit[],
    ): PiAgentMessage[] {
      return applyEditsToMessages(conversation, edits);
    },
    materialize(
      conversation: PiAgentMessage[],
      plan: RenderEntry[],
    ): PiAgentMessage[] {
      return materializePiPlan(conversation, plan);
    },
    appendUserMessage(
      conversation: PiAgentMessage[],
      _id: string,
      _sessionId: string,
      text: string,
    ): PiAgentMessage[] {
      const synthetic: PiUserMessage = { role: "user", content: text };
      return [...conversation, synthetic];
    },
  };
}
