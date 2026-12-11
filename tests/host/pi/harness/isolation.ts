import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "../../../../vendor/smol-toml/index.js";

export const PROVIDER_ID = "e2e";

export const PROVIDER_API = "e2e-opaque";

export const MODEL_ID = "deterministic";

export const MODEL_REF = `${PROVIDER_ID}/${MODEL_ID}`;

export const ZOO_MODE = "poly";

const INHERITED_KEYS = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const;

const HARNESS_OWNED_KEYS = new Set([
  "HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "ZOO_PI_DATA_DIR",
  "ZOO_RUNTIME_FILE",
  "PI_OFFLINE",
  "PI_SKIP_VERSION_CHECK",
  "PI_TELEMETRY",
]);

export interface IsolatedRoot {
  repoRoot: string;
  scenario: string;
  root: string;
  home: string;
  agentDir: string;
  sessionDir: string;
  workDir: string;
  artifactsDir: string;
  tracePath: string;
  runtimeFilePath: string;
  zooEntryPath: string;
  probeEntryPath: string;
}

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildIsolatedRuntimeState(
  repoRoot: string,
  subagentTimeoutSeconds?: number,
): Record<string, unknown> {
  const parsed = parse(
    readFileSync(join(repoRoot, "config.toml"), "utf8"),
  ) as Record<string, any>;
  const profile = isPlainObject(parsed.profiles?.[ZOO_MODE])
    ? (parsed.profiles[ZOO_MODE] as Record<string, unknown>)
    : {};
  const rawAgents = isPlainObject(parsed.agents) ? parsed.agents : {};
  const e2eModel = {
    provider: PROVIDER_ID,
    key: MODEL_ID,
    id: MODEL_ID,
    kind: "custom",
    thinking: null,
  };

  const agents: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(rawAgents)) {
    if (!isPlainObject(entry)) continue;
    const perms = isPlainObject(entry.permissions) ? entry.permissions : {};
    agents[name] = {
      mode: entry.mode,
      tier: entry.tier ?? null,
      color: entry.color ?? null,
      model: e2eModel,
      permissions: {
        deny: Array.isArray(perms.deny) ? perms.deny : [],
        skills: isPlainObject(perms.skills) ? perms.skills : {},
        rules: Array.isArray(perms.rules) ? perms.rules : [],
      },
    };
  }

  const runtime = isPlainObject(parsed.runtime)
    ? (structuredClone(parsed.runtime) as Record<string, unknown>)
    : {};
  if (subagentTimeoutSeconds !== undefined) {
    const subagent = isPlainObject(runtime.subagent) ? runtime.subagent : {};
    runtime.subagent = { ...subagent, timeout: subagentTimeoutSeconds };
  }

  const opencodeAliases = isPlainObject(
    parsed.hosts?.opencode?.provider_aliases,
  )
    ? parsed.hosts.opencode.provider_aliases
    : {};
  const piAliases = isPlainObject(parsed.hosts?.pi?.provider_aliases)
    ? parsed.hosts.pi.provider_aliases
    : {};

  return {
    schemaVersion: 2,
    mode: ZOO_MODE,
    profile: {
      agents: Array.isArray(profile.agents) ? profile.agents : [],
      skills: Array.isArray(profile.skills) ? profile.skills : [],
      hooks: Array.isArray(profile.hooks) ? profile.hooks : [],
      tools: Array.isArray(profile.tools) ? profile.tools : [],
      commands: Array.isArray(profile.commands) ? profile.commands : [],
    },
    tiers: {},
    agents,
    hostAliases: {
      opencode: opencodeAliases,
      pi: piAliases,
    },
    runtime,
  };
}

export function createIsolatedRoot(options: {
  repoRoot: string;
  scenario: string;
  baseDir?: string;
  subagentTimeoutSeconds?: number;
}): IsolatedRoot {
  const { repoRoot, scenario } = options;
  const parent = options.baseDir ?? tmpdir();
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, `zookeeper-pi-e2e-${slug(scenario)}-`));
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const sessionDir = join(agentDir, "sessions");
  const workDir = join(root, "work");
  const artifactsDir = join(root, "artifacts");
  for (const dir of [agentDir, sessionDir, workDir, artifactsDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const zooEntryPath = join(repoRoot, "src", "pi.ts");
  const probeEntryPath = join(
    repoRoot,
    "tests",
    "host",
    "pi",
    "harness",
    "extension",
    "probe-entry.ts",
  );
  const runtimeFilePath = join(home, ".zoo", "runtime.json");

  writeJson(join(agentDir, "settings.json"), {
    defaultProvider: PROVIDER_ID,
    defaultModel: MODEL_ID,
    defaultThinkingLevel: "off",
    defaultTools: [],
    extensions: [zooEntryPath, probeEntryPath],
    quietStartup: true,
    retry: { enabled: false },
    compaction: { enabled: false },
  });

  writeJson(join(agentDir, "models.json"), {
    providers: {
      [PROVIDER_ID]: {
        name: "E2E Deterministic",
        baseUrl: "http://127.0.0.1:9/e2e",
        api: PROVIDER_API,
        apiKey: "e2e-dummy",
        models: [
          {
            id: MODEL_ID,
            name: MODEL_ID,
            api: PROVIDER_API,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  });

  writeJson(
    runtimeFilePath,
    buildIsolatedRuntimeState(repoRoot, options.subagentTimeoutSeconds),
  );

  return {
    repoRoot,
    scenario,
    root,
    home,
    agentDir,
    sessionDir,
    workDir,
    artifactsDir,
    tracePath: join(artifactsDir, "trace.jsonl"),
    runtimeFilePath,
    zooEntryPath,
    probeEntryPath,
  };
}

export function buildChildEnv(
  base: Record<string, string | undefined>,
  isolated: IsolatedRoot,
  extra: Record<string, string> = {},
): Record<string, string> {
  // Only allowlisted keys cross; spreading base leaks the real HOME, ~/.pi.
  const env: Record<string, string> = {};
  for (const key of INHERITED_KEYS) {
    const value = base[key];
    if (typeof value === "string" && value !== "") env[key] = value;
  }
  Object.assign(env, {
    HOME: isolated.home,
    PI_CODING_AGENT_DIR: isolated.agentDir,
    PI_CODING_AGENT_SESSION_DIR: isolated.sessionDir,
    ZOO_PI_DATA_DIR: isolated.agentDir,
    ZOO_RUNTIME_FILE: isolated.runtimeFilePath,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  });
  for (const [key, value] of Object.entries(extra)) {
    if (HARNESS_OWNED_KEYS.has(key)) continue;
    env[key] = value;
  }
  return env;
}
