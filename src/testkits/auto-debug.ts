import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ZdebugExec, ZdebugExecResult } from "../core/ports/autodebug.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

export const ZDEBUG_BINARY = join(
  REPO_ROOT,
  "tools",
  "target",
  "release",
  "zdebug",
);

export function requireZdebugBinary(): string {
  if (!existsSync(ZDEBUG_BINARY)) {
    throw new Error(
      `zdebug release binary not found at ${ZDEBUG_BINARY}; ` +
        "run ./build.sh before the auto-debug e2e tests",
    );
  }
  return ZDEBUG_BINARY;
}

function execZdebug(
  args: readonly string[],
  cwd: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ZdebugExecResult> {
  return new Promise<ZdebugExecResult>((resolve, reject) => {
    execFile(
      requireZdebugBinary(),
      [...args],
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.timeoutMs === undefined
          ? {}
          : { timeout: options.timeoutMs }),
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          stdout: String(stdout),
          stderr: String(stderr),
          exitCode: typeof error?.code === "number" ? error.code : 0,
        });
      },
    );
  });
}

export const zdebugExec: ZdebugExec = (args, cwd, signal) =>
  execZdebug(args, cwd, { signal });

export interface CaseFixture {
  workspace: string;
  caseDir: string;
  objective: string;
  dispose(): void;
}

type Report = Record<string, unknown>;

const FIXTURE_EXEC_TIMEOUT_MS = 60_000;

const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;

async function runZdebug(args: string[], cwd: string): Promise<Report> {
  const result = await execZdebug(args, cwd, {
    timeoutMs: FIXTURE_EXEC_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `zdebug ${args.join(" ")} failed (exit ${result.exitCode}): ` +
        result.stderr,
    );
  }
  const parsed = JSON.parse(result.stdout) as {
    ok?: unknown;
    result?: unknown;
  };
  if (parsed.ok !== true) {
    throw new Error(`zdebug ${args.join(" ")} reported no success`);
  }
  return parsed.result as Report;
}

export async function createCaseFixture(options: {
  verifyCommand: string;
  objective?: string;
  caseId?: string;
  title?: string;
  timeoutMs?: number;
}): Promise<CaseFixture> {
  const workspace = mkdtempSync(join(tmpdir(), "zoo-autodebug-"));
  const caseId = options.caseId ?? "CASE-1";
  const title = options.title ?? "E2E Case";
  const objective = options.objective ?? "支付并发测试间歇失败";
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  await runZdebug(
    [
      "case",
      "init",
      caseId,
      "--title",
      title,
      "--objective",
      objective,
      "--workspace",
      workspace,
      "--json",
    ],
    workspace,
  );
  const caseDir = join(workspace, ".zoo", "debug", caseId);
  await runZdebug(
    [
      "case",
      "update-verify",
      "--case-dir",
      caseDir,
      "--command",
      options.verifyCommand,
      "--timeout",
      String(timeoutMs / 1000),
      "--source",
      "user",
      "--json",
    ],
    workspace,
  );
  return {
    workspace,
    caseDir,
    objective,
    dispose() {
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}
