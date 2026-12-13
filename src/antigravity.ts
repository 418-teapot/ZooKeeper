import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileAntigravityBundle } from "./adapters/antigravity/compile.js";
import type {
  AntigravityCompileInput,
  BundlePlan,
} from "./adapters/antigravity/types.js";
import { isRecord } from "./core/records.js";
import { silenceLogger } from "./utils/logger.js";

export { compileAntigravityBundle } from "./adapters/antigravity/compile.js";
export type {
  AntigravityAgentConfig,
  AntigravityAgentPermissions,
  AntigravityCompileInput,
  AntigravityRuntimeProfile,
  AntigravityRuntimeState,
  BundleDelta,
  BundlePlan,
  CleanSpec,
  PluginComponent,
  SummaryItem,
} from "./adapters/antigravity/types.js";

const RUNTIME_SCHEMA_VERSION = 2;

function validateCompileInput(parsed: unknown): AntigravityCompileInput {
  if (!isRecord(parsed)) {
    throw new Error("Antigravity compile input must be a JSON object");
  }
  if (typeof parsed.projectDir !== "string" || parsed.projectDir.length === 0) {
    throw new Error("Antigravity compile input missing valid projectDir");
  }
  const state = parsed.runtimeState;
  if (!isRecord(state)) {
    throw new Error("Antigravity compile input missing runtimeState object");
  }
  if (state.schemaVersion !== RUNTIME_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported runtimeState schemaVersion: ${JSON.stringify(state.schemaVersion)}`,
    );
  }
  if (typeof state.mode !== "string" || state.mode.trim().length === 0) {
    throw new Error("Antigravity runtimeState missing valid mode");
  }
  if (!isRecord(state.profile)) {
    throw new Error("Antigravity runtimeState missing profile object");
  }
  if (!isRecord(state.agents)) {
    throw new Error("Antigravity runtimeState missing agents object");
  }
  return parsed as unknown as AntigravityCompileInput;
}

export function isDirectEntrypoint(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}

export async function runAntigravityCompileJson(
  rawJson: string,
): Promise<BundlePlan> {
  const input = validateCompileInput(JSON.parse(rawJson));
  return compileAntigravityBundle(input);
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  silenceLogger();
  const raw = readFileSync(0, "utf-8");
  const output = await runAntigravityCompileJson(raw);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
