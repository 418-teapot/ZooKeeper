import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileAntigravityBundle } from "./adapters/antigravity/compile.js";
import type {
  AntigravityCompileInput,
  BundlePlan,
} from "./adapters/antigravity/types.js";

export { compileAntigravityBundle } from "./adapters/antigravity/compile.js";
export type {
  AntigravityAgentConfig,
  AntigravityCompileInput,
  BundleDelta,
  BundlePlan,
  CleanSpec,
  PluginComponent,
  SummaryItem,
} from "./adapters/antigravity/types.js";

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
  const input = JSON.parse(rawJson) as AntigravityCompileInput;
  return compileAntigravityBundle(input);
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  const raw = readFileSync(0, "utf-8");
  const output = await runAntigravityCompileJson(raw);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
