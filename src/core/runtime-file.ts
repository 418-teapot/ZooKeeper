import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../utils/logger.js";
import { isRecord } from "./records.js";

const SCHEMA_VERSION = 2;

/** Resolves the runtime state file path via `ZOO_RUNTIME_FILE` or `~/.zoo/runtime.json`. */
export function resolveRuntimeFilePath(): string {
  const override = process.env.ZOO_RUNTIME_FILE?.trim();
  if (override) return override;
  return join(homedir(), ".zoo", "runtime.json");
}

function warnRuntimeFileInvalid(
  path: string,
  reason: string,
  extra?: Record<string, unknown>,
): void {
  log.warn({
    hook: "config",
    event: "runtime_file_invalid",
    path,
    reason,
    ...extra,
  });
}

/** Parses and validates a schema-v2 runtime JSON string; invalid input returns null. */
export function parseRuntimeFile(
  text: string,
  path: string = resolveRuntimeFilePath(),
): Record<string, unknown> | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    warnRuntimeFileInvalid(path, "malformed");
    return null;
  }
  if (!isRecord(data)) {
    warnRuntimeFileInvalid(path, "not-object");
    return null;
  }
  if (data.schemaVersion !== SCHEMA_VERSION) {
    warnRuntimeFileInvalid(path, "unsupported-schema", {
      schemaVersion: data.schemaVersion,
    });
    return null;
  }
  return data;
}

/** Loads and validates `runtime.json` from disk; missing or invalid yields null. */
export function loadRuntimeFile(path?: string): Record<string, unknown> | null {
  const filePath = path ?? resolveRuntimeFilePath();
  let text: string;
  try {
    text = readFileSync(filePath, "utf-8");
  } catch {
    warnRuntimeFileInvalid(filePath, "unreadable");
    return null;
  }
  return parseRuntimeFile(text, filePath);
}
