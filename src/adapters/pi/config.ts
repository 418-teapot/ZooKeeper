import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "../../../vendor/smol-toml/index.js";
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

const __dirname = dirname(realpathSync(fileURLToPath(import.meta.url)));

const CONFIG_PATH = resolve(__dirname, "../../../config.toml");

/** Parses config.toml; a missing or unreadable file yields an empty object. */
export function loadConfig(): any {
  try {
    const text = readFileSync(CONFIG_PATH, "utf-8");
    return parse(text);
  } catch {
    return {};
  }
}

/** Process config with the pi-only settings parsed from config.toml. */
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
  readonly zooConfig: any;
  readonly rawConfig: any;
  readonly subagentModels: Record<string, string>;
}

/** Builds the pi process scope from parsed config sources. */
export function createPiScope(sources: PiScopeSources): PiProcessScope {
  return createProcessScope({
    ...parseCommonConfig(sources.zooConfig, sources.rawConfig),
    askConfig: parseAskConfig(sources.zooConfig),
    subagentConfig: parseSubagentConfig(sources.zooConfig),
    agentColors: parseAgentColors(sources.rawConfig ?? {}),
    skillPermissions: parseSkillPermissions(sources.rawConfig ?? {}),
    subagentModels: sources.subagentModels,
  });
}
