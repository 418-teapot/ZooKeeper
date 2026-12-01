import type {
  HostAdapter,
  Projection,
  RegionEdit,
  RenderEntry,
} from "../../core/context/lens.js";
import { history } from "./history.js";
import { applyEdits, copyEntries, materialize } from "./render.js";
import type { ContextMessageEntry } from "./types.js";

/** Builds the OpenCode host adapter; edits return a copied conversation. */
export function createV1Adapter(): HostAdapter<unknown> {
  return {
    history(conversation: unknown): Projection {
      return history(conversation as ContextMessageEntry[] | null | undefined);
    },
    applyEdits(conversation: unknown, edits: RegionEdit[]): unknown {
      const entries = copyEntries(conversation as ContextMessageEntry[]);
      applyEdits(entries, edits);
      return entries;
    },
    materialize(conversation: unknown, plan: RenderEntry[]): unknown {
      return materialize(
        copyEntries(conversation as ContextMessageEntry[]),
        plan,
      );
    },
    appendUserMessage(
      conversation: unknown,
      id: string,
      sessionId: string,
      text: string,
    ): unknown {
      return [
        ...(conversation as ContextMessageEntry[]),
        {
          info: { id, role: "user", sessionID: sessionId },
          parts: [{ type: "text", text }],
        },
      ];
    },
  };
}
