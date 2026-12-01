import type { HostMessage, RenderEntry, ViewItem } from "./lens.js";
import { blockIdOf, type SessionState } from "./state.js";
import { formatSummaryText, type NumberedItem } from "./view-refs.js";
import { injectLinePrefix, pickInjectableRegion } from "./writable-regions.js";

export type { RenderEntry };

/** Render entries of a view item; a summary renders as one entry. */
export function planEntryCount(item: ViewItem): number {
  return item.type === "summary" ? 1 : item.end - item.start;
}

/** Orders the render entries of a round and assigns the line of each item. */
export function planViewRender(
  lens: HostMessage[],
  items: ViewItem[],
  numbered: NumberedItem[],
  state: SessionState,
): RenderEntry[] {
  const lineByItem = new Map<ViewItem, number>();
  for (const { n, item } of numbered) {
    lineByItem.set(item, n);
  }

  const plan: RenderEntry[] = [];
  for (const item of items) {
    const line = lineByItem.get(item);
    if (item.type === "summary") {
      const id = blockIdOf(state, item.block.start, item.block.end);
      plan.push({
        kind: "summary",
        text: formatSummaryText({ ...item.block, id }, line),
        ...(id !== undefined ? { id } : {}),
      });
      continue;
    }
    let linePlaced = false;
    for (let ordinal = item.start; ordinal < item.end; ordinal++) {
      const msg = lens[ordinal];
      const injectable =
        !linePlaced &&
        line !== undefined &&
        msg !== undefined &&
        pickInjectableRegion(msg) !== undefined;
      if (injectable) linePlaced = true;
      plan.push(
        injectable
          ? { kind: "source", ordinal, line }
          : { kind: "source", ordinal },
      );
    }
  }
  return plan;
}

/** Injects the planned line refs into the source messages in place. */
export function applyLineInjections(
  lens: HostMessage[],
  plan: RenderEntry[],
): void {
  for (const entry of plan) {
    if (entry.kind !== "source" || entry.line === undefined) continue;
    const msg = lens[entry.ordinal];
    if (msg === undefined) continue;
    injectLinePrefix(msg, entry.line);
  }
}
