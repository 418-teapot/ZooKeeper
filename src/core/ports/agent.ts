import type { AgentModeMap } from "../config-types.js";
import type { AgentPermissionMap } from "../permissions/deny-tools.js";

/** Per-agent mode and denied tools, provided by the host adapter. */
export interface AgentPort {
  agentModes: AgentModeMap;
  agentPermissions: AgentPermissionMap;
}
