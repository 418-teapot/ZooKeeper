import {
  createProcessState,
  type ProcessState,
} from "../../core/process-state.js";

let current: ProcessState | undefined;

/** Returns the process state; one instance serves the whole host process. */
export function openCodeProcessState(): ProcessState {
  current ??= createProcessState();
  return current;
}

/** Drops the process singleton so a test starts from a clean state. */
export function _resetOpenCodeProcessStateForTesting(): void {
  current = undefined;
}
