import { spawn } from "node:child_process";
import type {
  ZdebugExec,
  ZdebugExecResult,
} from "../../core/ports/autodebug.js";

const ZDEBUG_BINARY = "zdebug";

/** Runs the zdebug CLI; an aborted signal rejects with its reason. */
export const defaultZdebugExec: ZdebugExec = (args, cwd, signal) =>
  new Promise<ZdebugExecResult>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const child = spawn(ZDEBUG_BINARY, [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (signal.aborted) return;
      reject(err);
    });
    child.on("close", (code) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      resolve({ stdout, stderr, exitCode: code ?? -1 });
    });
  });
