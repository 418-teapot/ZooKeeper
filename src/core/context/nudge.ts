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

/** Raw nudge thresholds: counts or percentages, each with a token cap. */
export interface NudgeConfig {
  minContext: number | string;
  minContextCap: number;
  maxContext: number | string;
  maxContextCap: number;
  growthContext: number | string;
  growthContextCap: number;
}

/** Resolved thresholds in tokens. */
export interface NudgeThresholds {
  min: number;
  max: number;
  growthTokens: number;
}

/** Severity of a nudge. */
export type NudgeLevel = "gentle" | "urgent";

/** Reclaimable-token floor a proposed span must reach. */
export interface EligibilityConfig {
  thresholdTokens?: number;
}

/** Compressible span, in view refs, and the tokens it would reclaim. */
export interface NudgeEligibility {
  startRef: string;
  endRef: string;
  reclaimTokens: number;
}

/** Evaluation inputs: context limit, numbered view lines, protection. */
export interface NudgeInjectOptions extends EligibilityConfig {
  contextLimit: number;
  numbered: NumberedItem[];
  protection?: ProtectionMap;
}

/** Matches a percentage threshold such as `60%`. */
export const NUDGE_PERCENT_RE = /^(\d+(?:\.\d+)?)%$/;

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
 * Resolves configured thresholds against the context limit.
 *
 * Returns null when a value is malformed or the caps leave no usable band.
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

/** Nudge outcome: measured tokens, level, fire flag, and rendered text. */
export interface NudgeDecision {
  promptTokens: number;
  measuredTokens: number;
  anchor: number;
  thresholds: NudgeThresholds;
  level: NudgeLevel | null;
  fired: boolean;
  eligibility: NudgeEligibility | null;
  text: string | null;
}

/**
 * Adds reclaimed tokens to the pending credit; non-positive values are
 * ignored.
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

/** Prompt-side level after the pending credit; changes no state. */
export function readLevel(state: SessionState, measured: number): number {
  const credit = state.nudges?.pendingReclaimTokens ?? 0;
  if (credit <= 0) return measured;
  const anchored = state.nudges?.reclaimMeasurement;
  if (anchored !== undefined && anchored !== measured) return measured;
  return Math.max(0, measured - credit);
}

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
 * Decides whether to nudge and renders the text.
 *
 * Returns null when no config or no completed assistant usage exists.
 * Records the nudge anchor on the session state.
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

interface ViewLine {
  ref: string;
  start: number;
  end: number;
  reclaimTokens: number;
}

function viewLines(
  history: HostMessage[],
  numbered: NumberedItem[],
): ViewLine[] {
  const lines: ViewLine[] = [];
  for (const { n, item } of numbered) {
    const { start, end } = itemInterval(item);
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
 * Picks the largest unprotected compressible span above the threshold.
 *
 * Returns null when no span qualifies.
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
