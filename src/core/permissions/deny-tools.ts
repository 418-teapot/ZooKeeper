import { isRecord } from "../records.js";

/** Denied canonical tool verbs per agent, as read from config. */
export type AgentPermissionMap = Record<string, string[]>;

/** Collects unique denied verbs from `permissions.deny`, sorted. */
export function extractDeniedTools(permissions: unknown): string[] {
  if (!isRecord(permissions) || !Array.isArray(permissions.deny)) {
    return [];
  }

  const denied = new Set<string>();
  for (const item of permissions.deny) {
    if (typeof item === "string" && item.length > 0) {
      denied.add(item);
    }
  }
  return [...denied].sort();
}
