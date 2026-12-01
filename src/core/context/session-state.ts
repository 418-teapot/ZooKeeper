import type { WorkPermit } from "../lifecycle/index.js";
import { createSequencer, type Sequencer } from "../sequencer.js";
import type { SessionState } from "./state.js";
import type { StateStore } from "./store.js";

/** Caches the session state and serializes the commits of each session. */
export interface SessionStateManager {
  readonly store: StateStore;
  read<T>(
    permit: WorkPermit,
    reader: (state: SessionState) => T,
  ): T | undefined;
  /** Applies to a draft copy; result is saved while the permit stays active. */
  commit<T>(
    permit: WorkPermit,
    change: (state: SessionState) => T | Promise<T>,
  ): Promise<T | undefined>;
  release(sessionId: string): void;
  evict(sessionId: string): void;
  delete(sessionId: string): void;
}

/** Creates a manager that keeps the cached state in the given store. */
export function createSessionStateManager(
  store: StateStore,
): SessionStateManager {
  const entries = new Map<string, SessionState>();
  const sequencers = new Map<string, Sequencer>();

  const load = (sessionId: string): SessionState => {
    const cached = entries.get(sessionId);
    if (cached !== undefined) return cached;
    const state = store.load(sessionId);
    entries.set(sessionId, state);
    return state;
  };

  const sequencerFor = (sessionId: string): Sequencer => {
    let sequencer = sequencers.get(sessionId);
    if (sequencer === undefined) {
      sequencer = createSequencer();
      sequencers.set(sessionId, sequencer);
    }
    return sequencer;
  };

  const read = <T>(
    permit: WorkPermit,
    reader: (state: SessionState) => T,
  ): T | undefined => {
    if (!permit.isActive()) return undefined;
    return reader(load(permit.sessionID));
  };

  const commit = <T>(
    permit: WorkPermit,
    change: (state: SessionState) => T | Promise<T>,
  ): Promise<T | undefined> => {
    if (!permit.isActive()) return Promise.resolve(undefined);
    const sessionId = permit.sessionID;
    return sequencerFor(sessionId)(async () => {
      if (!permit.isActive()) return undefined;
      const draft: SessionState = structuredClone(load(sessionId));
      const value = await change(draft);
      if (!permit.isActive()) return undefined;
      try {
        store.save(sessionId, draft);
      } catch (err) {
        throw new Error(
          "本次修改未生效：会话状态写入磁盘失败，会话状态未改动。" +
            "请检查磁盘空间和存储目录权限后重试。",
          { cause: err },
        );
      }
      entries.set(sessionId, draft);
      return value;
    });
  };

  const release = (sessionId: string): void => {
    const committed = entries.get(sessionId);
    if (committed !== undefined) store.save(sessionId, committed);
    entries.delete(sessionId);
    sequencers.delete(sessionId);
  };

  const evict = (sessionId: string): void => {
    entries.delete(sessionId);
  };

  const remove = (sessionId: string): void => {
    entries.delete(sessionId);
    store.delete(sessionId);
    sequencers.delete(sessionId);
  };

  return { store, read, commit, release, evict, delete: remove };
}
