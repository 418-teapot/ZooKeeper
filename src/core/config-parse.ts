/**
 * Framework-independent config parsing for the ZooKeeper plugin.
 *
 * All parsing functions read the zoo config (the `zoo` section of
 * `config.toml`, compiled into the host config by `install.py`) and turn
 * it into typed, validated structures consumed by the plugin hooks.
 *
 * Every config section follows the same "whole-section discard" contract:
 * a section whose keys are individually optional keeps each present key
 * only when it is valid; ANY present-but-invalid (or, for strict sections,
 * any missing) key invalidates the WHOLE section — the section becomes
 * `undefined` (fail to skip) and exactly one warn is logged with the
 * offending key/value.
 *
 * Zero OpenCode framework dependencies — only the shared logger, core
 * regexes, and the node stdlib (fs/os/path, for the mode state file) are
 * imported, so this module is importable from any TS runtime.
 *
 * @module
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { initLogger, log } from "../utils/logger.js";
import type {
  AgentColorMap,
  AgentModeMap,
  AskConfig,
  AutoDebugConfig,
  CompressConfig,
  ContextNudgeConfig,
  ContextPruningConfig,
  ContinuationConfig,
  DecompressConfig,
  ModeProfile,
  SubagentConfig,
} from "./config-types.js";
import { NUDGE_PERCENT_RE } from "./context/nudge.js";
import type { AgentPermissionMap } from "./permissions/deny-tools.js";
import { extractDeniedTools } from "./permissions/deny-tools.js";
import type { ValidationLimits } from "./validate.js";

// ---------------------------------------------------------------------------
// Key-check table pattern
// ---------------------------------------------------------------------------

/** One row of a declarative config key-check table. */
type KeyCheck = [key: string, value: unknown, isValid: (v: unknown) => boolean];

/**
 * Find the first row whose value fails its validator.
 *
 * @param checks - The key-check table for a config section.
 * @returns The first offending row, or `undefined` when every row passes.
 */
function findBadKey(checks: KeyCheck[]): KeyCheck | undefined {
  return checks.find(([, value, isValid]) => !isValid(value));
}

/**
 * Log the single "section invalid" warn for an offending key.
 *
 * Event name is `<section>_config_invalid` (e.g. `nudge_config_invalid`),
 * carrying the offending key and value so the config edit is actionable.
 *
 * @param section - The config section name (prefix of the log event).
 * @param bad - The offending key-check row.
 */
function warnSectionInvalid(section: string, bad: KeyCheck): void {
  log.warn({
    hook: "config",
    event: `${section}_config_invalid`,
    key: bad[0],
    value: bad[1],
  });
}

/**
 * A removed config key and the key that replaces it.
 *
 * `from` / `to` are full TOML paths so the migration warn names both the
 * dead location and the live one.
 */
type RemovedKey = { key: string; from: string; to: string };

/** Keys removed from the `[zoo.context]` core group. */
const REMOVED_CONTEXT_KEYS: readonly RemovedKey[] = [
  {
    key: "protected_messages",
    from: "[zoo.context].protected_messages",
    to: "[zoo.context].active_messages",
  },
];

/** Keys removed from the `[zoo.context.compress]` section. */
const REMOVED_COMPRESS_KEYS: readonly RemovedKey[] = [
  {
    key: "protected_tokens",
    from: "[zoo.context.compress].protected_tokens",
    to: "[zoo.context].active_tokens",
  },
];

/**
 * Log one migration warn per removed key that is still present.
 *
 * Event name is `context_config_key_removed`, carrying the removed key
 * and its replacement path.  The removed value is never read: the warn
 * only reports that the key is dead.
 *
 * @param table - The raw config table that may still carry removed keys.
 * @param removed - The removed keys this table used to hold.
 */
function warnRemovedKeys(table: unknown, removed: readonly RemovedKey[]): void {
  if (table === null || typeof table !== "object" || Array.isArray(table)) {
    return;
  }
  const raw = table as Record<string, unknown>;
  for (const entry of removed) {
    if (!Object.hasOwn(raw, entry.key)) continue;
    log.warn({
      hook: "config",
      event: "context_config_key_removed",
      key: entry.key,
      from: entry.from,
      to: entry.to,
    });
  }
}

// ---------------------------------------------------------------------------
// Mode state file (multi-profile selection)
// ---------------------------------------------------------------------------

/**
 * Resolve the path of the mode state file.
 *
 * `ZOO_MODE_FILE` (an env var set by the installer or by tests) overrides
 * the default `~/.zoo/mode.json`.  The override lets tests point the file
 * at a temp path without touching the real home directory.
 *
 * @returns The absolute path of the mode state file.
 */
function resolveModeFilePath(): string {
  const override = process.env.ZOO_MODE_FILE;
  if (override) return override;
  return join(homedir(), ".zoo", "mode.json");
}

/**
 * Log the single "mode state file invalid" warn.
 *
 * Event name is `mode_file_invalid`, carrying the resolved path and the
 * failure reason so the state file is easy to repair.
 *
 * @param reason - Why the state file failed to select a profile.
 * @param extra - Additional fields (e.g. the requested mode name).
 */
function warnModeFileInvalid(
  reason: string,
  extra?: Record<string, unknown>,
): void {
  log.warn({
    hook: "config",
    event: "mode_file_invalid",
    path: resolveModeFilePath(),
    reason,
    ...extra,
  });
}

/**
 * Read the active mode name from the mode state file.
 *
 * The file is JSON of the shape `{"mode": "<profile-name>"}`.  Fail
 * closed: a missing/unreadable file, malformed JSON, a non-object root,
 * or a non-string `mode` field yields `null` with exactly one warn.
 *
 * @returns The mode name, or `null` when the file cannot select one.
 */
function readModeFile(): string | null {
  let text: string;
  try {
    text = readFileSync(resolveModeFilePath(), "utf-8");
  } catch {
    warnModeFileInvalid("unreadable");
    return null;
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    warnModeFileInvalid("malformed");
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    warnModeFileInvalid("not-object");
    return null;
  }

  const modeName = (data as Record<string, unknown>).mode;
  if (typeof modeName !== "string" || modeName.length === 0) {
    warnModeFileInvalid("mode-not-string");
    return null;
  }
  return modeName;
}

// ---------------------------------------------------------------------------
// Shared validators (absent-OK semantics)
// ---------------------------------------------------------------------------

/** Accept `undefined` or a finite number `>= 0`. */
const isOptionalNonNegativeNumber = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0);

/** Accept `undefined` or a finite number `> 0`. */
const isOptionalPositiveNumber = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isFinite(v) && v > 0);

/** Accept `undefined` or a positive finite integer. */
const isOptionalPositiveInteger = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isInteger(v) && v > 0);

/** Accept `undefined` or an array of strings. */
const isOptionalStringArray = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.every((t: unknown) => typeof t === "string"));

/** Accept a positive finite integer. */
const isPositiveInteger = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v > 0;

/** Accept `undefined` or a finite number in `[0, 100]`. */
const isOptionalPercent = (v: unknown): boolean =>
  v === undefined ||
  (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);

// ---------------------------------------------------------------------------
// Config parsers
// ---------------------------------------------------------------------------

/**
 * Extract word-count limits from the `[zoo.validation]` section.
 *
 * Whole-section discard: when the section is present and ANY present key
 * is invalid (non-number, non-finite, zero, or negative), both
 * `contextWordLimit` and `promptWordLimit` become `undefined` and exactly
 * one warn (`validation_config_invalid`) is logged.  Absent keys are fine
 * (their value stays `undefined`), and an absent section produces
 * `undefined` fields silently.
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The parsed limits (fields `undefined` when not configured).
 */
export function parseLimits(zooConfig: any): ValidationLimits {
  const v = zooConfig.validation as Record<string, unknown> | undefined;
  if (v == null) {
    return { contextWordLimit: undefined, promptWordLimit: undefined };
  }

  const keyChecks: KeyCheck[] = [
    ["context_word_limit", v.context_word_limit, isOptionalPositiveNumber],
    ["prompt_word_limit", v.prompt_word_limit, isOptionalPositiveNumber],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    warnSectionInvalid("validation", bad);
    return { contextWordLimit: undefined, promptWordLimit: undefined };
  }

  return {
    contextWordLimit: v.context_word_limit as number | undefined,
    promptWordLimit: v.prompt_word_limit as number | undefined,
  };
}

/**
 * Extract the ask-tool config from the `[zoo.ask]` section.
 *
 * Fail to skip with zero invented defaults: an absent section yields
 * `undefined` silently; a malformed section (non-object, unknown key,
 * or a present-but-invalid `timeout` — non-number, non-finite, zero, or
 * negative) yields `undefined` and exactly one `ask_config_invalid`
 * warn.  A present section without a valid `timeout` key yields an
 * `AskConfig` whose `timeoutSeconds` is `undefined` — the ask tool then
 * waits indefinitely (there is no default timeout seconds value).
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The parsed ask config, or `undefined` when the section is
 *   absent or invalid.
 */
export function parseAskConfig(zooConfig: any): AskConfig | undefined {
  const a = zooConfig.ask as unknown;
  if (a == null) return undefined;
  if (typeof a !== "object" || Array.isArray(a)) {
    warnSectionInvalid("ask", ["ask", a, () => false]);
    return undefined;
  }

  const table = a as Record<string, unknown>;
  const unknownKey = Object.keys(table).find((key) => key !== "timeout");
  if (unknownKey !== undefined) {
    warnSectionInvalid("ask", [unknownKey, table[unknownKey], () => false]);
    return undefined;
  }

  const keyChecks: KeyCheck[] = [
    ["timeout", table.timeout, isOptionalPositiveNumber],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    warnSectionInvalid("ask", bad);
    return undefined;
  }

  return { timeoutSeconds: table.timeout as number | undefined };
}

/**
 * Largest delay `setTimeout` accepts, in milliseconds.
 *
 * A larger delay overflows the timer and fires after 1 ms instead.
 */
const TIMER_MAX_DELAY_MS = 2_147_483_647;

/** Largest subagent timeout in seconds (the run multiplies it by 1000). */
const MAX_SUBAGENT_TIMEOUT_SECONDS = TIMER_MAX_DELAY_MS / 1000;

/** Accept `undefined` or a timeout the millisecond timer can hold. */
const isOptionalSubagentTimeout = (v: unknown): boolean =>
  v === undefined ||
  (isOptionalPositiveNumber(v) &&
    (v as number) <= MAX_SUBAGENT_TIMEOUT_SECONDS);

/**
 * Extract the subagent config from the `[zoo.subagent]` section.
 *
 * Fail to skip with zero invented defaults: an absent section yields
 * `undefined` silently; a malformed section (non-object, unknown key, or
 * a present-but-invalid `timeout` — non-number, non-finite, zero, negative,
 * or above the timer limit) yields `undefined` and exactly one
 * `subagent_config_invalid` warn.  A present section without a valid
 * `timeout` key yields a `SubagentConfig` whose `timeoutSeconds` is
 * `undefined` — a run then waits without a time limit (there is no default
 * timeout seconds value).
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The parsed subagent config, or `undefined` when the section is
 *   absent or invalid.
 */
export function parseSubagentConfig(
  zooConfig: any,
): SubagentConfig | undefined {
  const s = zooConfig.subagent as unknown;
  if (s == null) return undefined;
  if (typeof s !== "object" || Array.isArray(s)) {
    warnSectionInvalid("subagent", ["subagent", s, () => false]);
    return undefined;
  }

  const table = s as Record<string, unknown>;
  const unknownKey = Object.keys(table).find((key) => key !== "timeout");
  if (unknownKey !== undefined) {
    warnSectionInvalid("subagent", [
      unknownKey,
      table[unknownKey],
      () => false,
    ]);
    return undefined;
  }

  const keyChecks: KeyCheck[] = [
    ["timeout", table.timeout, isOptionalSubagentTimeout],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    warnSectionInvalid("subagent", bad);
    return undefined;
  }

  return { timeoutSeconds: table.timeout as number | undefined };
}

/**
 * Extract the auto-continuation config from the `[zoo.continuation]` section.
 *
 * Fail to skip with zero invented defaults: an absent section yields
 * `undefined` silently; a malformed section (non-object, unknown key, or
 * a missing/invalid `max_wakes` — non-number, non-integer, zero, or
 * negative) yields `undefined` and exactly one
 * `continuation_config_invalid` warn.  A valid section always carries a
 * positive-integer `maxWakes`; hosts disable continuation entirely
 * when this parser returns `undefined`.
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The parsed continuation config, or `undefined` when the
 *   section is absent or invalid.
 */
export function parseContinuationConfig(
  zooConfig: any,
): ContinuationConfig | undefined {
  const ct = zooConfig.continuation as unknown;
  if (ct == null) return undefined;
  if (typeof ct !== "object" || Array.isArray(ct)) {
    warnSectionInvalid("continuation", ["continuation", ct, () => false]);
    return undefined;
  }

  const table = ct as Record<string, unknown>;
  const unknownKey = Object.keys(table).find((key) => key !== "max_wakes");
  if (unknownKey !== undefined) {
    warnSectionInvalid("continuation", [
      unknownKey,
      table[unknownKey],
      () => false,
    ]);
    return undefined;
  }

  const keyChecks: KeyCheck[] = [
    ["max_wakes", table.max_wakes, isPositiveInteger],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    warnSectionInvalid("continuation", bad);
    return undefined;
  }

  return { maxWakes: table.max_wakes as number };
}

/**
 * Extract the auto-debug config from the `[zoo.autodebug]` section.
 *
 * Fail to skip with zero invented defaults: an absent section yields
 * `undefined` silently; a malformed section (non-object, unknown key, or
 * a missing/invalid `max_wakes` — which must be a positive integer)
 * yields `undefined` and exactly one `autodebug_config_invalid` warn.  A
 * valid section always carries the positive-integer `max_wakes`; the
 * auto-debug strategy contributes nothing when this parser returns
 * `undefined`.  A `verify_timeout_ms` key is rejected as unknown: the
 * per-run bound now derives from each Case's declared criterion timeout,
 * not from config.  `summary_tail_lines` is likewise unknown: the wake
 * text no longer injects a summary tail.
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The parsed auto-debug config, or `undefined` when the section
 *   is absent or invalid.
 */
export function parseAutoDebugConfig(
  zooConfig: any,
): AutoDebugConfig | undefined {
  const ad = zooConfig.autodebug as unknown;
  if (ad == null) return undefined;
  if (typeof ad !== "object" || Array.isArray(ad)) {
    warnSectionInvalid("autodebug", ["autodebug", ad, () => false]);
    return undefined;
  }

  const table = ad as Record<string, unknown>;
  const unknownKey = Object.keys(table).find((key) => key !== "max_wakes");
  if (unknownKey !== undefined) {
    warnSectionInvalid("autodebug", [
      unknownKey,
      table[unknownKey],
      () => false,
    ]);
    return undefined;
  }

  const keyChecks: KeyCheck[] = [
    ["max_wakes", table.max_wakes, isPositiveInteger],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    warnSectionInvalid("autodebug", bad);
    return undefined;
  }

  return { maxWakes: table.max_wakes as number };
}

/**
 * Parse a single `[zoo.mode.<name>]` sub-table into a `ModeProfile`.
 *
 * Whole-section discard: a present-but-invalid category (non-array or
 * non-string elements) invalidates the WHOLE profile with exactly one
 * `mode_config_invalid` warn; a non-object profile value warns the same.
 * Unknown keys are ignored; an absent category becomes an empty list.
 *
 * @param name - The profile name (the sub-table key).
 * @param profile - The raw sub-table value.
 * @returns The parsed profile, or `null` when invalid.
 */
function parseProfileEntry(name: string, profile: unknown): ModeProfile | null {
  if (
    profile === null ||
    typeof profile !== "object" ||
    Array.isArray(profile)
  ) {
    warnSectionInvalid("mode", [name, profile, () => false]);
    return null;
  }

  const p = profile as Record<string, unknown>;
  const categories: ReadonlySet<string> = new Set([
    "agents",
    "skills",
    "hooks",
    "tools",
    "commands",
  ]);
  for (const [key, value] of Object.entries(p)) {
    if (!categories.has(key)) continue;
    if (!isOptionalStringArray(value)) {
      warnSectionInvalid("mode", [key, value, () => false]);
      return null;
    }
  }

  return {
    name,
    agents: (p.agents as string[] | undefined) ?? [],
    skills: (p.skills as string[] | undefined) ?? [],
    hooks: (p.hooks as string[] | undefined) ?? [],
    tools: (p.tools as string[] | undefined) ?? [],
    commands: (p.commands as string[] | undefined) ?? [],
  };
}

/**
 * Extract the active mode profile from the `[zoo.mode.*]` section.
 *
 * `zoo.mode` holds the declared profiles — `[zoo.mode.<name>]`
 * sub-tables whose category lists (agents / skills / hooks / tools /
 * commands) declare which loadable units the plugin registers.  A single
 * sub-table is the active profile, used as-is (the mode state file is NOT
 * consulted — backward compatible with existing single-profile
 * installs).  With multiple sub-tables the active profile is read from
 * the mode state file (`~/.zoo/mode.json`, overridable via
 * `ZOO_MODE_FILE`): the file's `mode` field must name one of the
 * declared profiles.  Fail to skip: an absent, empty, malformed section,
 * or a multi-profile selection that fails (file missing/unreadable/
 * malformed, or naming an unknown profile) yields `null` and every
 * profile-driven registration is skipped — no default profile, no
 * fallback to a full load.  Unknown keys inside the profile are ignored;
 * an absent category becomes an empty list.
 *
 * Whole-section discard: a present-but-invalid category (non-array or
 * non-string elements) invalidates the WHOLE profile with exactly one
 * `mode_config_invalid` warn; the same warn fires for an empty or
 * non-object `zoo.mode`.  A failed multi-profile selection logs exactly
 * one `mode_file_invalid` warn instead.
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The active profile, or `null` when absent or invalid.
 */
export function parseModeProfile(zooConfig: any): ModeProfile | null {
  const mode = zooConfig.mode as unknown;
  if (mode === undefined || mode === null) return null;
  if (typeof mode !== "object" || Array.isArray(mode)) {
    warnSectionInvalid("mode", ["mode", mode, () => false]);
    return null;
  }

  const entries = Object.entries(mode as Record<string, unknown>);
  if (entries.length === 0) {
    warnSectionInvalid("mode", ["mode", mode, () => false]);
    return null;
  }

  // Multiple sub-tables: pick the active profile from the mode state
  // file, consulted ONLY in this case so existing single-profile
  // installs keep working untouched.  Fail closed — a missing/malformed
  // file or an unknown profile name yields `null`, exactly like the
  // pre-multi-profile rejection did.
  if (entries.length > 1) {
    const selected = readModeFile();
    if (selected === null) return null;
    const entry = entries.find(([name]) => name === selected);
    if (entry === undefined) {
      warnModeFileInvalid("unknown-mode", { mode: selected });
      return null;
    }
    return parseProfileEntry(entry[0], entry[1]);
  }

  // Single sub-table: the active profile, mode state file ignored.
  return parseProfileEntry(entries[0][0], entries[0][1]);
}

/**
 * Extract the per-agent mode map from the top-level `[agent.*]` tables.
 *
 * The `agent` table lives at the TOP LEVEL of config.toml (sibling of
 * `zoo`, not under it), but every other parser in this module receives
 * the `zoo` section.  To keep the same single-argument contract, this
 * function reads the `agent` table from the raw parsed config: callers
 * pass the whole parsed TOML (which carries both `zoo` and top-level
 * `agent`), and the `agent` section is looked up at the root.
 *
 * Value must be exactly `"primary"` or `"subagent"`.  Fail-closed:
 * an agent whose `mode` is missing, non-string, or not one of the two
 * allowed values is skipped (absent from the returned map) and exactly
 * one `agent_mode_invalid` warn is logged with the offending key/value.
 * No default mode is ever invented.  An absent or non-object `agent`
 * table yields an empty map silently.
 *
 * @param rawConfig - The whole parsed config.toml (root object, carrying
 *   the top-level `agent` table; the `zoo` section is not needed here).
 * @returns A map of agent name → validated mode.  Agents with a missing
 *   or invalid `mode` are absent; an empty map means no agent declared a
 *   valid mode.
 */
export function parseAgentModes(rawConfig: any): AgentModeMap {
  const agents = rawConfig.agent as Record<string, unknown> | undefined;
  if (agents == null || typeof agents !== "object" || Array.isArray(agents)) {
    return {};
  }

  const modes: AgentModeMap = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const mode = (entry as Record<string, unknown>).mode;
    if (mode !== "primary" && mode !== "subagent") {
      warnAgentModeInvalid(name, mode);
      continue;
    }
    modes[name] = mode;
  }
  return modes;
}

/**
 * Log the single "agent mode invalid" warn for a skipped agent.
 *
 * Event name is `agent_mode_invalid`, carrying the offending agent name
 * and its `mode` value so the config edit is actionable.
 *
 * @param agent - The agent name whose `mode` field was invalid.
 * @param mode - The offending `mode` value (may be `undefined` when the
 *   key is absent).
 */
function warnAgentModeInvalid(agent: string, mode: unknown): void {
  log.warn({
    hook: "config",
    event: "agent_mode_invalid",
    key: agent,
    value: mode,
  });
}

/**
 * Accept a `#RRGGBB` / `#RGB` hex color string.
 *
 * The digits are not validated for hex-ness here (the caller's regex
 * `#RRGGBB` / `#RGB` already bounds them) — this guard only rejects
 * non-strings so the per-agent `color` value can be looked up safely.
 *
 * @param v - The raw config value.
 * @returns `true` when the value is a non-empty string.
 */
function isHexColorString(v: unknown): boolean {
  return typeof v === "string" && v.length > 0;
}

/**
 * Parse the per-agent color map from the top-level `[agent.*]` tables.
 *
 * Like `parseAgentModes`, reads the top-level `agent` table (sibling of
 * `zoo`) from the whole parsed config root.  For every agent entry the
 * `[agent.<name>].color` scalar is validated: a `#RRGGBB` or `#RGB` hex
 * string (case-insensitive) is accepted and normalized to uppercase
 * `#RRGGBB`; a missing `color` or a malformed value (non-string,
 * non-hex, wrong length) omits that agent from the map and logs exactly
 * one `agent_color_invalid` warn — never a default color.  Fail-closed:
 * an absent or non-object `agent` table yields an empty map silently, a
 * non-object agent entry is skipped silently.
 *
 * @param rawConfig - The whole parsed config.toml (root object, carrying
 *   the top-level `agent` table; the `zoo` section is not needed here).
 * @returns A map of agent name → normalized `#RRGGBB` hex.  Agents with
 *   no valid `color` are absent; an empty map means no agent declared a
 *   usable color.
 */
export function parseAgentColors(rawConfig: any): AgentColorMap {
  const agents = rawConfig.agent as Record<string, unknown> | undefined;
  if (agents == null || typeof agents !== "object" || Array.isArray(agents)) {
    return {};
  }

  const colors: AgentColorMap = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const color = (entry as Record<string, unknown>).color;
    if (color === undefined) continue;
    const hex = parseHexColor(color);
    if (hex === null) {
      warnAgentColorInvalid(name, color);
      continue;
    }
    colors[name] = hex;
  }
  return colors;
}

/**
 * Parse and normalize a single hex color value.
 *
 * Accepts `#RRGGBB` (6 hex digits) and `#RGB` (3 hex digits, expanded to
 * `#RRGGBB`), case-insensitive.  `#RGB` expands by doubling each digit
 * (`#fA5` → `#FFAA55`), matching the CSS shorthand convention.  Anything
 * else — non-strings, `red`, `#12`, bare `123456` — is rejected.
 *
 * @param value - The raw `color` scalar.
 * @returns The normalized uppercase `#RRGGBB` hex, or `null` when
 *   malformed.
 */
function parseHexColor(value: unknown): string | null {
  if (!isHexColorString(value)) return null;
  const text = (value as string).trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(text) && !/^#[0-9a-fA-F]{3}$/.test(text)) {
    return null;
  }
  if (text.length === 4) {
    const [, r, g, b] = text;
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return text.toUpperCase();
}

/**
 * Log the single "agent color invalid" warn for a skipped agent.
 *
 * Event name is `agent_color_invalid`, carrying the offending agent name
 * and its `color` value so the config edit is actionable.
 *
 * @param agent - The agent name whose `color` field was invalid.
 * @param color - The offending `color` value (may be `undefined` when the
 *   key is absent).
 */
function warnAgentColorInvalid(agent: string, color: unknown): void {
  log.warn({
    hook: "config",
    event: "agent_color_invalid",
    key: agent,
    value: color,
  });
}

/**
 * Extract the per-agent tool-level deny map from the top-level
 * `[agent.*]` tables.
 *
 * Like `parseAgentModes`, reads the top-level `agent` table (sibling of
 * `zoo`) from the whole parsed config root.  For every agent entry the
 * `[agent.<name>].permission` sub-table is fed to `extractDeniedTools`
 * (tool-level denies only — the fine-grained bash / edit / skill rule
 * sub-tables are not tool-level).  Fail-closed: an absent or non-object
 * `agent` table yields an empty map silently, a non-object agent entry
 * is skipped silently, and an agent without a tool-level deny is
 * omitted: the trim removes no tool for that agent, and only the ask
 * tool's visibility rule still writes the active set.
 *
 * @param rawConfig - The whole parsed config.toml (root object, carrying
 *   the top-level `agent` table; the `zoo` section is not needed here).
 * @returns A map of agent name → sorted tool-level denied tool names.
 *   Agents with no tool-level denies are absent.
 */
export function parseAgentPermissions(rawConfig: any): AgentPermissionMap {
  const agents = rawConfig.agent as Record<string, unknown> | undefined;
  if (agents == null || typeof agents !== "object" || Array.isArray(agents)) {
    return {};
  }

  const permissions: AgentPermissionMap = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const permission = (entry as Record<string, unknown>).permission;
    const denied = extractDeniedTools(permission);
    if (denied.length > 0) permissions[name] = denied;
  }
  return permissions;
}

/**
 * Accept a nudge threshold value: a positive finite number (absolute
 * tokens) or a non-zero percentage string (`"NN%"`).  Zero, negative,
 * and malformed values are rejected — thresholds have no "disable"
 * meaning (enablement is decided by the mode profile).
 *
 * @param v - The raw config value.
 * @returns `true` when the value is a valid threshold.
 */
function isValidNudgeThreshold(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v) && v > 0;
  if (typeof v === "string") {
    const match = NUDGE_PERCENT_RE.exec(v);
    return match !== null && Number(match[1]) > 0;
  }
  return false;
}

/**
 * Extract context-pruning config from the `[zoo.context]` section.
 *
 * The section is composed of independent sub-sections, each with its own
 * whole-section discard contract.  Enablement is NOT part of this
 * section — the mode profile decides whether the pruning pipeline and
 * the compress / decompress tools load at all:
 *
 *  - The core group (`active_messages`, `active_tokens`,
 *    `released_percent`) — keys are individually optional; any PRESENT
 *    invalid key invalidates the whole group (all become `undefined`)
 *    with one `context_config_invalid` warn.
 *  - `dedup` / `purge_errors` — keys individually optional; any present
 *    invalid key drops the whole sub-section (`undefined`) with one
 *    `dedup_config_invalid` / `purge_errors_config_invalid` warn.
 *  - `nudge` / `compress` / `decompress` — strict: all keys are required
 *    when the section is present; any missing or invalid key drops the
 *    whole sub-section with one `nudge_config_invalid` /
 *    `compress_config_invalid` / `decompress_config_invalid` warn.
 *
 * Unknown keys are silently ignored, except the removed keys
 * `[zoo.context].protected_messages` and
 * `[zoo.context.compress].protected_tokens`: each present removed key
 * logs one `context_config_key_removed` migration warn naming its
 * replacement (`active_messages` / `active_tokens` in the core group).
 * Their values are never read and never mapped, and the new keys win
 * when both old and new are present.  An absent key never gets a
 * default: every field of this config stays `undefined` when absent.
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @returns The unified context-pruning config (fail to skip).
 */
export function parseContextConfig(zooConfig: any): ContextPruningConfig {
  const c = (zooConfig.context ?? {}) as Record<string, unknown>;

  // Removed keys are dead config: warn about each one, then parse the
  // live keys exactly as before.
  warnRemovedKeys(c, REMOVED_CONTEXT_KEYS);
  warnRemovedKeys(c.compress, REMOVED_COMPRESS_KEYS);

  // ── Core group (active_messages / active_tokens / released_percent) ──
  // Keys are individually optional; a PRESENT invalid key invalidates the
  // whole group (fail to skip) and logs exactly one warn.
  let activeMessages: number | undefined;
  let activeTokens: number | undefined;
  let releasedPercent: number | undefined;
  const coreChecks: KeyCheck[] = [
    ["active_messages", c.active_messages, isOptionalNonNegativeNumber],
    ["active_tokens", c.active_tokens, isOptionalNonNegativeNumber],
    ["released_percent", c.released_percent, isOptionalPercent],
  ];
  const badCore = findBadKey(coreChecks);
  if (badCore) {
    warnSectionInvalid("context", badCore);
  } else {
    activeMessages = c.active_messages as number | undefined;
    activeTokens = c.active_tokens as number | undefined;
    releasedPercent = c.released_percent as number | undefined;
  }

  // ── Dedup producer gate ───────────────────────────────────────────────
  // Keys individually optional; a PRESENT invalid key invalidates the
  // whole sub-section (fail to skip — the producer is silently absent).
  let dedup: ContextPruningConfig["dedup"];
  const d = c.dedup as Record<string, unknown> | undefined;
  if (d != null) {
    const dedupChecks: KeyCheck[] = [
      ["min_messages", d.min_messages, isOptionalPositiveInteger],
      ["threshold_context", d.threshold_context, isOptionalPositiveNumber],
      ["protected_tools", d.protected_tools, isOptionalStringArray],
    ];
    const badDedup = findBadKey(dedupChecks);
    if (badDedup) {
      warnSectionInvalid("dedup", badDedup);
    } else {
      dedup = {
        minMessages: d.min_messages as number | undefined,
        thresholdContext: d.threshold_context as number | undefined,
        protectedTools: d.protected_tools as string[] | undefined,
      };
    }
  }

  // ── Purge-errors producer gate ────────────────────────────────────────
  // Same contract as dedup.
  let purgeErrors: ContextPruningConfig["purgeErrors"];
  const pe = c.purge_errors as Record<string, unknown> | undefined;
  if (pe != null) {
    const peChecks: KeyCheck[] = [
      ["min_messages", pe.min_messages, isOptionalPositiveInteger],
      ["threshold_context", pe.threshold_context, isOptionalPositiveNumber],
      ["protected_tools", pe.protected_tools, isOptionalStringArray],
    ];
    const badPe = findBadKey(peChecks);
    if (badPe) {
      warnSectionInvalid("purge_errors", badPe);
    } else {
      purgeErrors = {
        minMessages: pe.min_messages as number | undefined,
        thresholdContext: pe.threshold_context as number | undefined,
        protectedTools: pe.protected_tools as string[] | undefined,
      };
    }
  }

  // ── Nudge section ─────────────────────────────────────────────────────
  // Strict: all six keys are required when the section is present.
  // Any missing, wrong-typed, or malformed value invalidates the WHOLE
  // section (fail to skip — the subsystem is silently absent) and logs
  // exactly one warn.
  let nudge: ContextNudgeConfig | undefined;
  if (c.nudge !== undefined) {
    const n = c.nudge as Record<string, unknown>;
    const nudgeChecks: KeyCheck[] = [
      ["min_context", n.min_context, isValidNudgeThreshold],
      [
        "min_context_cap",
        n.min_context_cap,
        (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
      ],
      ["max_context", n.max_context, isValidNudgeThreshold],
      [
        "max_context_cap",
        n.max_context_cap,
        (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
      ],
      ["growth_context", n.growth_context, isValidNudgeThreshold],
      [
        "growth_context_cap",
        n.growth_context_cap,
        (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
      ],
    ];
    const badNudge = findBadKey(nudgeChecks);
    if (badNudge) {
      warnSectionInvalid("nudge", badNudge);
    } else {
      nudge = {
        minContext: n.min_context as number | string,
        minContextCap: n.min_context_cap as number,
        maxContext: n.max_context as number | string,
        maxContextCap: n.max_context_cap as number,
        growthContext: n.growth_context as number | string,
        growthContextCap: n.growth_context_cap as number,
      };
    }
  }

  // ── Compress section ──────────────────────────────────────────────────
  // Strict: both keys are required when the section is present.
  let compress: CompressConfig | undefined;
  if (c.compress !== undefined) {
    const cm = c.compress as Record<string, unknown>;
    const compressChecks: KeyCheck[] = [
      [
        "threshold_tokens",
        cm.threshold_tokens,
        (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
      ],
      [
        "max_ranges",
        cm.max_ranges,
        (v) => typeof v === "number" && Number.isInteger(v) && v >= 1,
      ],
    ];
    const badCompress = findBadKey(compressChecks);
    if (badCompress) {
      warnSectionInvalid("compress", badCompress);
    } else {
      compress = {
        thresholdTokens: cm.threshold_tokens as number,
        maxRanges: cm.max_ranges as number,
      };
    }
  }

  // ── Decompress section ────────────────────────────────────────────────
  // Strict: `max_fill_percent` is required when the section is present.
  let decompress: DecompressConfig | undefined;
  if (c.decompress !== undefined) {
    const dm = c.decompress as Record<string, unknown>;
    const decompressChecks: KeyCheck[] = [
      [
        "max_fill_percent",
        dm.max_fill_percent,
        (v) =>
          typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100,
      ],
    ];
    const badDecompress = findBadKey(decompressChecks);
    if (badDecompress) {
      warnSectionInvalid("decompress", badDecompress);
    } else {
      decompress = {
        maxFillPercent: dm.max_fill_percent as number,
      };
    }
  }

  return {
    activeMessages,
    activeTokens,
    releasedPercent,
    nudge,
    dedup,
    purgeErrors,
    compress,
    decompress,
  };
}

/**
 * Initialize the file-based logger from the `[zoo.logging]` section.
 *
 * Whole-section discard: when the section is present and ANY present key
 * is invalid (type/finite/range check), NO logging option is applied
 * (rotation, backup trimming, and old-log cleanup all stay disabled) and
 * exactly one warn (`logging_config_invalid`) is logged.
 *
 *  - `max_file_size_mb`: must be > 0 (file-rotation threshold).
 *  - `max_backups`: must be >= 0 (0 disables backups; negative is invalid).
 *  - `retention_days`: must be > 0 (negative would delete all logs).
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @param host - The host name (e.g. `"opencode"`, `"pi"`).
 */
export function initPluginLogger(zooConfig: any, host: string): void {
  const lc = zooConfig.logging as Record<string, unknown> | undefined;
  if (lc == null) {
    initLogger(host);
    return;
  }

  const keyChecks: KeyCheck[] = [
    ["max_file_size_mb", lc.max_file_size_mb, isOptionalPositiveNumber],
    ["max_backups", lc.max_backups, isOptionalNonNegativeNumber],
    ["retention_days", lc.retention_days, isOptionalPositiveNumber],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    warnSectionInvalid("logging", bad);
    initLogger(host);
    return;
  }

  const maxSizeRaw = lc.max_file_size_mb as number | undefined;
  initLogger(host, {
    maxFileSize:
      maxSizeRaw === undefined ? undefined : maxSizeRaw * 1024 * 1024,
    maxBackups: lc.max_backups as number | undefined,
    retentionDays: lc.retention_days as number | undefined,
  });
}

// ---------------------------------------------------------------------------
// Common config assembly
// ---------------------------------------------------------------------------

/** Everything parsed from the config that is host-independent. */
export interface CommonConfig {
  /** The active mode profile, or `null` when absent/invalid. */
  modeProfile: ModeProfile | null;
  /** Word-count limits from `[zoo.validation]`. */
  limits: ValidationLimits;
  /** Unified context-pruning configuration (`[zoo.context]`). */
  contextConfig: ContextPruningConfig;
  /** Auto-continuation budget (`[zoo.continuation]`), or `undefined`. */
  continuationConfig: ContinuationConfig | undefined;
  /** Auto-debug wake budget (`[zoo.autodebug]`), or `undefined`. */
  autoDebugConfig: AutoDebugConfig | undefined;
  /** Per-agent mode map from the top-level `agent` table. */
  agentModes: AgentModeMap;
  /** Per-agent tool-level deny map from the top-level `agent` table. */
  agentPermissions: AgentPermissionMap;
}

/**
 * Parse the host-independent config slice.
 *
 * Every section is parsed fail-closed by the config parsers: a missing or
 * invalid section yields `undefined` (never a default), so the
 * corresponding capability stays unbound and the planner skips the units
 * that need it.
 *
 * @param zooConfig - The `zoo` section of the parsed config.toml.
 * @param rawConfig - The whole parsed config root (carries `agent` tables).
 * @returns The parsed common config.
 */
export function parseCommonConfig(
  zooConfig: any,
  rawConfig: any,
): CommonConfig {
  const root = rawConfig ?? {};
  return {
    modeProfile: parseModeProfile(zooConfig),
    limits: parseLimits(zooConfig),
    contextConfig: parseContextConfig(zooConfig),
    continuationConfig: parseContinuationConfig(zooConfig),
    autoDebugConfig: parseAutoDebugConfig(zooConfig),
    agentModes: parseAgentModes(root),
    agentPermissions: parseAgentPermissions(root),
  };
}
