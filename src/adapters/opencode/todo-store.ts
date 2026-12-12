import {
  restoreFromHistory,
  serializeSnapshot,
} from "../../core/todo/serialize.js";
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
  remove(key: string): Promise<void>;
}

/** Optional callbacks for an OpenCode todo store. */
export interface OpenCodeTodoStoreOptions {
  onChange?: (sessionId: string) => void;
}

/** Todo state store with `peek`, `remove`, and `flush` for persisted session keys. */
export interface OpenCodeTodoStore extends TodoStateStore {
  peek(sessionId: string): Promise<TodoPhase[]>;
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
  options?: OpenCodeTodoStoreOptions,
): OpenCodeTodoStore {
  const pendingBySession = new Map<string, Promise<void>>();
  const cachedSessions = new Set<string>();

  async function readCandidates(
    sessionId: string,
  ): Promise<readonly unknown[]> {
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
  }

  const inner = createTodoStore(readCandidates);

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
    async get(sessionId) {
      const phases = await inner.get(sessionId);
      cachedSessions.add(sessionId);
      return phases;
    },

    async peek(sessionId) {
      if (!sessionId) return [];
      if (cachedSessions.has(sessionId)) {
        return inner.get(sessionId);
      }
      const pending = pendingBySession.get(sessionId);
      if (pending) await pending;
      if (cachedSessions.has(sessionId)) {
        return inner.get(sessionId);
      }
      const candidates = await readCandidates(sessionId);
      if (candidates.length === 0) return [];
      return restoreFromHistory(candidates);
    },

    set(sessionId, phases) {
      cachedSessions.add(sessionId);
      inner.set(sessionId, phases);
      enqueuePersist(sessionId, phases);
      options?.onChange?.(sessionId);
    },

    invalidate(sessionId) {
      cachedSessions.delete(sessionId);
      inner.invalidate(sessionId);
    },

    remove(sessionId) {
      cachedSessions.delete(sessionId);
      inner.invalidate(sessionId);
      return enqueueSessionOp(sessionId, "todo_remove_failed", () =>
        storage.remove(storageKey(sessionId)),
      ).then(() => {
        options?.onChange?.(sessionId);
      });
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
