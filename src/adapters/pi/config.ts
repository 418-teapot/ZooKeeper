import {
  parseAgentColors,
  parseAskConfig,
  parseCommonConfig,
  parseSubagentConfig,
} from "../../core/config-parse.js";
import {
  type ConfigSnapshot,
  createProcessScope,
  type ProcessScope,
} from "../../core/config-snapshot.js";
import type {
  AgentColorMap,
  AskConfig,
  SubagentConfig,
} from "../../core/config-types.js";
import {
  parseSkillPermissions,
  type SkillPermissionMap,
} from "../../core/permissions/skill-permissions.js";
import { loadRuntimeFile } from "../../core/runtime-file.js";

/** Loads `runtime.json`; a missing or invalid file yields an empty object. */
export function loadConfig(path?: string): Record<string, unknown> {
  return loadRuntimeFile(path) ?? {};
}

/** Process config with the pi-only settings parsed from `runtime.json`. */
export interface PiConfigSnapshot extends ConfigSnapshot {
  readonly askConfig: AskConfig | undefined;
  readonly subagentConfig: SubagentConfig | undefined;
  readonly agentColors: AgentColorMap;
  readonly skillPermissions: SkillPermissionMap;
  readonly subagentModels: Record<string, string>;
}

/** Shared process scope carrying a pi config snapshot. */
export type PiProcessScope = ProcessScope<PiConfigSnapshot>;

/** Raw config sources a pi scope is built from. */
export interface PiScopeSources {
  readonly runtimeConfig: any;
  readonly rawConfig: any;
  readonly subagentModels: Record<string, string>;
}

/** Builds the pi process scope from parsed config sources. */
export function createPiScope(sources: PiScopeSources): PiProcessScope {
  return createProcessScope({
    ...parseCommonConfig(sources.runtimeConfig, sources.rawConfig),
    askConfig: parseAskConfig(sources.runtimeConfig),
    subagentConfig: parseSubagentConfig(sources.runtimeConfig),
    agentColors: parseAgentColors(sources.rawConfig ?? {}),
    skillPermissions: parseSkillPermissions(sources.rawConfig ?? {}),
    subagentModels: sources.subagentModels,
  });
}
