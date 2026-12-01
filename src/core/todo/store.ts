import { createSequencer } from "../sequencer.js";
import { restoreFromHistory } from "./serialize.js";
import type { TodoPhase } from "./types.js";
import { clonePhases } from "./types.js";

/** Load persisted snapshot candidates, newest first. */
export type FetchCandidates = (
  sessionId: string,
) => Promise<readonly unknown[]>;

/** Per-session phase cache; `get` returns copies and failures give []. */
export interface TodoStateStore {
  get(sessionId: string): Promise<TodoPhase[]>;
  set(sessionId: string, phases: readonly TodoPhase[]): void;
  invalidate(sessionId: string): void;
  serialize<T>(fn: () => Promise<T>): Promise<T>;
}

/** Build a store that restores history on the first read. */
export function createTodoStore(
  fetchCandidates: FetchCandidates,
): TodoStateStore {
  const cache = new Map<string, TodoPhase[]>();
  const gate = createSequencer();

  return {
    async get(sessionId: string): Promise<TodoPhase[]> {
      const cached = cache.get(sessionId);
      if (cached) return clonePhases(cached);

      let candidates: readonly unknown[];
      try {
        candidates = await fetchCandidates(sessionId);
      } catch {
        return [];
      }
      const restored = restoreFromHistory(candidates);
      cache.set(sessionId, restored);
      return clonePhases(restored);
    },

    set(sessionId: string, phases: readonly TodoPhase[]): void {
      cache.set(sessionId, clonePhases(phases));
    },

    invalidate(sessionId: string): void {
      cache.delete(sessionId);
    },

    serialize<T>(fn: () => Promise<T>): Promise<T> {
      return gate(fn);
    },
  };
}
