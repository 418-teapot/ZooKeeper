import { accessSync, constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { HarnessError } from "./errors.js";

const PI_COMMAND = "pi";

function repoShimDir(repoRoot: string): string {
  return resolve(repoRoot, "node_modules", ".bin");
}

function isRepoShim(entry: string, shimDir: string): boolean {
  return resolve(entry) === shimDir;
}

export type ExecutableProbe = (path: string) => boolean;

export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolvePiBinary(
  options: { repoRoot?: string; path?: string; probe?: ExecutableProbe } = {},
): string {
  const path = options.path ?? process.env.PATH ?? "";
  const probe = options.probe ?? isExecutableFile;
  const shimDir =
    options.repoRoot === undefined ? undefined : repoShimDir(options.repoRoot);
  for (const entry of path.split(delimiter)) {
    if (entry === "") continue;
    if (shimDir !== undefined && isRepoShim(entry, shimDir)) continue;
    const candidate = join(entry, PI_COMMAND);
    if (probe(candidate)) return candidate;
  }
  throw new HarnessError(
    "pi.host_not_found",
    `PATH 中未找到可执行的 ${PI_COMMAND}`,
    `PATH=${path}`,
  );
}
