import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "../../vendor/smol-toml/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface RuntimeStateOverrides {
  mode?: string;
  profile?: Partial<{
    agents: string[];
    skills: string[];
    hooks: string[];
    tools: string[];
    commands: string[];
  }>;
  tiers?: Record<string, unknown>;
  agents?: Record<string, unknown>;
  hostAliases?: {
    opencode?: Record<string, string>;
    pi?: Record<string, string>;
  };
  runtime?: Record<string, unknown>;
}

/** Builds a canonical schema-v2 runtime state object for tests. */
export function buildTestRuntimeState(
  overrides: RuntimeStateOverrides = {},
): Record<string, unknown> {
  return {
    schemaVersion: 2,
    mode: overrides.mode ?? "poly",
    profile: {
      agents: overrides.profile?.agents ?? ["dolphin"],
      skills: overrides.profile?.skills ?? [],
      hooks: overrides.profile?.hooks ?? [],
      tools: overrides.profile?.tools ?? [],
      commands: overrides.profile?.commands ?? [],
    },
    tiers: overrides.tiers ?? {},
    agents: overrides.agents ?? {
      dolphin: {
        mode: "primary",
        tier: "whale",
        color: "#66CCFF",
        model: null,
        permissions: { deny: [], skills: {}, rules: [] },
      },
    },
    hostAliases: {
      opencode: overrides.hostAliases?.opencode ?? {},
      pi: overrides.hostAliases?.pi ?? {},
    },
    runtime: overrides.runtime ?? {},
  };
}

/** Projects the repository `config.toml` into a schema-v2 runtime payload. */
export function buildRuntimeStateFromToml(
  mode = "poly",
  options: {
    repoRoot?: string;
    agentModel?: Record<string, unknown> | null;
  } = {},
): Record<string, unknown> {
  const root = options.repoRoot ?? REPO_ROOT;
  const parsed = parse(
    readFileSync(join(root, "config.toml"), "utf-8"),
  ) as Record<string, any>;
  const profile = parsed.profiles?.[mode] ?? {};
  const rawAgents = (parsed.agents ?? {}) as Record<
    string,
    Record<string, any>
  >;
  const agents: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(rawAgents)) {
    const perms = (entry.permissions ?? {}) as Record<string, unknown>;
    agents[name] = {
      mode: entry.mode,
      tier: entry.tier ?? null,
      color: entry.color ?? null,
      model: options.agentModel ?? null,
      permissions: {
        deny: Array.isArray(perms.deny) ? perms.deny : [],
        skills:
          perms.skills !== null && typeof perms.skills === "object"
            ? perms.skills
            : {},
        rules: Array.isArray(perms.rules) ? perms.rules : [],
      },
    };
  }

  return {
    schemaVersion: 2,
    mode,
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
      opencode: parsed.hosts?.opencode?.provider_aliases ?? {},
      pi: parsed.hosts?.pi?.provider_aliases ?? {},
    },
    runtime: parsed.runtime ?? {},
  };
}

export async function withRuntimeFile(
  contents: string | Record<string, unknown>,
  fn: () => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "zoo-runtime-test-"));
  const path = join(dir, "runtime.json");
  const text =
    typeof contents === "string" ? contents : JSON.stringify(contents);
  writeFileSync(path, text);
  const prev = process.env.ZOO_RUNTIME_FILE;
  process.env.ZOO_RUNTIME_FILE = path;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.ZOO_RUNTIME_FILE;
    else process.env.ZOO_RUNTIME_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function withMissingRuntimeFile(
  fn: () => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "zoo-runtime-missing-"));
  const path = join(dir, "runtime.json");
  const prev = process.env.ZOO_RUNTIME_FILE;
  process.env.ZOO_RUNTIME_FILE = path;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.ZOO_RUNTIME_FILE;
    else process.env.ZOO_RUNTIME_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}
