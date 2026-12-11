import { type CommonConfig, parseCommonConfig } from "./config-parse.js";
import type { Capabilities } from "./ports/index.js";

/** Parsed configuration frozen for the life of a process scope. */
export type ConfigSnapshot = Readonly<CommonConfig>;

/** Carries one frozen snapshot shared by the services of a process. */
export interface ProcessScope<S> {
  readonly snapshot: S;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return Object.freeze(value);
}

/** Deep-freezes the snapshot so later readers cannot observe mutation. */
export function createProcessScope<S>(snapshot: S): ProcessScope<S> {
  return Object.freeze({ snapshot: deepFreeze(snapshot) });
}

/** Parses host config once and exposes it as a frozen process scope. */
export function createConfigScope(
  runtimeConfig: any,
  rawConfig: any,
): ProcessScope<ConfigSnapshot> {
  return createProcessScope(parseCommonConfig(runtimeConfig, rawConfig));
}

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
