import type { ContextPruningConfig } from "../config-types.js";
import type { HostAdapter } from "../context/lens.js";
import type { ContextRuntime } from "../context/runtime.js";

/** Context pruning settings, host adapter and runtime. */
export interface ContextPort {
  contextConfig: ContextPruningConfig;
  adapter: HostAdapter<unknown>;
  contextRuntime: ContextRuntime;
}
