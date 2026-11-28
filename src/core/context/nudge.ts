/**
 * Context-nudge decision and injection over the host-agnostic lens.
 *
 * The nudge subsystem decides WHEN a context-pressure reminder should be
 * injected (threshold resolution + single-anchor watermark evaluation)
 * and WHAT payload to attach (compressible-window refs + reclaim
 * estimate, rendered through the shared templates in `prompts.ts`).
 *
 * Threshold resolution and the watermark math operate over host-agnostic
 * inputs; the token level comes from the API usage carried by the last
 * completed assistant message, while the eligibility window is measured
 * over the FOLDED, numbered view — the same `mN` address space the model
 * is shown.
 *
 * **Denominator semantics:** the level comparison uses the *prompt-side
 * total* of the last completed assistant message — `input + cacheRead +
 * cacheWrite` — fed into `evaluateNudge` and computed by the shared
 * `promptSideTokens` helper in `measure.ts`.  `MessageMeasure.exact`
 * is NOT used here: it also sums `output` and `reasoning`, which nudge
 * evaluation deliberately excludes, so using it would shift every
 * trigger boundary.
 *
 * **Single-anchor watermark:** all persisted state is one number
 * (`state.nudges.lastNudgeTokens`).  On each evaluation
 * `anchor = min(last ?? tokens, tokens)` ratchets the anchor down
 * whenever context shrinks (after compression) and holds it flat while
 * context is frozen — no special branches for either case.  A nudge
 * fires only when the token level is past the `min`/`max` band AND the
 * distance from the anchor has grown past the per-level interval
 * (`growthTokens` for gentle, `floor(growthTokens / 2)` for urgent).
 * The first evaluation of a session only establishes the baseline
 * (delta is 0, so it never fires) — existing sessions start silent.
 * `evaluateNudge` persists the anchor on EVERY call (even when nothing
 * fires), so the ratchet keeps following context downward between
 * triggers; a nudge message is injected only when a level fires AND an
 * eligible compressible window exists.
 *
 * **Measured level:** the API measurement of the water level lags the
 * view — the usage of the last completed assistant describes the prompt
 * that call was billed for, so a compression that happens later in the
 * same round is invisible to it until the NEXT call is billed.  A
 * compression therefore books its reclaim (`creditReclaim`), and the
 * booked amount discounts the measured total until a different
 * measurement arrives; a fresh measurement is taken from the already
 * shrunk view, so the discount is consumed rather than applied again.
 *
 * **Window coordinates:** the compressible window, its refs and its
 * reclaim estimate all live in the numbered view, never in raw transcript
 * ordinals — a folded interval still holds its original text in the raw
 * transcript, so measuring there would advertise tokens the view no
 * longer shows.  Only the protection map stays in ordinal space,
 * because that is the space the `compress` gates are defined in; it is
 * translated to view lines by requiring a line to stay entirely free of
 * instructions and the active tail.
 * Lines folded into a summary contribute no reclaim (their tokens are
 * already spent), which keeps the estimate at what a new compression
 * could still free.
 *
 * @module
 */

import { CONTEXT_NUDGE_LEVELS, CONTEXT_NUDGE_TEMPLATE } from "../prompts.js";
import type { HostMessage } from "./lens.js";
import {
  estimateMessageHeuristic,
  findLastCompletedAssistant,
  promptSideTokens,
} from "./measure.js";
import { isProtectedRange, type ProtectionMap } from "./protection-map.js";
import type { SessionState } from "./state.js";
import type { NumberedItem } from "./view-refs.js";
import { itemInterval } from "./view-refs.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Raw nudge configuration (what the caller reads from config.toml).
 *
 * Each threshold accepts either an absolute token count or a percentage
 * string (`"60%"` → `round(percent × contextLimit)`).  Caps bound the
 * resolved thresholds via `min(cap, value)`.
 */
export interface NudgeConfig {
  /** Gentle-band entry threshold (absolute tokens or `"NN%"`). */
  minContext: number | string;
  /** Upper bound for `minContext` after percentage resolution. */
  minContextCap: number;
  /** Urgent-band entry threshold (absolute tokens or `"NN%"`). */
  maxContext: number | string;
  /** Upper bound for `maxContext` after percentage resolution. */
  maxContextCap: number;
  /** Gentle re-nudge interval (absolute tokens or `"NN%"`). */
  growthContext: number | string;
  /** Upper bound for `growthContext` after percentage resolution. */
  growthContextCap: number;
}

/**
 * Resolved nudge thresholds for the current context window.
 */
export interface NudgeThresholds {
  /** Gentle band entry: tokens >= min → `"gentle"` level. */
  min: number;
  /** Urgent band entry: tokens >= max → `"urgent"` level. */
  max: number;
  /** Gentle re-nudge interval; urgent uses `floor(growthTokens / 2)`. */
  growthTokens: number;
}

/**
 * Nudge level exposed by the evaluation; drives the text copy slots.
 */
export type NudgeLevel = "gentle" | "urgent";

/**
 * Configuration for the compressible-work computation.
 *
 * The window the nudge advertises is exactly a maximal work segment the
 * compress path accepts, so it shares the round's protection map and
 * the same phantom threshold as the compression gates.
 */
export interface EligibilityConfig {
  /** Minimum estimated tokens a window must carry to bypass the phantom gate. */
  thresholdTokens?: number;
}

/**
 * Eligibility payload for a nudge message.
 *
 * `startRef` / `endRef` address one maximal compressible work segment in
 * per-round view lines: no user instruction and no active-tail line lies
 * inside it.  Both refs are INCLUSIVE window bounds; the model picks its
 * own contiguous sub-range inside them.  `reclaimTokens` estimates what
 * compressing the whole segment would free, counting only the content
 * the view still shows in full.
 */
export interface NudgeEligibility {
  /** Ref of the first view line of the window (inclusive). */
  startRef: string;
  /** Ref of the last view line of the window (inclusive). */
  endRef: string;
  /** Estimated tokens a compression of the whole window would free. */
  reclaimTokens: number;
}

/**
 * Context inputs for one nudge evaluation.
 *
 * Bundles the model context window (percentage resolution + header
 * percent) with this round's protection map and numbered view.
 */
export interface NudgeInjectOptions extends EligibilityConfig {
  /** The current model context window (tokens). */
  contextLimit: number;
  /** This round's numbered folded view — the `mN` address space the model
   * holds, and the coordinate system the window is measured in. */
  numbered: NumberedItem[];
  /** This round's protection map; absent when the config defines none. */
  protection?: ProtectionMap;
}

// ---------------------------------------------------------------------------
// Threshold resolution
// ---------------------------------------------------------------------------

/**
 * Matches a percentage string: one optional decimal fraction + one `%`.
 */
export const NUDGE_PERCENT_RE = /^(\d+(?:\.\d+)?)%$/;

/**
 * Resolve a raw threshold value (absolute number or percentage string).
 *
 * Percentage strings multiply the context limit and round to an integer.
 * Returns `null` for wrong types, malformed percentages, and non-finite
 * results (a non-finite context limit would otherwise leak through).
 *
 * @param raw - The raw config value.
 * @param contextLimit - The current model context window (tokens).
 * @returns The resolved value, or `null`.
 */
function resolveRawValue(
  raw: number | string,
  contextLimit: number,
): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return raw;
  }
  if (typeof raw === "string") {
    const match = NUDGE_PERCENT_RE.exec(raw);
    if (!match) return null;
    const percent = Number(match[1]);
    if (!Number.isFinite(percent)) return null;
    const value = Math.round((percent / 100) * contextLimit);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

/**
 * Resolve raw nudge configuration into thresholds for a context window.
 *
 * For each of `minContext` / `maxContext` / `growthContext`: absolute
 * values pass through, percentage strings resolve against `contextLimit`,
 * then the result is clamped via `min(cap, value)` with the matching cap.
 *
 * Returns `null` on ANY invalid input — wrong type, malformed percentage
 * string, non-finite caps, non-positive resolved values, or `min >= max`
 * after resolution.  The caller treats `null` as "nudge subsystem disabled"
 * and skips evaluation entirely.
 *
 * @param config - Raw nudge configuration.
 * @param contextLimit - The current model context window (tokens).
 * @returns Resolved thresholds, or `null`.
 */
export function resolveThresholds(
  config: NudgeConfig,
  contextLimit: number,
): NudgeThresholds | null {
  if (
    !Number.isFinite(config.minContextCap) ||
    !Number.isFinite(config.maxContextCap) ||
    !Number.isFinite(config.growthContextCap)
  ) {
    return null;
  }
  const min = resolveRawValue(config.minContext, contextLimit);
  const max = resolveRawValue(config.maxContext, contextLimit);
  const growth = resolveRawValue(config.growthContext, contextLimit);
  if (min === null || max === null || growth === null) return null;

  const minResolved = Math.min(config.minContextCap, min);
  const maxResolved = Math.min(config.maxContextCap, max);
  const growthResolved = Math.min(config.growthContextCap, growth);
  if (minResolved <= 0 || maxResolved <= 0 || growthResolved <= 0) {
    return null;
  }
  if (minResolved >= maxResolved) return null;
  return { min: minResolved, max: maxResolved, growthTokens: growthResolved };
}

// ---------------------------------------------------------------------------
// Watermark evaluation + injection
// ---------------------------------------------------------------------------

/**
 * Structured outcome of one nudge evaluation.
 *
 * Every field is a post-write snapshot: `measureLevel`'s reclaim
 * bookkeeping and the anchor persistence have already happened when
 * this object is returned.  `text` is non-null if and only if the
 * decision fired AND an eligible compressible window exists — the only
 * case where a reminder is injected.
 */
export interface NudgeDecision {
  /** The water level: measured prompt-side total with the booked
   * reclaim discounted off it. */
  promptTokens: number;
  /** The raw prompt-side total of the last completed assistant. */
  measuredTokens: number;
  /** The anchor persisted by this evaluation (post-write snapshot). */
  anchor: number;
  /** The thresholds the level was compared against. */
  thresholds: NudgeThresholds;
  /** The band the level sits in, or null below the gentle threshold. */
  level: NudgeLevel | null;
  /** Whether the growth interval past the anchor was crossed. */
  fired: boolean;
  /** The eligible compressible window, or null (no eligible window). */
  eligibility: NudgeEligibility | null;
  /** The reminder text; non-null iff `fired && eligibility !== null`. */
  text: string | null;
}

/**
 * Book a compression's reclaim against the water level.
 *
 * The reclaim is a one-shot discount on the measured prompt-side total:
 * the usage figures the nudge measures are written by the API call that
 * preceded the compression, so without this booking the level keeps
 * counting tokens the view no longer shows.
 *
 * Repeated compressions of the same stale measurement accumulate — each
 * booked amount is real content removed from the view.
 *
 * @param state - The session state (mutated).
 * @param reclaimTokens - Tokens the compression took out of the view.
 */
export function creditReclaim(
  state: SessionState,
  reclaimTokens: number,
): void {
  if (!Number.isFinite(reclaimTokens) || reclaimTokens <= 0) return;
  const nudges = { ...(state.nudges ?? {}) };
  nudges.pendingReclaimTokens =
    (nudges.pendingReclaimTokens ?? 0) + Math.round(reclaimTokens);
  state.nudges = nudges;
}

/**
 * Clear the booked reclaim.
 *
 * Drops the discount and the measurement it was anchored to, so the next
 * evaluation reads the measurement at face value.
 *
 * @param state - The session state (mutated).
 */
function consumeReclaimCredit(state: SessionState): void {
  if (
    state.nudges?.pendingReclaimTokens === undefined &&
    state.nudges?.reclaimMeasurement === undefined
  ) {
    return;
  }
  const nudges = { ...(state.nudges ?? {}) };
  delete nudges.pendingReclaimTokens;
  delete nudges.reclaimMeasurement;
  state.nudges = nudges;
}

/**
 * The measured prompt-side total after the booked reclaim, if any.
 *
 * The discount is anchored to the measurement it was granted against
 * (`state.nudges.reclaimMeasurement`): while the measurement is that
 * same value the compression is not billed yet and the discount applies;
 * any other measurement comes from a view the compression already shrank,
 * so the discount is consumed here and the value is reported as measured
 * (the same tokens are never subtracted twice).
 *
 * Unlike `measureLevel` this never writes state, so a caller reporting
 * the level (logs, transient UI) can read the number the decision used.
 *
 * @param state - The session state.
 * @param measured - The raw prompt-side total of the last completed
 *   assistant message.
 * @returns The water level in tokens.
 */
export function readLevel(state: SessionState, measured: number): number {
  const credit = state.nudges?.pendingReclaimTokens ?? 0;
  if (credit <= 0) return measured;
  const anchored = state.nudges?.reclaimMeasurement;
  if (anchored !== undefined && anchored !== measured) return measured;
  return Math.max(0, measured - credit);
}

/**
 * Read the water level for this evaluation and persist the credit state.
 *
 * Same value as `readLevel`, plus it records the measurement a live
 * discount is anchored to and clears a discount a newer measurement has
 * already absorbed.
 *
 * @param state - The session state (mutated).
 * @param measured - The raw prompt-side total.
 * @returns The water level in tokens.
 */
function measureLevel(state: SessionState, measured: number): number {
  const credit = state.nudges?.pendingReclaimTokens ?? 0;
  if (credit <= 0) {
    consumeReclaimCredit(state);
    return measured;
  }
  const anchored = state.nudges?.reclaimMeasurement;
  if (anchored !== undefined && anchored !== measured) {
    consumeReclaimCredit(state);
    return measured;
  }
  if (anchored === undefined) {
    state.nudges = {
      ...(state.nudges ?? {}),
      reclaimMeasurement: measured,
    };
  }
  return Math.max(0, measured - credit);
}

/**
 * Render the nudge text for a fired level from the shared templates.
 *
 * Fills the copy slots of `CONTEXT_NUDGE_TEMPLATE` from
 * `CONTEXT_NUDGE_LEVELS` with the current token level, the header
 * percent, and the eligible window refs.
 *
 * @param level - The fired level.
 * @param promptTokens - The prompt-side token total (header tokens).
 * @param contextLimit - The model context window (percent + limit).
 * @param eligibility - The eligible compressible window.
 * @returns The assembled reminder text.
 */
function renderNudgeText(
  level: NudgeLevel,
  promptTokens: number,
  contextLimit: number,
  eligibility: NudgeEligibility,
): string {
  const copy = CONTEXT_NUDGE_LEVELS[level];
  const percent = Math.round((promptTokens / contextLimit) * 100);
  return CONTEXT_NUDGE_TEMPLATE.replaceAll("{HEADER}", copy.header)
    .replaceAll("{tokens}", String(promptTokens))
    .replaceAll("{percent}", `${percent}%`)
    .replaceAll("{limit}", String(contextLimit))
    .replaceAll("{startRef}", eligibility.startRef)
    .replaceAll("{endRef}", eligibility.endRef)
    .replaceAll("{reclaim}", String(eligibility.reclaimTokens))
    .replaceAll("{ACTION}", copy.action)
    .replaceAll("{TEACHING}", copy.teaching)
    .replaceAll("{EQUATION}", copy.equation);
}

/**
 * Evaluate the nudge decision for one prompt snapshot.
 *
 * The full decision flow, driven by the single-anchor watermark:
 *
 * 1. An absent or invalid `config` (thresholds fail to resolve) disables
 *    the subsystem — nothing runs and the watermark is untouched; the
 *    same holds when no completed assistant message exists (no real
 *    token level to measure).  These are the only null returns.
 * 2. The token level is the measured prompt-side total with the booked
 *    reclaim discounted off it (see `measureLevel`).  `anchor = min(last
 *    ?? tokens, tokens)` ratchets downward; the level is `"urgent"`
 *    at/above `max`, `"gentle"` at/above `min`, else null.
 * 3. A trigger fires when a level is set AND the distance from the anchor
 *    has grown past the level's interval (`growthTokens` gentle,
 *    `floor(growthTokens / 2)` urgent); on trigger the anchor moves to
 *    the current tokens, otherwise it stays at `anchor`.
 * 4. The anchor is persisted on EVERY evaluation (the ratchet follows
 *    context downward between triggers), a no-op when unchanged.
 * 5. When a level fires AND an eligible compressible window exists, the
 *    reminder text is assembled from the shared templates;
 *    `decision.text` stays null otherwise (the anchor was still
 *    persisted).
 *
 * The reclaim bookkeeping (`measureLevel`) and the anchor persistence
 * happen inside this function; the returned decision is a post-write
 * snapshot.
 *
 * @param state - The session state; `state.nudges` carries the watermark
 *   and the reclaim booking, both read and persisted here.
 * @param messages - The transcript — the raw view the usage figures and
 *   the protection boundaries are read from.
 * @param config - Raw nudge configuration; `undefined` disables.
 * @param options - Context window, protection inputs, and this round's
 *   numbered view (the window's coordinate system).
 * @returns The structured decision, or null when the subsystem is
 *   disabled or no completed assistant exists (watermark untouched).
 */
export function evaluateNudge(
  state: SessionState,
  messages: HostMessage[],
  config: NudgeConfig | undefined,
  options: NudgeInjectOptions,
): NudgeDecision | null {
  if (config === undefined) return null;
  const thresholds = resolveThresholds(config, options.contextLimit);
  if (thresholds === null) return null;

  const { index } = findLastCompletedAssistant(messages);
  if (index < 0) return null;

  const measuredTokens = promptSideTokens(messages);
  const promptTokens = measureLevel(state, measuredTokens);
  const anchor = Math.min(
    state.nudges?.lastNudgeTokens ?? promptTokens,
    promptTokens,
  );
  const level: NudgeLevel | null =
    promptTokens >= thresholds.max
      ? "urgent"
      : promptTokens >= thresholds.min
        ? "gentle"
        : null;
  let newAnchor = anchor;
  let fired = false;
  if (level !== null) {
    const interval =
      level === "urgent"
        ? Math.floor(thresholds.growthTokens / 2)
        : thresholds.growthTokens;
    if (promptTokens - anchor >= interval) {
      newAnchor = promptTokens;
      fired = true;
    }
  }

  // Persist the anchor on EVERY evaluation; a no-op when unchanged.
  const prevAnchor = state.nudges?.lastNudgeTokens;
  if (prevAnchor !== newAnchor) {
    state.nudges = { ...(state.nudges ?? {}), lastNudgeTokens: newAnchor };
  }

  if (!fired || level === null) {
    return {
      promptTokens,
      measuredTokens,
      anchor: newAnchor,
      thresholds,
      level,
      fired,
      eligibility: null,
      text: null,
    };
  }

  const eligibility = computeEligibility(
    options.protection,
    messages,
    options.numbered,
    options,
  );
  if (eligibility === null) {
    return {
      promptTokens,
      measuredTokens,
      anchor: newAnchor,
      thresholds,
      level,
      fired,
      eligibility: null,
      text: null,
    };
  }

  return {
    promptTokens,
    measuredTokens,
    anchor: newAnchor,
    thresholds,
    level,
    fired,
    eligibility,
    text: renderNudgeText(
      level,
      promptTokens,
      options.contextLimit,
      eligibility,
    ),
  };
}

// ---------------------------------------------------------------------------
// Eligibility payload
// ---------------------------------------------------------------------------

/**
 * What one view line contributes to a compressible window.
 *
 * A line addresses either a single transcript message or a whole folded
 * block, so it carries the ordinal interval it stands for (the same
 * mapping `resolveEndpoint` uses) plus the tokens a new compression of
 * that line could still free.
 */
interface ViewLine {
  /** The line's per-round ref (`mN`) — the address the model writes. */
  ref: string;
  /** First transcript ordinal the line covers (inclusive). */
  start: number;
  /** Last transcript ordinal the line covers (exclusive). */
  end: number;
  /** Tokens a compression of this line frees (0 once it is folded). */
  reclaimTokens: number;
}

/**
 * Project the numbered view into the lines the window is measured over.
 *
 * Numbering is dense over the visible view, so every line holds a ref
 * (hidden messages carry none and are absent here) and the lines are in
 * ascending ordinal order.  A summary line is already folded: its text
 * is what a compression of that interval would have to keep, so it
 * frees nothing new and is counted as zero reclaim.
 *
 * @param history - The transcript the view was folded from.
 * @param numbered - This round's numbered folded view.
 * @returns One entry per view line, in view order.
 */
function viewLines(
  history: HostMessage[],
  numbered: NumberedItem[],
): ViewLine[] {
  const lines: ViewLine[] = [];
  for (const { n, item } of numbered) {
    const { start, end } = itemInterval(item);
    // An original item covers a whole unit; a multi-message unit (a tool
    // call and its result on hosts that split them) frees the sum of its
    // messages, not just the first one.  A summary item is already
    // folded and frees nothing new.
    let reclaimTokens = 0;
    if (item.type === "original") {
      for (let ordinal = start; ordinal < end; ordinal++) {
        reclaimTokens += estimateMessageHeuristic(history[ordinal]);
      }
    }
    lines.push({ ref: `m${n}`, start, end, reclaimTokens });
  }
  return lines;
}

/**
 * Compute the eligibility payload for a nudge message.
 *
 * The window is one MAXIMAL compressible work segment measured over this
 * round's numbered view — a run of adjacent view lines with no user
 * instruction and no active-tail content inside it.  Instructions and
 * the active tail both cut the segments, so the advertised range can
 * never be one the `compress` tool rejects for reaching into protection.
 *
 * `reclaimTokens` sums the not-yet-folded content of the segment: an
 * already folded summary contributes nothing, so repeated compressions
 * never re-bill the same tokens.  The segment that frees the MOST tokens
 * among those reaching `thresholdTokens` is returned; a tie goes to the
 * later segment in view order, which sits closer to the active tail.
 *
 * Returns `null` when the protection map or the phantom threshold is
 * unconfigured, no segment exists, or no segment reaches the threshold
 * (a compress there would be rejected as a no-op).
 *
 * @param protection - This round's protection map; absent when the
 *   config defines none.
 * @param history - The transcript the view was folded from.
 * @param numbered - This round's numbered folded view.
 * @param config - The phantom threshold.
 * @returns The eligibility payload, or `null`.
 */
export function computeEligibility(
  protection: ProtectionMap | undefined,
  history: HostMessage[],
  numbered: NumberedItem[],
  config: EligibilityConfig,
): NudgeEligibility | null {
  if (protection === undefined || config.thresholdTokens === undefined) {
    return null;
  }
  const lines = viewLines(history, numbered);

  // A protected line cuts the work: instructions and the active tail
  // each split the view into maximal compressible segments.
  const segments: ViewLine[][] = [];
  let current: ViewLine[] = [];
  for (const line of lines) {
    if (isProtectedRange(protection, line.start, line.end)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) segments.push(current);

  // Advertise the segment that pays back the most.  A segment of folded
  // content only frees nothing new; one below the phantom threshold would
  // be rejected as a no-op.  Between two equally profitable segments the
  // later one wins, because it sits closer to the active tail.
  let best: NudgeEligibility | null = null;
  for (const segment of segments) {
    let reclaimTokens = 0;
    for (const line of segment) reclaimTokens += line.reclaimTokens;
    if (reclaimTokens <= 0) continue;
    if (reclaimTokens < config.thresholdTokens) continue;
    if (best !== null && reclaimTokens < best.reclaimTokens) continue;
    best = {
      startRef: segment[0].ref,
      endRef: segment[segment.length - 1].ref,
      reclaimTokens,
    };
  }
  return best;
}
