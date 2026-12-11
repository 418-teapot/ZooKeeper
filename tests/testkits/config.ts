import { assembleProfileHooks } from "../../src/adapters/opencode/profile-hooks.js";
import {
  createV1HistoryFetcher,
  createV1ToolHost,
} from "../../src/adapters/opencode/tool-host.js";
import type {
  ContextPruningConfig,
  ModeProfile,
} from "../../src/core/config-types.js";
import { createContextRuntime } from "../../src/core/context/runtime.js";
import type { Capabilities } from "../../src/core/ports/index.js";
import type { ToolContribution } from "../../src/core/unit.js";
import { buildPlugin } from "../../src/opencode.js";
import { REGISTRY } from "../../src/registry.js";
import { assembleForTest } from "./compose.js";

export const POLY_RUNTIME: Record<string, unknown> = {
  fetch: {
    timeout: 30,
    max_timeout: 300,
    max_response_mb: 5,
    max_redirects: 10,
  },
  context: {
    active_messages: 20,
    active_tokens: 20000,
    released_percent: 10,
    dedup: { min_messages: 20, threshold_context: 100000, protected_tools: [] },
    purge_errors: {
      min_messages: 20,
      threshold_context: 100000,
      protected_tools: [],
    },
    compress: {
      threshold_tokens: 2000,
      max_ranges: 8,
    },
    decompress: { max_fill_percent: 90 },
  },
};

export const POLY_RAW: Record<string, unknown> = {
  mode: "poly",
  profile: {
    agents: ["dolphin"],
    tools: ["compress", "decompress"],
  },
  agents: { dolphin: { mode: "primary" } },
};

export function polyHostConfig(): Record<string, any> {
  const modes = POLY_RAW.agents as Record<string, { mode: string }>;
  const agent: Record<string, any> = {};
  for (const [name, { mode }] of Object.entries(modes)) agent[name] = { mode };
  return { agent };
}

export function withHostConfig(
  client: unknown = {},
  config: Record<string, any> = polyHostConfig(),
): Record<string, any> {
  return {
    ...(client as Record<string, any>),
    config: { get: async () => ({ data: config }) },
  };
}

export function makePlugin(client: unknown = {}): Promise<Record<string, any>> {
  return buildPlugin(
    { client: withHostConfig(client) },
    POLY_RUNTIME,
    POLY_RAW,
  ) as Promise<Record<string, any>>;
}

function toolAssembly(
  client: any,
  contextConfig: ContextPruningConfig,
  tools: string[],
): { profile: ModeProfile; deps: Partial<Capabilities> } {
  const resolveAgent = (): string | undefined => undefined;
  return {
    profile: {
      name: "test",
      agents: [],
      skills: [],
      hooks: [],
      tools,
      commands: [],
    },
    deps: {
      limits: {},
      contextConfig,
      directory: "",
      resolveAgent,
      contextRuntime: createContextRuntime(),
      toolHost: createV1ToolHost(client, resolveAgent),
      fetchHistory: createV1HistoryFetcher(client),
    },
  };
}

export function composeToolHooks(
  client: any,
  contextConfig: ContextPruningConfig,
  tools: string[],
): Record<string, ToolContribution> | undefined {
  const { profile, deps } = toolAssembly(client, contextConfig, tools);
  const { composed, selection } = assembleForTest(profile, REGISTRY, deps);
  return assembleProfileHooks(composed, deps, selection, []).tool;
}

export async function applyToolConfigHook(
  config: Record<string, any>,
  tools: string[],
): Promise<void> {
  const { profile, deps } = toolAssembly(
    {},
    { dedup: {}, purgeErrors: {} },
    tools,
  );
  const { composed, selection } = assembleForTest(profile, REGISTRY, deps);
  await assembleProfileHooks(composed, deps, selection, []).config(config);
}
