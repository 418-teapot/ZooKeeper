import type { AutoDebugConfig } from "../config-types.js";

/** One zdebug run: captured output and exit code. */
export interface ZdebugExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Runs zdebug with args in cwd; the signal aborts the run. */
export type ZdebugExec = (
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
) => Promise<ZdebugExecResult>;

/** One listed entry: name and whether it is a directory. */
export interface AutoDebugDirEntry {
  name: string;
  isDirectory: boolean;
}

/** Directory access the auto-debug scan needs from the host. */
export interface AutoDebugFs {
  listDir(path: string): Promise<AutoDebugDirEntry[]>;
}

/** Auto-debug settings, zdebug runner and directory access. */
export interface AutoDebugPort {
  autoDebugConfig: AutoDebugConfig;
  zdebugExec: ZdebugExec;
  autoDebugFs: AutoDebugFs;
}
