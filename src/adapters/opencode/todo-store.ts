import { serializeSnapshot } from "../../core/todo/serialize.js";
import {
  type TodoSource,
  todoSourceFromStore,
} from "../../core/todo/source.js";
import { createTodoStore, type TodoStateStore } from "../../core/todo/store.js";
import type { TodoPhase } from "../../core/todo/types.js";
import { log } from "../../utils/logger.js";

/** Persistent key-value storage surface provided by OpenCode `ctx.storage`. */
export interface OpenCodeStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove?(key: string): Promise<void>;
}

/** Todo state store with `remove` and `flush` for persisted session keys. */
export interface OpenCodeTodoStore extends TodoStateStore {
  remove(sessionId: string): Promise<void>;
  flush(): Promise<void>;
}

function storageKey(sessionId: string): string {
  return `todo/${sessionId}`;
}

/**
 * Builds a persistent OpenCode todo store backed by `ctx.storage`.
 * Reads restore via `restoreFromHistory`; writes update memory immediately
 * and persist snapshots sequentially without throwing on storage failures.
 */
export function createOpenCodeTodoStore(
  storage: OpenCodeStorage,
): OpenCodeTodoStore {
  const pendingBySession = new Map<string, Promise<void>>();

  const inner = createTodoStore(async (sessionId) => {
    try {
      const stored = await storage.get(storageKey(sessionId));
      if (stored === undefined || stored === null) return [];
      return Array.isArray(stored) ? stored : [stored];
    } catch (err) {
      log.warn({
        hook: "opencode-todo",
        event: "todo_load_failed",
        sessionId,
        error: String(err),
      });
      return [];
    }
  });

  function enqueueSessionOp(
    sessionId: string,
    errorEvent: string,
    op: () => Promise<void>,
  ): Promise<void> {
    const previous = pendingBySession.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(op)
      .catch((err) => {
        log.warn({
          hook: "opencode-todo",
          event: errorEvent,
          sessionId,
          error: String(err),
        });
      })
      .finally(() => {
        if (pendingBySession.get(sessionId) === next) {
          pendingBySession.delete(sessionId);
        }
      });
    pendingBySession.set(sessionId, next);
    return next;
  }

  function enqueuePersist(sessionId: string, phases: readonly TodoPhase[]) {
    const snapshot = serializeSnapshot("init", phases);
    void enqueueSessionOp(sessionId, "todo_persist_failed", () =>
      storage.set(storageKey(sessionId), snapshot),
    );
  }

  return {
    get(sessionId) {
      return inner.get(sessionId);
    },

    set(sessionId, phases) {
      inner.set(sessionId, phases);
      enqueuePersist(sessionId, phases);
    },

    invalidate(sessionId) {
      inner.invalidate(sessionId);
    },

    remove(sessionId) {
      inner.invalidate(sessionId);
      const removeFn = storage.remove;
      if (typeof removeFn !== "function") {
        return pendingBySession.get(sessionId) ?? Promise.resolve();
      }
      return enqueueSessionOp(sessionId, "todo_remove_failed", () =>
        removeFn.call(storage, storageKey(sessionId)),
      );
    },

    serialize(fn) {
      return inner.serialize(fn);
    },

    async flush() {
      await Promise.all([...pendingBySession.values()]);
    },
  };
}

/** Adapts an OpenCode todo store to the `TodoSource` reader contract. */
export function createOpenCodeTodoSource(
  store: Pick<TodoStateStore, "get">,
): TodoSource {
  return todoSourceFromStore(store);
}
