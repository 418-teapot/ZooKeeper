/** Returns a non-blank session id string or null when missing. */
export function normalizeSessionID(sessionID: unknown): string | null {
  return typeof sessionID !== "string"
    ? null
    : sessionID.trim() === ""
      ? null
      : sessionID;
}
