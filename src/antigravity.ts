import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AntigravityCompileInput,
  type AntigravityCompileOutput,
  compileAntigravityPlugin,
} from "./adapters/antigravity/compile.js";

export type {
  AntigravityAgentConfig,
  AntigravityCompileInput,
  AntigravityCompileOutput,
} from "./adapters/antigravity/compile.js";
export { compileAntigravityPlugin } from "./adapters/antigravity/compile.js";

/** Returns true when this module is executed directly as a CLI entrypoint. */
export function isDirectEntrypoint(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}

/** Parses JSON compile input and runs the pure Antigravity compiler. */
export function runAntigravityCompileJson(
  rawJson: string,
): AntigravityCompileOutput {
  const input = JSON.parse(rawJson) as AntigravityCompileInput;
  return compileAntigravityPlugin(input);
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  const raw = readFileSync(0, "utf-8");
  const output = runAntigravityCompileJson(raw);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
