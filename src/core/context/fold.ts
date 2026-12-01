import type { Projection, ViewItem } from "./lens.js";
import { computeUnits } from "./lens.js";
import { validateBlock } from "./spanhash.js";
import type { Block, SessionState } from "./state.js";

/**
 * Why a block left the view: its span changed, or it no longer aligns with
 * a tool-call unit.
 */
export type FoldExpiryReason = "hash-invalid" | "boundary";

/** Block id that left the view and why. */
export interface FoldExpiry {
  id: number;
  reason: FoldExpiryReason;
}

/**
 * Folded view items, a change flag, and the blocks the caller must expire.
 *
 * A set change flag means the published view no longer matches the items.
 */
export interface FoldResult {
  items: ViewItem[];
  viewChanged: boolean;
  expired: FoldExpiry[];
}

/** Read-only: the caller must mark reported expiries stale and republish. */
export function fold(snapshot: Projection, state: SessionState): FoldResult {
  const expired: FoldExpiry[] = [];
  const candidates: Array<{ id: number; block: Block }> = [];
  let viewChanged = false;

  for (const [id, block] of state.blocks) {
    if (block.status !== "active") continue;
    if (!validateBlock(snapshot, block)) {
      viewChanged = true;
      expired.push({ id, reason: "hash-invalid" });
      continue;
    }
    candidates.push({ id, block });
  }
  candidates.sort((a, b) => a.block.start - b.block.start);

  const units = computeUnits(snapshot.invocations, snapshot.messages.length);
  const unitStarts = new Set<number>();
  const unitEnds = new Set<number>();
  for (const { start, end } of units) {
    unitStarts.add(start);
    unitEnds.add(end);
  }

  const items: ViewItem[] = [];
  const original = (unit: { start: number; end: number }): ViewItem => ({
    type: "original",
    start: unit.start,
    end: unit.end,
  });

  let unit = 0;
  for (const { id, block } of candidates) {
    if (!(unitStarts.has(block.start) && unitEnds.has(block.end))) {
      viewChanged = true;
      expired.push({ id, reason: "boundary" });
      continue;
    }
    while (unit < units.length && units[unit].start < block.start) {
      items.push(original(units[unit]));
      unit += 1;
    }
    if (unit === units.length || units[unit].start !== block.start) {
      viewChanged = true;
      expired.push({ id, reason: "boundary" });
      continue;
    }
    while (unit < units.length && units[unit].end <= block.end) unit += 1;
    items.push({ type: "summary", block });
  }
  while (unit < units.length) {
    items.push(original(units[unit]));
    unit += 1;
  }

  expired.sort((a, b) => a.id - b.id);
  return { items, viewChanged, expired };
}
