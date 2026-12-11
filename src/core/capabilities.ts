import type { ConfigSnapshot } from "./config-snapshot.js";
import type { Capabilities } from "./ports/index.js";

/** Projects config sections into the capability values of a composition. */
export function configCapabilities(
  common: ConfigSnapshot,
): Partial<Capabilities> {
  return {
    limits: common.limits,
    contextConfig: common.contextConfig,
    continuationConfig: common.continuationConfig,
    autoDebugConfig: common.autoDebugConfig,
    fetchConfig: common.fetchConfig,
    agentModes: common.agentModes,
    agentPermissions: common.agentPermissions,
  };
}
