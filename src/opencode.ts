import { openCodeProcessState } from "./adapters/opencode/process.js";
import {
  createOpenCodeRuntime,
  type OpenCodeStartOverrides,
  type OpenCodeStartPublication,
} from "./adapters/opencode/publisher.js";
import { initPluginLogger } from "./core/config-parse.js";
import { createConfigScope } from "./core/config-snapshot.js";
import { MAIN_ORIGIN, startRuntime } from "./core/runtime.js";
import { loadRuntimeFile } from "./core/runtime-file.js";
import { ensureLogger } from "./utils/logger.js";

/** Starts the OpenCode runtime and returns its start publication. */
export async function buildPlugin(
  input: any,
  runtimeConfig: any,
  rawConfig?: any,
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
        pluginInput: input,
        ...(overrides === undefined ? {} : { overrides }),
      }),
  });
  return handle.publication;
}

/** OpenCode server entry: builds the plugin from `~/.zoo/runtime.json`. */
export async function zookeeper(input: any) {
  ensureLogger("opencode");
  const state = loadRuntimeFile();
  return buildPlugin(input, state?.runtime ?? {}, state ?? {});
}

/** OpenCode plugin module: the id and the server hook the host loads. */
export default { id: "zookeeper", server: zookeeper };
