import { isRecord } from "../../core/records.js";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolves `agent -> "provider/id"` from `runtime.json`'s `agents` and
 * `hostAliases.pi`. Unaliased builtin providers are skipped (fail-closed).
 */
export function resolvePiAgentModels(
  rawConfig: unknown,
): Record<string, string> {
  if (!isRecord(rawConfig)) return {};
  const agents = rawConfig.agents;
  if (!isRecord(agents)) return {};

  const hostAliases = isRecord(rawConfig.hostAliases)
    ? rawConfig.hostAliases
    : undefined;
  const piAliases =
    hostAliases !== undefined && isRecord(hostAliases.pi)
      ? hostAliases.pi
      : undefined;

  const map: Record<string, string> = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (!isRecord(entry)) continue;
    const model = entry.model;
    if (!isRecord(model)) continue;

    const { provider, id, kind } = model;
    if (
      !isNonEmptyString(provider) ||
      !isNonEmptyString(id) ||
      !isNonEmptyString(kind)
    ) {
      continue;
    }

    const alias = piAliases?.[provider];
    let resolvedProvider: string;
    if (isNonEmptyString(alias)) {
      resolvedProvider = alias;
    } else if (kind === "builtin") {
      continue;
    } else {
      resolvedProvider = provider;
    }

    map[name] = `${resolvedProvider}/${id}`;
  }
  return map;
}
