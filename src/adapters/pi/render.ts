import type { RegionEdit, RenderEntry } from "../../core/context/lens.js";
import { applyLineInjections } from "../../core/context/render-plan.js";
import { applyRegionEdits } from "../../core/context/writable-regions.js";
import { history } from "./history.js";
import type { PiAgentMessage, PiUserMessage } from "./types.js";

function copyMessages(messages: PiAgentMessage[]): PiAgentMessage[] {
  return messages.map((message) => structuredClone(message) as PiAgentMessage);
}

/** Applies region edits to a copy; the input messages stay unchanged. */
export function applyEdits(
  messages: PiAgentMessage[],
  edits: RegionEdit[],
): PiAgentMessage[] {
  const copies = copyMessages(messages);
  applyRegionEdits(history(copies).messages, edits);
  return copies;
}

/** Builds the rendered messages from a copy, following the plan order. */
export function materialize(
  messages: PiAgentMessage[],
  plan: RenderEntry[],
): PiAgentMessage[] {
  const copies = copyMessages(messages);
  applyLineInjections(history(copies).messages, plan);

  const out: PiAgentMessage[] = [];
  for (const entry of plan) {
    if (entry.kind === "summary") {
      const summary: PiUserMessage = { role: "user", content: entry.text };
      out.push(summary);
      continue;
    }
    out.push(copies[entry.ordinal]);
  }
  return out;
}
