import type { RegionEdit, RenderEntry } from "../../core/context/lens.js";
import { applyLineInjections } from "../../core/context/render-plan.js";
import { applyRegionEdits } from "../../core/context/writable-regions.js";
import { history } from "./history.js";
import type {
  OpenCodeMessage,
  OpenCodeUserMessage,
  SessionRequestMessage,
} from "./types.js";

function cloneValue<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function copyPart<P extends OpenCodeMessage["content"][number]>(part: P): P {
  if (!part || typeof part !== "object") return part;
  // Preserve media asset instances so class methods on host objects survive.
  if (part.type === "media") return { ...part };
  if (part.type === "tool-call") {
    return { ...part, input: cloneValue(part.input) };
  }
  if (part.type === "tool-result") {
    return { ...part, result: cloneValue(part.result) };
  }
  return { ...part };
}

/** Deep-copies request messages so caller arrays stay untouched by edits. */
export function copyMessages(
  messages: readonly (OpenCodeMessage | SessionRequestMessage)[],
): OpenCodeMessage[] {
  return messages.map((message) => {
    if (message == null) return message as unknown as OpenCodeMessage;
    const msg = message as OpenCodeMessage;
    return {
      ...msg,
      content: Array.isArray(msg.content) ? msg.content.map(copyPart) : [],
      ...(msg.metadata ? { metadata: { ...msg.metadata } } : {}),
    } as OpenCodeMessage;
  });
}

/** Applies region edits to a copy; the input messages stay unchanged. */
export function applyEdits(
  messages: readonly (OpenCodeMessage | SessionRequestMessage)[],
  edits: RegionEdit[],
): OpenCodeMessage[] {
  const copies = copyMessages(messages);
  applyRegionEdits(history(copies).messages, edits);
  return copies;
}

function summaryMessage(text: string, id?: number): OpenCodeUserMessage {
  return {
    id: `zoo-fold-b${id ?? 0}`,
    role: "user",
    content: [{ type: "text", text }],
    metadata: { zooSynthetic: true },
  };
}

/** Materializes the render plan on a copy; summary rows become user entries. */
export function materialize(
  messages: readonly (OpenCodeMessage | SessionRequestMessage)[],
  plan: RenderEntry[],
): OpenCodeMessage[] {
  const copies = copyMessages(messages);
  applyLineInjections(history(copies).messages, plan);

  const out: OpenCodeMessage[] = [];
  for (const entry of plan) {
    out.push(
      entry.kind === "summary"
        ? summaryMessage(entry.text, entry.id)
        : copies[entry.ordinal],
    );
  }
  return out;
}
