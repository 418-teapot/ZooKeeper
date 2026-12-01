import type { ContextPruningConfig } from "../config-types.js";
import type { HostMessage } from "./lens.js";
import { estimateMessageHeuristic } from "./measure.js";

/** Ordinals that producers must not touch: active window and user messages. */
export interface ProtectionMap {
  readonly activeStart: number;
  readonly messageCount: number;
  readonly instructions: readonly number[];
}

function messageCountBoundary(history: HostMessage[], n: number): number {
  if (n <= 0) return history.length;
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].hidden) continue;
    count += 1;
    if (count >= n) return i;
  }
  return 0;
}

function tokenCountBoundary(
  history: HostMessage[],
  activeTokens: number,
): number {
  if (activeTokens <= 0 || history.length === 0) return history.length;
  let accumulated = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].hidden) continue;
    accumulated += estimateMessageHeuristic(history[i]);
    if (accumulated >= activeTokens) return i;
  }
  return 0;
}

function activeStartOrdinal(
  history: HostMessage[],
  activeMessages: number,
  activeTokens: number,
): number {
  return Math.min(
    messageCountBoundary(history, activeMessages),
    tokenCountBoundary(history, activeTokens),
  );
}

/** Returns a copy that later changes cannot reach. */
export function freezeProtectionMap(map: ProtectionMap): ProtectionMap {
  return Object.freeze({
    activeStart: map.activeStart,
    messageCount: map.messageCount,
    instructions: Object.freeze([...map.instructions]),
  });
}

/** Builds the map, keeping the trailing active window intact. */
export function buildProtectionMap(
  history: HostMessage[],
  activeMessages: number,
  activeTokens: number,
): ProtectionMap {
  const instructions: number[] = [];
  for (let i = 0; i < history.length; i++) {
    const message = history[i];
    if (message.role === "user" && !message.hidden) instructions.push(i);
  }
  return freezeProtectionMap({
    activeStart: activeStartOrdinal(history, activeMessages, activeTokens),
    messageCount: history.length,
    instructions,
  });
}

/** Builds the map from config; returns undefined when a bound is unset. */
export function configuredProtectionMap(
  history: HostMessage[],
  config: ContextPruningConfig,
): ProtectionMap | undefined {
  const activeMessages = config.activeMessages;
  const activeTokens = config.activeTokens;
  if (activeMessages === undefined || activeTokens === undefined) {
    return undefined;
  }
  return buildProtectionMap(history, activeMessages, activeTokens);
}

/** Reports whether the ordinal is in the active window or is a user message. */
export function isProtectedOrdinal(
  map: ProtectionMap,
  ordinal: number,
): boolean {
  if (ordinal < 0 || ordinal >= map.messageCount) return false;
  if (ordinal >= map.activeStart) return true;
  return map.instructions.includes(ordinal);
}

/** Reports whether any ordinal in [start, end) is protected. */
export function isProtectedRange(
  map: ProtectionMap,
  start: number,
  end: number,
): boolean {
  if (end > map.activeStart) return true;
  for (const ordinal of map.instructions) {
    if (ordinal < start) continue;
    if (ordinal >= end) break;
    return true;
  }
  return false;
}
