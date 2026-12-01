import { canon } from "./canon.js";
import type { Projection } from "./lens.js";

const FNV_OFFSET_BASIS = 0x811c9dc5;

const FNV_PRIME = 0x01000193;

/** 32-bit FNV-1a hash of the UTF-8 bytes of the text. */
export function fnv1a(text: string): number {
  let hash = FNV_OFFSET_BASIS;
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i++) {
    hash = Math.imul(hash ^ bytes[i], FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/** Hex fingerprint of the text, used to detect content changes. */
export function contentFingerprint(text: string): string {
  return fnv1a(text).toString(16).padStart(8, "0");
}

function mixMessage(state: number, messageHash: number): number {
  let hash = state;
  hash = Math.imul(hash ^ ((messageHash >>> 24) & 0xff), FNV_PRIME) >>> 0;
  hash = Math.imul(hash ^ ((messageHash >>> 16) & 0xff), FNV_PRIME) >>> 0;
  hash = Math.imul(hash ^ ((messageHash >>> 8) & 0xff), FNV_PRIME) >>> 0;
  hash = Math.imul(hash ^ (messageHash & 0xff), FNV_PRIME) >>> 0;
  return hash >>> 0;
}

/** Hashes the canonical text of [start, end); throws on an invalid span. */
export function computeSpanHash(
  snapshot: Projection,
  start: number,
  end: number,
): string {
  const history = snapshot.messages;
  if (start < 0 || end > history.length || start >= end) {
    throw new RangeError(
      `invalid span [${start}, ${end}) for history of length ${history.length}`,
    );
  }
  let state = FNV_OFFSET_BASIS;
  for (let i = start; i < end; i++) {
    state = mixMessage(state, fnv1a(canon(snapshot, i)));
  }
  return state.toString(16).padStart(8, "0");
}

/** Message span with the hash stored when the block was created. */
export interface HashedSpan {
  start: number;
  end: number;
  spanHash: string;
}

/** Outcome of comparing a stored span hash with the current history. */
export type SpanCheckReason =
  | "match"
  | "out-of-bounds"
  | "empty-span"
  | "hash-mismatch";

/** Span check result with the stored hash, the current hash and the reason. */
export interface SpanCheck {
  valid: boolean;
  reason: SpanCheckReason;
  storedHash: string;
  currentHash: string | null;
  historyLength: number;
}

/** Compares the stored span hash with the current history. */
export function checkSpan(snapshot: Projection, block: HashedSpan): SpanCheck {
  const historyLength = snapshot.messages.length;
  const storedHash = block.spanHash;
  if (block.start < 0 || block.end > historyLength) {
    return {
      valid: false,
      reason: "out-of-bounds",
      storedHash,
      currentHash: null,
      historyLength,
    };
  }
  if (block.start >= block.end) {
    return {
      valid: false,
      reason: "empty-span",
      storedHash,
      currentHash: null,
      historyLength,
    };
  }
  const currentHash = computeSpanHash(snapshot, block.start, block.end);
  return {
    valid: currentHash === storedHash,
    reason: currentHash === storedHash ? "match" : "hash-mismatch",
    storedHash,
    currentHash,
    historyLength,
  };
}

/** Reports whether the stored span hash matches the current history. */
export function validateBlock(
  snapshot: Projection,
  block: HashedSpan,
): boolean {
  return checkSpan(snapshot, block).valid;
}
