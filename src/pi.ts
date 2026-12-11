import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolvePiAgentModels } from "./adapters/pi/agent-models.js";
import { createPiScope, loadConfig } from "./adapters/pi/config.js";
import { piProcessState } from "./adapters/pi/process.js";
import { createPiRuntime } from "./adapters/pi/publisher.js";
import type { ExtensionAPI } from "./adapters/pi/types.js";
import { initPluginLogger } from "./core/config-parse.js";
import { MAIN_ORIGIN, startRuntime } from "./core/runtime.js";
import { ensureLogger } from "./utils/logger.js";

const ENTRY_PATH = realpathSync(fileURLToPath(import.meta.url));

/** pi extension entry: starts a runtime bound to the pi host API. */
export async function zookeeperPi(pi: ExtensionAPI): Promise<void> {
  ensureLogger("pi");
  const rawConfig = loadConfig();
  const runtimeConfig = rawConfig.runtime ?? {};
  initPluginLogger(runtimeConfig, "pi");
  const scope = createPiScope({
    runtimeConfig,
    rawConfig,
    subagentModels: resolvePiAgentModels(rawConfig),
  });
  const process = piProcessState();
  await startRuntime({
    scope,
    origin: MAIN_ORIGIN,
    createRuntime: ({ scope: startScope, origin }) =>
      createPiRuntime({
        scope: startScope,
        origin,
        process,
        pi,
        overrides: { entryPath: ENTRY_PATH },
      }),
  });
}

/** Default pi extension export; equals `zookeeperPi`. */
export default zookeeperPi;
