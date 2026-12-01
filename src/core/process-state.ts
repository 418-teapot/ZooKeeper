import { SessionAgentRegistry } from "./session/agent.js";
import { createRunRegistry, type RunRegistry } from "./subagent/registry.js";

/** Per-process registries shared by every session of the host. */
export interface ProcessState {
  readonly sessionAgents: SessionAgentRegistry;
  readonly runs: RunRegistry;
}

/** Builds empty registries; call once per host process. */
export function createProcessState(): ProcessState {
  return {
    sessionAgents: new SessionAgentRegistry(),
    runs: createRunRegistry(),
  };
}
