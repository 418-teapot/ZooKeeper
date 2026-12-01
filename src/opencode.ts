import config from "../config.toml" with { type: "toml" };
import { openCodeProcessState } from "./adapters/opencode/process.js";
import {
  createOpenCodeRuntime,
  type OpenCodeStartOverrides,
  type OpenCodeStartPublication,
} from "./adapters/opencode/publisher.js";
import { initPluginLogger } from "./core/config-parse.js";
import { createConfigScope } from "./core/config-snapshot.js";
import { MAIN_ORIGIN, startRuntime } from "./core/runtime.js";

/** Starts the OpenCode runtime and returns its start publication. */
export async function buildPlugin(
  input: any,
  zooConfig: any,
  rawConfig?: any,
  overrides?: OpenCodeStartOverrides,
): Promise<OpenCodeStartPublication> {
  initPluginLogger(zooConfig, "opencode");
  const scope = createConfigScope(zooConfig, rawConfig);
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

/** OpenCode server entry: builds the plugin from the bundled config. */
export async function zookeeper(input: any) {
  return buildPlugin(input, (config as any).zoo ?? {}, config as any);
}

/** OpenCode plugin module: the id and the server hook the host loads. */
export default { id: "zookeeper", server: zookeeper };
