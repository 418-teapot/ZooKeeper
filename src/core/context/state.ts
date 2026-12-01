import type { BlockSpan } from "./lens.js";
import { contentFingerprint, type HashedSpan } from "./spanhash.js";

/**
 * Longest stored mark content and recalled summary; longer text is
 * truncated.
 */
export const RECALL_MAX_CHARS = 16000;

/** Block lifecycle: active, consumed by a summary, or stale. */
export type BlockStatus = "active" | "consumed" | "stale";

/** Compressed history span with its summary and token counts. */
export interface Block extends BlockSpan, HashedSpan {
  status: BlockStatus;
  compressedTokens: number;
  summaryTokens: number;
  createdAt: number;
}

/** Marked region that waits for release, with the content to recall it. */
export interface Mark {
  anchorOrdinal: number;
  regionIndex?: number;
  content: string;
  contentHash?: string;
  contentTokens?: number;
  effective: boolean;
  markedAt: number;
  effectiveAt?: number;
  releasedAt?: number;
}

/** Nudge bookkeeping kept across rounds. */
export interface Nudges {
  lastNudgeTokens?: number;
  pendingReclaimTokens?: number;
  reclaimMeasurement?: number;
}

/** Persisted state of one session. */
export interface SessionState {
  blocks: Map<number, Block>;
  marks: Map<string, Mark>;
  nudges?: Nudges;
  nextBlockId?: number;
}

/** Key of a mark, derived from its anchor ordinal and region. */
export function markKey(anchorOrdinal: number, regionIndex?: number): string {
  return regionIndex === undefined
    ? `${anchorOrdinal}`
    : `${anchorOrdinal}:${regionIndex}`;
}

/** Next free block id, one above the highest stored id. */
export function deriveNextBlockId(blocks: ReadonlyMap<number, Block>): number {
  let max = 0;
  for (const id of blocks.keys()) {
    if (id > max) max = id;
  }
  return max + 1;
}

/** Reserves the next block id and advances it. */
export function allocateBlockId(state: SessionState): number {
  const migrated = deriveNextBlockId(state.blocks);
  const id = Math.max(state.nextBlockId ?? 0, migrated);
  state.nextBlockId = id + 1;
  return id;
}

/** Active block that overlaps [start, end), if any. */
export function findActiveOverlap(
  state: SessionState,
  start: number,
  end: number,
): { id: number; block: Block } | undefined {
  for (const [id, block] of state.blocks) {
    if (block.status !== "active") continue;
    if (Math.max(block.start, start) < Math.min(block.end, end)) {
      return { id, block };
    }
  }
  return undefined;
}

/** Id of the active block with exactly this span, if any. */
export function blockIdOf(
  state: SessionState,
  start: number,
  end: number,
): number | undefined {
  for (const [id, block] of state.blocks) {
    if (block.status !== "active") continue;
    if (block.start === start && block.end === end) return id;
  }
  return undefined;
}

/** Adds a pending mark; returns false when the region is already marked. */
export function addPendingMark(
  state: SessionState,
  ordinal: number,
  regionIndex: number | undefined,
  content: string,
  contentTokens: number,
  now: number,
): boolean {
  if (regionIndex === undefined) return false;
  const key = markKey(ordinal, regionIndex);
  if (state.marks.has(key)) return false;
  state.marks.set(key, {
    anchorOrdinal: ordinal,
    regionIndex,
    content: content.slice(0, RECALL_MAX_CHARS),
    contentHash: contentFingerprint(content),
    contentTokens,
    effective: false,
    markedAt: now,
  });
  return true;
}

/** Drops the pending marks of a compressed span and returns their tokens. */
export function clearConsumedBlockRange(
  state: SessionState,
  start: number,
  end: number,
): number {
  let swallowedTokens = 0;
  for (const [key, mark] of [...state.marks]) {
    if (mark.effective) continue;
    if (mark.anchorOrdinal >= start && mark.anchorOrdinal < end) {
      swallowedTokens += mark.contentTokens ?? 0;
      state.marks.delete(key);
    }
  }
  return swallowedTokens;
}

/** Marks active blocks as stale and returns how many changed. */
export function markStale(
  state: SessionState,
  blockIds: Iterable<number>,
): number {
  let changed = 0;
  for (const id of blockIds) {
    const block = state.blocks.get(id);
    if (block === undefined || block.status !== "active") continue;
    block.status = "stale";
    changed += 1;
  }
  return changed;
}
