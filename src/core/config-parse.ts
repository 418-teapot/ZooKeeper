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
  FetchConfig,
  ModeProfile,
  ProducerGateConfig,
  SubagentConfig,
} from "./config-types.js";
import { NUDGE_PERCENT_RE } from "./context/nudge.js";
import type { AgentPermissionMap } from "./permissions/deny-tools.js";
import { extractDeniedTools } from "./permissions/deny-tools.js";
import { isRecord } from "./records.js";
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
    from: "[runtime.context].protected_messages",
    to: "[runtime.context].active_messages",
  },
];

const REMOVED_COMPRESS_KEYS: readonly RemovedKey[] = [
  {
    key: "protected_tokens",
    from: "[runtime.context.compress].protected_tokens",
    to: "[runtime.context].active_tokens",
  },
];

function warnRemovedKeys(table: unknown, removed: readonly RemovedKey[]): void {
  if (!isRecord(table)) return;
  for (const entry of removed) {
    if (!Object.hasOwn(table, entry.key)) continue;
    log.warn({
      hook: "config",
      event: "context_config_key_removed",
      key: entry.key,
      from: entry.from,
      to: entry.to,
    });
  }
}

const isNonNegativeNumber = (v: unknown): boolean =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

const isOptionalNonNegativeNumber = (v: unknown): boolean =>
  v === undefined || isNonNegativeNumber(v);

const isPositiveNumber = (v: unknown): boolean =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

const isOptionalPositiveNumber = (v: unknown): boolean =>
  v === undefined || isPositiveNumber(v);

const isNonNegativeInteger = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;

const isPositiveInteger = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v > 0;

const isOptionalPositiveInteger = (v: unknown): boolean =>
  v === undefined || isPositiveInteger(v);

const isOptionalStringArray = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.every((t: unknown) => typeof t === "string"));

const isOptionalPercent = (v: unknown): boolean =>
  v === undefined ||
  (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);

function parseSection<T>(
  raw: unknown,
  section: string,
  buildChecks: (table: Record<string, unknown>) => KeyCheck[],
  buildResult: (table: Record<string, unknown>) => T,
  strict = false,
): T | undefined {
  if (raw == null) return undefined;
  if (!isRecord(raw)) {
    warnSectionInvalid(section, [section, raw, () => false]);
    return undefined;
  }

  const checks = buildChecks(raw);
  if (strict) {
    const allowed = new Set(checks.map(([key]) => key));
    const unknownKey = Object.keys(raw).find((key) => !allowed.has(key));
    if (unknownKey !== undefined) {
      warnSectionInvalid(section, [unknownKey, raw[unknownKey], () => false]);
      return undefined;
    }
  }

  const bad = findBadKey(checks);
  if (bad) {
    warnSectionInvalid(section, bad);
    return undefined;
  }

  return buildResult(raw);
}

/** Reads validation word limits; a bad section yields no limits. */
export function parseLimits(
  runtimeConfig: any,
  onInvalid?: (key: string, value: unknown) => void,
): ValidationLimits {
  const v = runtimeConfig?.validation as unknown;
  if (v == null) {
    return { contextWordLimit: undefined, promptWordLimit: undefined };
  }
  const reportInvalid = (bad: KeyCheck): ValidationLimits => {
    if (onInvalid) {
      onInvalid(bad[0], bad[1]);
    } else {
      warnSectionInvalid("validation", bad);
    }
    return { contextWordLimit: undefined, promptWordLimit: undefined };
  };
  if (!isRecord(v)) {
    return reportInvalid(["validation", v, () => false]);
  }

  const keyChecks: KeyCheck[] = [
    ["context_word_limit", v.context_word_limit, isOptionalPositiveNumber],
    ["prompt_word_limit", v.prompt_word_limit, isOptionalPositiveNumber],
  ];
  const bad = findBadKey(keyChecks);
  if (bad) {
    return reportInvalid(bad);
  }

  return {
    contextWordLimit: v.context_word_limit as number | undefined,
    promptWordLimit: v.prompt_word_limit as number | undefined,
  };
}

/** Reads the ask section; a missing or invalid section yields undefined. */
export function parseAskConfig(runtimeConfig: any): AskConfig | undefined {
  return parseSection(
    runtimeConfig?.ask,
    "ask",
    (t) => [["timeout", t.timeout, isOptionalPositiveNumber]],
    (t) => ({ timeoutSeconds: t.timeout as number | undefined }),
    true,
  );
}

const TIMER_MAX_DELAY_MS = 2_147_483_647;

const MAX_TIMER_SECONDS = TIMER_MAX_DELAY_MS / 1000;

const isTimerSafePositiveNumber = (v: unknown): boolean =>
  isPositiveNumber(v) && (v as number) <= MAX_TIMER_SECONDS;

const isOptionalSubagentTimeout = (v: unknown): boolean =>
  v === undefined || isTimerSafePositiveNumber(v);

/**
 * Reads the subagent section; a missing or invalid section yields undefined.
 */
export function parseSubagentConfig(
  runtimeConfig: any,
): SubagentConfig | undefined {
  return parseSection(
    runtimeConfig?.subagent,
    "subagent",
    (t) => [["timeout", t.timeout, isOptionalSubagentTimeout]],
    (t) => ({ timeoutSeconds: t.timeout as number | undefined }),
    true,
  );
}

function parseMaxWakesSection(
  raw: unknown,
  section: string,
): { maxWakes: number } | undefined {
  return parseSection(
    raw,
    section,
    (t) => [["max_wakes", t.max_wakes, isPositiveInteger]],
    (t) => ({ maxWakes: t.max_wakes as number }),
    true,
  );
}

/**
 * Reads the continuation section; absent or invalid yields undefined.
 */
export function parseContinuationConfig(
  runtimeConfig: any,
): ContinuationConfig | undefined {
  return parseMaxWakesSection(runtimeConfig?.continuation, "continuation");
}

/**
 * Reads the autodebug section; absent or invalid yields undefined.
 */
export function parseAutoDebugConfig(
  runtimeConfig: any,
): AutoDebugConfig | undefined {
  return parseMaxWakesSection(runtimeConfig?.autodebug, "autodebug");
}

const BYTES_PER_MB = 1024 * 1024;

/** Reads the fetch section; absent or invalid yields undefined. */
export function parseFetchConfig(runtimeConfig: any): FetchConfig | undefined {
  return parseSection(
    runtimeConfig?.fetch,
    "fetch",
    (t) => [
      [
        "timeout",
        t.timeout,
        (v) =>
          isTimerSafePositiveNumber(v) &&
          (!isTimerSafePositiveNumber(t.max_timeout) ||
            (v as number) <= (t.max_timeout as number)),
      ],
      ["max_timeout", t.max_timeout, isTimerSafePositiveNumber],
      ["max_response_mb", t.max_response_mb, isPositiveNumber],
      ["max_redirects", t.max_redirects, isNonNegativeInteger],
    ],
    (t) => ({
      timeoutSeconds: t.timeout as number,
      maxTimeoutSeconds: t.max_timeout as number,
      maxResponseBytes: Math.round(
        (t.max_response_mb as number) * BYTES_PER_MB,
      ),
      maxRedirects: t.max_redirects as number,
    }),
    true,
  );
}

const PROFILE_CATEGORIES: ReadonlySet<string> = new Set([
  "agents",
  "skills",
  "hooks",
  "tools",
  "commands",
]);

function parseProfileEntry(name: string, profile: unknown): ModeProfile | null {
  if (!isRecord(profile)) {
    warnSectionInvalid("mode", [name, profile, () => false]);
    return null;
  }

  for (const [key, value] of Object.entries(profile)) {
    if (!PROFILE_CATEGORIES.has(key)) continue;
    if (!isOptionalStringArray(value)) {
      warnSectionInvalid("mode", [key, value, () => false]);
      return null;
    }
  }

  return {
    name,
    agents: (profile.agents as string[] | undefined) ?? [],
    skills: (profile.skills as string[] | undefined) ?? [],
    hooks: (profile.hooks as string[] | undefined) ?? [],
    tools: (profile.tools as string[] | undefined) ?? [],
    commands: (profile.commands as string[] | undefined) ?? [],
  };
}

/** Reads the active mode and profile directly from the runtime state object. */
export function parseModeProfile(rawConfig: any): ModeProfile | null {
  if (!isRecord(rawConfig)) {
    warnSectionInvalid("mode", ["runtime", rawConfig, () => false]);
    return null;
  }

  const mode = rawConfig.mode;
  if (typeof mode !== "string" || mode.trim().length === 0) {
    warnSectionInvalid("mode", ["mode", mode, () => false]);
    return null;
  }

  const profile = rawConfig.profile;
  if (!isRecord(profile)) {
    warnSectionInvalid("mode", ["profile", profile, () => false]);
    return null;
  }

  return parseProfileEntry(mode.trim(), profile);
}

function collectAgentEntries<T>(
  rawConfig: any,
  parseEntry: (name: string, entry: Record<string, unknown>) => T | undefined,
): Record<string, T> {
  const agents = rawConfig?.agents as unknown;
  if (!isRecord(agents)) return {};

  const result: Record<string, T> = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (!isRecord(entry)) continue;
    const value = parseEntry(name, entry);
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/** Collects agent modes by name; agents without a valid mode are skipped. */
export function parseAgentModes(rawConfig: any): AgentModeMap {
  return collectAgentEntries(rawConfig, (name, entry) => {
    if (entry.mode !== "primary" && entry.mode !== "subagent") {
      warnAgentModeInvalid(name, entry.mode);
      return undefined;
    }
    return entry.mode;
  });
}

function warnAgentModeInvalid(agent: string, mode: unknown): void {
  log.warn({
    hook: "config",
    event: "agent_mode_invalid",
    key: agent,
    value: mode,
  });
}

/**
 * Collects agent colors by name as upper-case hex; invalid colors are skipped.
 */
export function parseAgentColors(rawConfig: any): AgentColorMap {
  return collectAgentEntries(rawConfig, (name, entry) => {
    if (entry.color == null) return undefined;
    const hex = parseHexColor(entry.color);
    if (hex === null) {
      warnAgentColorInvalid(name, entry.color);
      return undefined;
    }
    return hex;
  });
}

function parseHexColor(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const text = value.trim();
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
  return collectAgentEntries(rawConfig, (_name, entry) => {
    const denied = extractDeniedTools(entry.permissions);
    return denied.length > 0 ? denied : undefined;
  });
}

function isValidNudgeThreshold(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v) && v > 0;
  if (typeof v === "string") {
    const match = NUDGE_PERCENT_RE.exec(v);
    return match !== null && Number(match[1]) > 0;
  }
  return false;
}

function parseProducerGate(
  raw: unknown,
  section: string,
): ProducerGateConfig | undefined {
  return parseSection(
    raw,
    section,
    (t) => [
      ["min_messages", t.min_messages, isOptionalPositiveInteger],
      ["threshold_context", t.threshold_context, isOptionalPositiveNumber],
      ["protected_tools", t.protected_tools, isOptionalStringArray],
    ],
    (t) => ({
      minMessages: t.min_messages as number | undefined,
      thresholdContext: t.threshold_context as number | undefined,
      protectedTools: t.protected_tools as string[] | undefined,
    }),
  );
}

/**
 * Reads the context pruning sections; an invalid section is dropped on its
 * own.
 */
export function parseContextConfig(runtimeConfig: any): ContextPruningConfig {
  const rawContext = runtimeConfig?.context as unknown;
  if (rawContext != null && !isRecord(rawContext)) {
    warnSectionInvalid("context", ["context", rawContext, () => false]);
    return {};
  }
  const c = rawContext ?? {};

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

  const dedup = parseProducerGate(c.dedup, "dedup");
  const purgeErrors = parseProducerGate(c.purge_errors, "purge_errors");

  const nudge = parseSection<ContextNudgeConfig>(
    c.nudge,
    "nudge",
    (n) => [
      ["min_context", n.min_context, isValidNudgeThreshold],
      ["min_context_cap", n.min_context_cap, isNonNegativeNumber],
      ["max_context", n.max_context, isValidNudgeThreshold],
      ["max_context_cap", n.max_context_cap, isNonNegativeNumber],
      ["growth_context", n.growth_context, isValidNudgeThreshold],
      ["growth_context_cap", n.growth_context_cap, isNonNegativeNumber],
    ],
    (n) => ({
      minContext: n.min_context as number | string,
      minContextCap: n.min_context_cap as number,
      maxContext: n.max_context as number | string,
      maxContextCap: n.max_context_cap as number,
      growthContext: n.growth_context as number | string,
      growthContextCap: n.growth_context_cap as number,
    }),
  );

  const compress = parseSection<CompressConfig>(
    c.compress,
    "compress",
    (cm) => [
      ["threshold_tokens", cm.threshold_tokens, isNonNegativeNumber],
      ["max_ranges", cm.max_ranges, isPositiveInteger],
    ],
    (cm) => ({
      thresholdTokens: cm.threshold_tokens as number,
      maxRanges: cm.max_ranges as number,
    }),
  );

  const decompress = parseSection<DecompressConfig>(
    c.decompress,
    "decompress",
    (dm) => [
      [
        "max_fill_percent",
        dm.max_fill_percent,
        (v) =>
          typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100,
      ],
    ],
    (dm) => ({ maxFillPercent: dm.max_fill_percent as number }),
  );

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
export function initPluginLogger(runtimeConfig: any, host: string): void {
  const lc = runtimeConfig?.logging as unknown;
  if (lc == null) {
    initLogger(host);
    return;
  }
  if (!isRecord(lc)) {
    warnSectionInvalid("logging", ["logging", lc, () => false]);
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
  fetchConfig: FetchConfig | undefined;
  agentModes: AgentModeMap;
  agentPermissions: AgentPermissionMap;
}

/** Missing or invalid sections skip their feature; never use defaults. */
export function parseCommonConfig(
  runtimeConfig: any,
  rawConfig: any,
): CommonConfig {
  const rt = runtimeConfig ?? {};
  const root = rawConfig ?? {};
  return {
    modeProfile: parseModeProfile(root),
    limits: parseLimits(rt),
    contextConfig: parseContextConfig(rt),
    continuationConfig: parseContinuationConfig(rt),
    autoDebugConfig: parseAutoDebugConfig(rt),
    fetchConfig: parseFetchConfig(rt),
    agentModes: parseAgentModes(root),
    agentPermissions: parseAgentPermissions(root),
  };
}
