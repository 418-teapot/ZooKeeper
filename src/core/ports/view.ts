/** Presents rendered lines for a session in the host UI. */
export interface ViewHost {
  present(sessionID: string, lines: readonly string[]): void;
}

/** Host view used by the view command. */
export interface ViewPort {
  viewHost: ViewHost;
}
