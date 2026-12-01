import type { PiBoundaryResult } from "./types.js";

const TURN_BOUNDARY_ROLES: ReadonlySet<string> = new Set(["user", "custom"]);

function messageRole(message: unknown): string | undefined {
  if (message === null || typeof message !== "object") return undefined;
  const role = (message as { role?: unknown }).role;
  return typeof role === "string" ? role : undefined;
}

/** Messages after the last user or custom boundary; all of them when none. */
export function settledTurnMessages(messages: readonly unknown[]): unknown[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messageRole(messages[i]);
    if (role !== undefined && TURN_BOUNDARY_ROLES.has(role)) {
      return messages.slice(i + 1);
    }
  }
  return messages.slice();
}

/** Counts the tool call parts of the assistant messages given. */
export function countTurnToolCalls(messages: readonly unknown[]): number {
  let count = 0;
  for (const message of messages) {
    if (messageRole(message) !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part === null || typeof part !== "object") continue;
      const candidate = part as { type?: unknown; name?: unknown };
      if (candidate.type !== "toolCall" || typeof candidate.name !== "string") {
        continue;
      }
      count++;
    }
  }
  return count;
}

/** Outcome of an activity event; undefined when the event has none. */
export function readActivityOutcome(evt: unknown): string | undefined {
  const outcome = (evt as { outcome?: unknown } | undefined)?.outcome;
  return typeof outcome === "string" ? outcome : undefined;
}

/** Entries of a boundary result; a missing or invalid list reads as empty. */
export function boundaryEntries(
  evt: unknown,
): NonNullable<PiBoundaryResult["entries"]> {
  const entries = (evt as { entries?: unknown } | undefined)?.entries;
  return Array.isArray(entries)
    ? (entries as NonNullable<PiBoundaryResult["entries"]>)
    : [];
}

/** Model id of a context handler context; undefined when pi hides it. */
export function resolveContextModelId(ctx: unknown): string | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const model = (ctx as { model?: unknown }).model;
  if (!model || typeof model !== "object") return undefined;
  const id = (model as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}
