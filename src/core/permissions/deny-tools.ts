/** Denied tool names per agent, as read from host config. */
export type AgentPermissionMap = Record<string, string[]>;

/** Collects tool names marked deny, sorted; other values are ignored. */
export function extractDeniedTools(permission: unknown): string[] {
  if (
    permission === null ||
    typeof permission !== "object" ||
    Array.isArray(permission)
  ) {
    return [];
  }

  const denied: string[] = [];
  for (const [key, value] of Object.entries(
    permission as Record<string, unknown>,
  )) {
    if (value === "deny") denied.push(key);
  }
  return denied.sort();
}
