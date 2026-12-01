/** Host operations a switch performs: tools, primary, new session. */
export interface SwitchHost {
  getBaselineTools(): string[] | undefined;
  setActiveTools(toolNames: string[]): void;
  getPrimary(sessionID: string): string | undefined;
  setPrimary(sessionID: string, name: string | undefined): void;
  newSession(options: {
    parentSession?: string;
    withSession?: (ops: SwitchNewSessionOps) => void | Promise<void>;
  }): Promise<{ cancelled: boolean }>;
}

/** Host operations available while the new session starts. */
export interface SwitchNewSessionOps {
  setWidget(key: string, lines: string[] | undefined): void;
  setActiveTools(toolNames: string[]): void;
}

/** Host surface used to switch the primary agent. */
export interface SwitchPort {
  switchHost: SwitchHost;
}
