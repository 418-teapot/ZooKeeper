import type { SubagentDriver } from "../subagent/driver.js";
import type { RunRegistry } from "../subagent/registry.js";

/** Registry writes open to the subagent tools. */
export type RunWrites = Pick<RunRegistry, "start" | "update" | "finish">;

/** Subagent writes, driver, per-agent models and the run timeout. */
export interface SubagentPort {
  runs: RunWrites;
  subagentDriver: SubagentDriver;
  subagentModels: Record<string, string>;
  subagentTimeoutSeconds: number;
}
