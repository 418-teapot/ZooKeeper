import type { RetainedSessionResource } from "./resources.js";

/** Session to agent bindings; the host binds, the core resolves. */
export class SessionAgentRegistry {
  private readonly bindings = new Map<string, string>();

  bind(sessionID: string, agentName: string): void {
    this.bindings.set(sessionID, agentName);
  }

  resolve(sessionID: string): string | undefined {
    return this.bindings.get(sessionID);
  }

  delete(sessionID: string): void {
    this.bindings.delete(sessionID);
  }

  clear(): void {
    this.bindings.clear();
  }
}

/** Deletes the binding when the session is deleted for good. */
export function createSessionAgentResource(
  registry: SessionAgentRegistry,
): RetainedSessionResource {
  return {
    name: "sessionAgent",
    runtime: "retain",
    delete: (sessionID) => registry.delete(sessionID),
  };
}
