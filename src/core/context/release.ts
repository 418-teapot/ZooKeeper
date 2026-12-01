import type { HostMessage, RegionEdit, TextRegion } from "./lens.js";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "./measure.js";
import { isProtectedOrdinal, type ProtectionMap } from "./protection-map.js";
import { contentFingerprint } from "./spanhash.js";
import type { Mark, SessionState } from "./state.js";

/** Sums the tokens of the marks that are not released yet. */
export function pendingTokens(state: SessionState): number {
  let sum = 0;
  for (const mark of state.marks.values()) {
    if (!mark.effective) sum += mark.contentTokens ?? 0;
  }
  return sum;
}

/** Sums the tokens of the marks that are released. */
export function reclaimedTokens(state: SessionState): number {
  let sum = 0;
  for (const mark of state.marks.values()) {
    if (mark.effective) sum += mark.contentTokens ?? 0;
  }
  return sum;
}

/** Pressure and bypass inputs that decide which marks release now. */
export interface ReleaseOptions {
  promptTokens: number;
  releasedPercent?: number;
  pendingViewChange: boolean;
  protection?: ProtectionMap;
  now?: number;
}

/** Marks released by one call, and whether a view change forced them. */
export interface ReleaseResult {
  releasedCount: number;
  releasedTokens: number;
  forced: boolean;
}

function placeholderFor(region: TextRegion): string {
  return region.kind === "tool-input"
    ? PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
    : PRUNED_TOOL_OUTPUT_REPLACEMENT;
}

function isWriteTarget(region: TextRegion, mark: Mark): boolean {
  const current = region.get();
  if (current === placeholderFor(region)) return true;
  if (mark.contentHash === undefined) return false;
  return contentFingerprint(current) === mark.contentHash;
}

interface ReleasePlan {
  forced: boolean;
  marks: Mark[];
}

function releasePlan(
  state: SessionState,
  options: ReleaseOptions,
): ReleasePlan | null {
  const protection = options.protection;
  if (protection === undefined) return null;
  if (
    !options.pendingViewChange &&
    !(options.promptTokens > 0 && options.releasedPercent !== undefined)
  ) {
    return null;
  }
  const marks: Mark[] = [];
  let eligibleTokens = 0;
  for (const mark of state.marks.values()) {
    if (mark.effective) continue;
    if (isProtectedOrdinal(protection, mark.anchorOrdinal)) continue;
    marks.push(mark);
    eligibleTokens += mark.contentTokens ?? 0;
  }
  if (eligibleTokens <= 0) return null;
  const batchThreshold =
    options.releasedPercent !== undefined
      ? (options.promptTokens * options.releasedPercent) / 100
      : 0;
  if (!options.pendingViewChange && eligibleTokens < batchThreshold) {
    return null;
  }
  return { forced: options.pendingViewChange, marks };
}

function editFor(messages: HostMessage[], mark: Mark): RegionEdit | undefined {
  if (mark.regionIndex === undefined) return undefined;
  const region = messages[mark.anchorOrdinal]?.regions?.[mark.regionIndex];
  if (!region || !isWriteTarget(region, mark)) return undefined;
  return {
    messageOrdinal: mark.anchorOrdinal,
    regionIndex: mark.regionIndex,
    text: placeholderFor(region),
  };
}

/** Edits that replace the marked regions with placeholders, released first. */
export function computeEdits(
  state: SessionState,
  messages: HostMessage[] | undefined | null,
  options: ReleaseOptions,
): RegionEdit[] {
  const protection = options.protection;
  if (protection === undefined) return [];
  if (!messages || messages.length === 0) return [];
  const edits: RegionEdit[] = [];

  for (const mark of state.marks.values()) {
    if (!mark.effective) continue;
    if (isProtectedOrdinal(protection, mark.anchorOrdinal)) continue;
    const edit = editFor(messages, mark);
    if (edit !== undefined) edits.push(edit);
  }

  const plan = releasePlan(state, options);
  if (plan === null) return edits;
  for (const mark of plan.marks) {
    const edit = editFor(messages, mark);
    if (edit !== undefined) edits.push(edit);
  }

  return edits;
}

/** Overlays the released marks on the messages without changing the input. */
export function materializeEffectiveMarks(
  messages: HostMessage[],
  state: SessionState,
  protection: ProtectionMap | undefined,
): HostMessage[] {
  if (protection === undefined) return messages;
  const result = messages.slice();
  const overlaid = new Map<number, HostMessage>();
  for (const mark of state.marks.values()) {
    if (!mark.effective || mark.regionIndex === undefined) continue;
    if (isProtectedOrdinal(protection, mark.anchorOrdinal)) continue;
    const message = messages[mark.anchorOrdinal];
    const region = message?.regions?.[mark.regionIndex];
    if (!message || !region) continue;
    if (!isWriteTarget(region, mark)) continue;
    const text = placeholderFor(region);
    let copy = overlaid.get(mark.anchorOrdinal);
    if (!copy) {
      copy = { ...message, regions: message.regions.slice() };
      overlaid.set(mark.anchorOrdinal, copy);
      result[mark.anchorOrdinal] = copy;
    }
    copy.regions[mark.regionIndex] = { kind: region.kind, get: () => text };
  }
  return overlaid.size === 0 ? messages : result;
}

/** Releases the selected marks and records the release timestamps. */
export function flipReleasedMarks(
  state: SessionState,
  options: ReleaseOptions,
): ReleaseResult {
  const plan = releasePlan(state, options);
  if (plan === null) {
    return { releasedCount: 0, releasedTokens: 0, forced: false };
  }
  const now = options.now ?? Date.now();
  let releasedCount = 0;
  let releasedTokens = 0;
  for (const mark of plan.marks) {
    mark.effective = true;
    mark.effectiveAt = now;
    mark.releasedAt = now;
    releasedCount++;
    releasedTokens += mark.contentTokens ?? 0;
  }
  return { releasedCount, releasedTokens, forced: plan.forced };
}
