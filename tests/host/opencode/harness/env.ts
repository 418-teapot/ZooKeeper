import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "../../../../vendor/smol-toml/index.js";

export interface IsolatedPaths {
  baseDir: string;
  homeDir: string;
  xdgConfigHome: string;
  xdgDataHome: string;
  xdgStateHome: string;
  xdgCacheHome: string;
  opencodeConfigDir: string;
  runtimeFilePath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Sets process-level HOME and XDG paths inside `baseDir` before `@opencode/sdk`
 * or ZooKeeper runtime modules capture environment paths on import.
 */
export function initIsolatedEnv(baseDir: string): IsolatedPaths {
  const homeDir = join(baseDir, "home");
  const xdgConfigHome = join(baseDir, "xdg-config");
  const xdgDataHome = join(baseDir, "xdg-data");
  const xdgStateHome = join(baseDir, "xdg-state");
  const xdgCacheHome = join(baseDir, "xdg-cache");
  const opencodeConfigDir = join(xdgConfigHome, "opencode");
  const runtimeFilePath = join(homeDir, ".zoo", "runtime.json");

  for (const dir of [
    homeDir,
    join(homeDir, ".zoo"),
    xdgConfigHome,
    xdgDataHome,
    xdgStateHome,
    xdgCacheHome,
    opencodeConfigDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  process.env.HOME = homeDir;
  process.env.XDG_CONFIG_HOME = xdgConfigHome;
  process.env.XDG_DATA_HOME = xdgDataHome;
  process.env.XDG_STATE_HOME = xdgStateHome;
  process.env.XDG_CACHE_HOME = xdgCacheHome;
  process.env.OPENCODE_CONFIG_DIR = opencodeConfigDir;
  process.env.OPENCODE_TEST_HOME = homeDir;
  process.env.ZOO_RUNTIME_FILE = runtimeFilePath;

  return {
    baseDir,
    homeDir,
    xdgConfigHome,
    xdgDataHome,
    xdgStateHome,
    xdgCacheHome,
    opencodeConfigDir,
    runtimeFilePath,
  };
}

/** Writes schema-v2 `~/.zoo/runtime.json` matching `config.toml`'s poly profile. */
export function writeRuntimeConfig(
  runtimeFilePath: string,
  repoRoot: string,
  runtimeOverrides?: Record<string, unknown>,
): void {
  const parsed = parse(
    readFileSync(join(repoRoot, "config.toml"), "utf8"),
  ) as Record<string, unknown>;
  const profiles = isRecord(parsed.profiles) ? parsed.profiles : {};
  const poly = isRecord(profiles.poly) ? profiles.poly : {};
  const rawAgents = isRecord(parsed.agents) ? parsed.agents : {};
  const mockModel = {
    provider: "MockProvider",
    key: "mock-model",
    id: "mock-model",
    kind: "custom",
    thinking: null,
  };

  const agents: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(rawAgents)) {
    if (!isRecord(entry)) continue;
    const perms = isRecord(entry.permissions) ? entry.permissions : {};
    agents[name] = {
      mode: entry.mode,
      tier: entry.tier ?? null,
      color: entry.color ?? null,
      model: mockModel,
      permissions: {
        deny: Array.isArray(perms.deny) ? perms.deny : [],
        skills: isRecord(perms.skills) ? perms.skills : {},
        rules: Array.isArray(perms.rules) ? perms.rules : [],
      },
    };
  }

  const baseRuntime = isRecord(parsed.runtime)
    ? (structuredClone(parsed.runtime) as Record<string, unknown>)
    : {};
  const runtime = runtimeOverrides
    ? { ...baseRuntime, ...runtimeOverrides }
    : baseRuntime;

  const hosts = isRecord(parsed.hosts) ? parsed.hosts : {};
  const ocHost = isRecord(hosts.opencode) ? hosts.opencode : {};
  const piHost = isRecord(hosts.pi) ? hosts.pi : {};

  writeJson(runtimeFilePath, {
    schemaVersion: 2,
    mode: "poly",
    profile: {
      agents: Array.isArray(poly.agents) ? poly.agents : [],
      skills: Array.isArray(poly.skills) ? poly.skills : [],
      hooks: Array.isArray(poly.hooks) ? poly.hooks : [],
      tools: Array.isArray(poly.tools) ? poly.tools : [],
      commands: Array.isArray(poly.commands) ? poly.commands : [],
    },
    tiers: {},
    agents,
    hostAliases: {
      opencode: isRecord(ocHost.provider_aliases)
        ? ocHost.provider_aliases
        : {},
      pi: isRecord(piHost.provider_aliases) ? piHost.provider_aliases : {},
    },
    runtime,
  });
}

/** Writes `<XDG_CONFIG_HOME>/opencode/opencode.json` wired to `mockBaseUrl`. */
export function writeOpenCodeConfig(
  opencodeConfigDir: string,
  repoRoot: string,
  mockBaseUrl: string,
): string {
  const parsed = parse(
    readFileSync(join(repoRoot, "config.toml"), "utf8"),
  ) as Record<string, unknown>;
  const profiles = isRecord(parsed.profiles) ? parsed.profiles : {};
  const poly = isRecord(profiles.poly) ? profiles.poly : {};
  const profileAgents = Array.isArray(poly.agents)
    ? poly.agents.filter((a): a is string => typeof a === "string")
    : [];
  const rawAgents = isRecord(parsed.agents) ? parsed.agents : {};
  const hosts = isRecord(parsed.hosts) ? parsed.hosts : {};
  const ocHost = isRecord(hosts.opencode) ? hosts.opencode : {};
  const disabledBuiltins = Array.isArray(ocHost.disable_builtin_agents)
    ? ocHost.disable_builtin_agents.filter(
        (a): a is string => typeof a === "string",
      )
    : ["plan", "build", "general", "explore"];

  const agents: Record<string, unknown> = {};
  for (const name of profileAgents) {
    const entry = rawAgents[name];
    const mode = isRecord(entry) ? entry.mode : undefined;
    agents[name] = {
      ...(typeof mode === "string" ? { mode } : {}),
      model: "MockProvider/mock-model",
    };
  }
  for (const builtin of disabledBuiltins) {
    agents[builtin] = { disabled: true };
  }
  agents.title = { model: "MockProvider/mock-title" };

  const configPath = join(opencodeConfigDir, "opencode.json");
  writeJson(configPath, {
    plugins: [`file://${repoRoot}`],
    providers: {
      MockProvider: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: mockBaseUrl,
          apiKey: "mock-key",
        },
        models: {
          "mock-model": {
            modelID: "mock-model",
            name: "mock-model",
            limit: { context: 128000, output: 8192 },
          },
          "mock-title": {
            modelID: "mock-title",
            name: "mock-title",
            limit: { context: 32000, output: 1024 },
          },
        },
      },
    },
    agents,
  });
  return configPath;
}
