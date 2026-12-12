import { Plugin } from "@opencode/plugin";
import { openCodeProcessState } from "./adapters/opencode/process.js";
import {
  createOpenCodeRuntime,
  type OpenCodePluginContext,
  type OpenCodeStartOverrides,
  type OpenCodeStartPublication,
} from "./adapters/opencode/publisher.js";
import { initPluginLogger } from "./core/config-parse.js";
import { createConfigScope } from "./core/config-snapshot.js";
import { MAIN_ORIGIN, startRuntime } from "./core/runtime.js";
import { loadRuntimeFile } from "./core/runtime-file.js";
import { ensureLogger } from "./utils/logger.js";

/** Starts the OpenCode V2 runtime and returns its start publication. */
export async function buildPlugin(
  ctx: OpenCodePluginContext,
  runtimeConfig: unknown,
  rawConfig?: unknown,
  overrides?: OpenCodeStartOverrides,
): Promise<OpenCodeStartPublication> {
  initPluginLogger(runtimeConfig, "opencode");
  const scope = createConfigScope(runtimeConfig, rawConfig);
  const process = openCodeProcessState();
  const handle = await startRuntime({
    scope,
    origin: MAIN_ORIGIN,
    createRuntime: ({ scope: startScope }) =>
      createOpenCodeRuntime({
        scope: startScope,
        process,
        pluginInput: ctx,
        ...(overrides === undefined ? {} : { overrides }),
      }),
  });
  return handle.publication;
}

/** OpenCode V2 server entry: builds the plugin from `~/.zoo/runtime.json`. */
export async function setupOpenCodePlugin(
  ctx: Plugin.Context,
): Promise<() => Promise<void>> {
  ensureLogger("opencode");
  const state = loadRuntimeFile();
  const publication = await buildPlugin(ctx, state?.runtime ?? {}, state ?? {});
  return publication.cleanup;
}

/** OpenCode 2 plugin definition loaded by the host runtime. */
export default Plugin.define({
  id: "zookeeper",
  setup: setupOpenCodePlugin,
});
