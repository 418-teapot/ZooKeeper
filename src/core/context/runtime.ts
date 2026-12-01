import type { WorkPermit } from "../lifecycle/index.js";
import {
  createModelLimitRegistry,
  type ModelLimitInfo,
  type ModelLimitRegistry,
} from "./model-limits.js";
import {
  createRoundViewRegistry,
  type RoundView,
  type RoundViewRegistry,
} from "./round-view.js";
import {
  createSessionStateManager,
  type SessionStateManager,
} from "./session-state.js";
import type { SessionState } from "./state.js";
import { createStateStore, type StateStore } from "./store.js";

/** Per-session flags that the pipeline sets while it runs. */
export interface RuntimeFlags {
  pendingViewChange?: boolean;
}

/** Session state with the pipeline flags attached. */
export type RuntimeFlaggedState = SessionState & RuntimeFlags;

/** Shared per-session state, model limits and round views. */
export interface ContextRuntime {
  readonly store: StateStore;
  read<T>(
    permit: WorkPermit,
    reader: (state: RuntimeFlaggedState) => T,
  ): T | undefined;
  commit<T>(
    permit: WorkPermit,
    change: (state: RuntimeFlaggedState) => T | Promise<T>,
  ): Promise<T | undefined>;
  release(sessionID: string): void;
  evict(sessionID: string): void;
  delete(sessionID: string): void;

  modelLimit(sessionID: string): ModelLimitInfo | undefined;
  setModelLimit(permit: WorkPermit, context: number, modelId: string): void;
  clearModelLimit(sessionID: string): void;

  roundView(sessionID: string): RoundView | undefined;
  publishRoundView(sessionID: string, view: RoundView): void;
  clearRoundView(sessionID: string): void;
}

/** Creates the runtime over a store; the default store writes to disk. */
export function createContextRuntime(
  store: StateStore = createStateStore(),
): ContextRuntime {
  const manager: SessionStateManager = createSessionStateManager(store);
  const modelLimits: ModelLimitRegistry = createModelLimitRegistry();
  const roundViews: RoundViewRegistry = createRoundViewRegistry();

  return {
    store,
    read(permit, reader) {
      return manager.read(permit, (state) =>
        reader(state as RuntimeFlaggedState),
      );
    },
    commit(permit, change) {
      return manager.commit(permit, (state) =>
        change(state as RuntimeFlaggedState),
      );
    },
    release(sessionID) {
      manager.release(sessionID);
    },
    evict(sessionID) {
      manager.evict(sessionID);
    },
    delete(sessionID) {
      manager.delete(sessionID);
    },

    modelLimit(sessionID) {
      return modelLimits.get(sessionID);
    },
    setModelLimit(permit, context, modelId) {
      if (!permit.isActive()) return;
      modelLimits.set(permit.sessionID, context, modelId);
    },
    clearModelLimit(sessionID) {
      modelLimits.clear(sessionID);
    },

    roundView(sessionID) {
      return roundViews.get(sessionID);
    },
    publishRoundView(sessionID, view) {
      roundViews.publish(sessionID, view);
    },
    clearRoundView(sessionID) {
      roundViews.clear(sessionID);
    },
  };
}
