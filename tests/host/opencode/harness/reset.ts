import { _resetOpenCodeProcessStateForTesting } from "../../../../src/adapters/opencode/process.js";
import { _resetForTesting as _resetLoggerForTesting } from "../../../../src/utils/logger.js";

/** Resets process-local singletons between embedded host scenarios. */
export function resetForTesting(): void {
  _resetOpenCodeProcessStateForTesting();
  _resetLoggerForTesting();
}
