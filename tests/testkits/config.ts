import type { OpenCodeStartPublication } from "../../src/adapters/opencode/publisher.js";
import {
  createOpenCodeHistoryFetcher,
  createOpenCodeToolHost,
  type OpenCodeToolHostSession,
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
import {
  createFakeOpenCodeContext,
  type FakeOpenCodeContextOptions,
} from "./opencode-v2.js";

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

export async function makePlugin(
  options: FakeOpenCodeContextOptions = {},
): Promise<{
  publication: OpenCodeStartPublication;
  fake: ReturnType<typeof createFakeOpenCodeContext>;
}> {
  const fake = createFakeOpenCodeContext({
    agents: { dolphin: { mode: "primary" } },
    ...options,
  });
  const publication = await buildPlugin(fake.ctx, POLY_RUNTIME, POLY_RAW);
  return { publication, fake };
}

export function composeToolHooks(
  client: { session?: OpenCodeToolHostSession } | undefined,
  contextConfig: ContextPruningConfig,
  tools: string[],
): Record<string, ToolContribution> | undefined {
  const resolveAgent = (): string | undefined => undefined;
  const profile: ModeProfile = {
    name: "test",
    agents: [],
    skills: [],
    hooks: [],
    tools,
    commands: [],
  };
  const deps: Partial<Capabilities> = {
    limits: {},
    contextConfig,
    directory: "",
    resolveAgent,
    contextRuntime: createContextRuntime(),
    toolHost: createOpenCodeToolHost(client?.session, resolveAgent),
    fetchHistory: createOpenCodeHistoryFetcher(client?.session),
  };
  const { composed } = assembleForTest(profile, REGISTRY, deps);
  return Object.keys(composed.tools).length > 0 ? composed.tools : undefined;
}
