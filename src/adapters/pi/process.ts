import {
  createProcessState,
  type ProcessState,
} from "../../core/process-state.js";
import { createSwitchOpsStore, type SwitchOpsStore } from "./switch-host.js";

/** Process state with the pi switch operations attached. */
export interface PiProcessState extends ProcessState {
  readonly switchOps: SwitchOpsStore;
}

/** Creates empty run, session-agent, and switch-ops stores per process. */
export function createPiProcessState(): PiProcessState {
  return { ...createProcessState(), switchOps: createSwitchOpsStore() };
}

let current: PiProcessState | undefined;

/** Returns the shared pi process state; it is created on first use. */
export function piProcessState(): PiProcessState {
  current ??= createPiProcessState();
  return current;
}

/** Drops the shared state so a test run starts clean. */
export function _resetPiProcessStateForTesting(): void {
  current = undefined;
}
