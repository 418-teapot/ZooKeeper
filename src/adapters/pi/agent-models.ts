import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../../utils/logger.js";

/** Location of the pi agent model map under the user home. */
export const AGENTS_JSON_PATH = join(homedir(), ".pi", "agent", "agents.json");

/** Maps agent names to `provider/model` pairs; invalid JSON yields none. */
export function parseAgentsJson(
  text: string,
  path: string = AGENTS_JSON_PATH,
): Record<string, string> {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    log.warn({
      hook: "config",
      event: "agents_json_invalid",
      path,
      reason: "invalid-json",
    });
    return {};
  }
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    log.warn({
      hook: "config",
      event: "agents_json_invalid",
      path,
      reason: "non-object-root",
    });
    return {};
  }
  const agents = (root as Record<string, unknown>).agents;
  if (agents === null || typeof agents !== "object" || Array.isArray(agents)) {
    log.warn({
      hook: "config",
      event: "agents_json_invalid",
      path,
      reason: "non-object-agents",
    });
    return {};
  }
  const map: Record<string, string> = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const provider = record.provider;
    const model = record.model;
    if (
      typeof provider !== "string" ||
      provider.length === 0 ||
      typeof model !== "string" ||
      model.length === 0
    ) {
      continue;
    }
    map[name] = `${provider}/${model}`;
  }
  return map;
}

/** Loads the agent model map from disk; a missing file yields none. */
export function loadAgentsJson(
  path: string = AGENTS_JSON_PATH,
): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return {};
  }
  return parseAgentsJson(text, path);
}
