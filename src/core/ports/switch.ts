/** Outcome of switching a session's primary agent. */
export interface SwitchResult {
  readonly removed: readonly string[];
}

/** Host capability for reading and switching the session's primary agent. */
export interface SwitchHost {
  getPrimary(sessionID: string): string | undefined;
  switchPrimary(
    sessionID: string,
    name: string,
    deniedTools: readonly string[],
  ): Promise<SwitchResult>;
}

/** Host surface used to switch the primary agent. */
export interface SwitchPort {
  switchHost: SwitchHost;
}
