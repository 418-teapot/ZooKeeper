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

type KeyCheck = [key: string, value: unknown, isValid: (v: unknown) => boolean];

function findBadKey(checks: KeyCheck[]): KeyCheck | undefined {
  return checks.find(([, value, isValid]) => !isValid(value));
}

function warnSectionInvalid(section: string, bad: KeyCheck): void {
  log.warn({
    hook: "config",
    event: `${section}_config_invalid`,
    key: bad[0],
    value: bad[1],
  });
}

type RemovedKey = { key: string; from: string; to: string };

const REMOVED_CONTEXT_KEYS: readonly RemovedKey[] = [
  {
    key: "protected_messages",
    from: "[zoo.context].protected_messages",
    to: "[zoo.context].active_messages",
  },
];

const REMOVED_COMPRESS_KEYS: readonly RemovedKey[] = [
  {
    key: "protected_tokens",
    from: "[zoo.context.compress].protected_tokens",
    to: "[zoo.context].active_tokens",
  },
];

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

function resolveModeFilePath(): string {
  const override = process.env.ZOO_MODE_FILE;
  if (override) return override;
  return join(homedir(), ".zoo", "mode.json");
}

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

const isOptionalNonNegativeNumber = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0);

const isOptionalPositiveNumber = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isFinite(v) && v > 0);

const isOptionalPositiveInteger = (v: unknown): boolean =>
  v === undefined || (typeof v === "number" && Number.isInteger(v) && v > 0);

const isOptionalStringArray = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.every((t: unknown) => typeof t === "string"));

const isPositiveInteger = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v > 0;

const isOptionalPercent = (v: unknown): boolean =>
  v === undefined ||
  (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);

/** Reads validation word limits; a bad section yields no limits. */
export function parseLimits(
  zooConfig: any,
  onInvalid?: (key: string, value: unknown) => void,
): ValidationLimits {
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
    if (onInvalid) {
      onInvalid(bad[0], bad[1]);
    } else {
      warnSectionInvalid("validation", bad);
    }
    return { contextWordLimit: undefined, promptWordLimit: undefined };
  }

  return {
    contextWordLimit: v.context_word_limit as number | undefined,
    promptWordLimit: v.prompt_word_limit as number | undefined,
  };
}

/** Reads the ask section; a missing or invalid section yields undefined. */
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

const TIMER_MAX_DELAY_MS = 2_147_483_647;

const MAX_SUBAGENT_TIMEOUT_SECONDS = TIMER_MAX_DELAY_MS / 1000;

const isOptionalSubagentTimeout = (v: unknown): boolean =>
  v === undefined ||
  (isOptionalPositiveNumber(v) &&
    (v as number) <= MAX_SUBAGENT_TIMEOUT_SECONDS);

/**
 * Reads the subagent section; a missing or invalid section yields undefined.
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
 * Reads the continuation section; absent or invalid yields undefined.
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
 * Reads the autodebug section; absent or invalid yields undefined.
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
 * Picks the active mode profile; several modes resolve through the mode file.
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

  return parseProfileEntry(entries[0][0], entries[0][1]);
}

/** Collects agent modes by name; agents without a valid mode are skipped. */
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

function warnAgentModeInvalid(agent: string, mode: unknown): void {
  log.warn({
    hook: "config",
    event: "agent_mode_invalid",
    key: agent,
    value: mode,
  });
}

function isHexColorString(v: unknown): boolean {
  return typeof v === "string" && v.length > 0;
}

/**
 * Collects agent colors by name as upper-case hex; invalid colors are skipped.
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

function warnAgentColorInvalid(agent: string, color: unknown): void {
  log.warn({
    hook: "config",
    event: "agent_color_invalid",
    key: agent,
    value: color,
  });
}

/** Collects denied tools by agent; agents with no denials are omitted. */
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

function isValidNudgeThreshold(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v) && v > 0;
  if (typeof v === "string") {
    const match = NUDGE_PERCENT_RE.exec(v);
    return match !== null && Number(match[1]) > 0;
  }
  return false;
}

/**
 * Reads the context pruning sections; an invalid section is dropped on its
 * own.
 */
export function parseContextConfig(zooConfig: any): ContextPruningConfig {
  const c = (zooConfig.context ?? {}) as Record<string, unknown>;

  warnRemovedKeys(c, REMOVED_CONTEXT_KEYS);
  warnRemovedKeys(c.compress, REMOVED_COMPRESS_KEYS);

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
 * Starts the logger with host defaults or the configured rotation limits.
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

/** Parsed configuration shared by every host adapter. */
export interface CommonConfig {
  modeProfile: ModeProfile | null;
  limits: ValidationLimits;
  contextConfig: ContextPruningConfig;
  continuationConfig: ContinuationConfig | undefined;
  autoDebugConfig: AutoDebugConfig | undefined;
  agentModes: AgentModeMap;
  agentPermissions: AgentPermissionMap;
}

/** Missing or invalid sections skip their feature; never use defaults. */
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
