import { createSequencer } from "../../core/sequencer.js";
import type { FetchCandidates, TodoStateStore } from "../../core/todo/store.js";
import { createTodoStore } from "../../core/todo/store.js";
import type { TodoPhase } from "../../core/todo/types.js";

/** Store of one session plus the call that unregisters it. */
export interface PiTodoSessionHandle {
  readonly store: TodoStateStore;
  dispose(): void;
}

/** Store per session; an unowned session reads through a scratch store. */
export interface PiTodoSessions extends TodoStateStore {
  own(sessionID: string): PiTodoSessionHandle;
  release(): void;
}

/** Builds the session map; `serialize` runs store writes one at a time. */
export function createPiTodoSessions(
  fetchCandidates: FetchCandidates,
): PiTodoSessions {
  const live = new Map<string, TodoStateStore>();
  const gate = createSequencer();

  return {
    own(sessionID) {
      const store = createTodoStore(fetchCandidates);
      live.set(sessionID, store);
      return {
        store,
        dispose() {
          if (live.get(sessionID) === store) live.delete(sessionID);
        },
      };
    },
    get(sessionID): Promise<TodoPhase[]> {
      const store = live.get(sessionID);
      if (store === undefined) {
        return createTodoStore(fetchCandidates).get(sessionID);
      }
      return store.get(sessionID);
    },
    set(sessionID, phases) {
      live.get(sessionID)?.set(sessionID, phases);
    },
    invalidate(sessionID) {
      live.get(sessionID)?.invalidate(sessionID);
    },
    serialize<T>(fn: () => Promise<T>): Promise<T> {
      return gate(fn);
    },
    release() {
      live.clear();
    },
  };
}
