/** Workspace directory and agent lookups provided by the host. */
export interface SessionPort {
  directory: string;
  resolveAgent: (sessionID: string) => string | undefined;
  resolveCallerAgent: (sessionID: string) => Promise<string | undefined>;
}
