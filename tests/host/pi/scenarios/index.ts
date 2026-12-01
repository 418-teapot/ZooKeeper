import type { ScenarioDefinition } from "../harness/scenario-runtime.js";
import { askVisibility } from "./ask-visibility.js";
import { compressionTools } from "./compression-tools.js";
import { contextPipeline } from "./context-pipeline.js";
import { forkInheritance } from "./fork-inheritance.js";
import { nestedSubagent } from "./nested-subagent.js";
import { primarySwitch } from "./primary-switch.js";
import { reloadIdempotency } from "./reload-idempotency.js";
import { sessionIsolation } from "./session-isolation.js";
import { shutdown } from "./shutdown.js";
import { startupTodo } from "./startup-todo.js";
import { subagentSdk } from "./subagent-sdk.js";
import { subagentTimeout } from "./subagent-timeout.js";

export const SCENARIOS: ScenarioDefinition[] = [
  startupTodo,
  sessionIsolation,
  reloadIdempotency,
  forkInheritance,
  subagentSdk,
  nestedSubagent,
  subagentTimeout,
  shutdown,
  contextPipeline,
  compressionTools,
  primarySwitch,
  askVisibility,
];
