import { basename, join } from "node:path";
import type { Decision } from "../../core/loop/index.js";
import type { AutoDebugFs, ZdebugExec } from "../../core/ports/autodebug.js";
import { isRecord } from "../../core/records.js";
import { log } from "../../utils/logger.js";

/** Why the auto-debug loop stays silent for this round. */
export type AutoDebugSilenceReason =
  | "no-case"
  | "discovery-error"
  | "closed"
  | "no-verify"
  | "converged"
  | "cancelled"
  | "verify-error";

/** Wake or silence decision the auto-debug loop returns each round. */
export type AutoDebugDecision = Decision<AutoDebugSilenceReason>;

/** Host ports that read the case tree and run the zdebug CLI. */
export interface AutoDebugPorts {
  zdebugExec: ZdebugExec;
  fs: AutoDebugFs;
}

/** Workspace and session the decision applies to. */
export interface AutoDebugContext {
  workspace: string;
  sessionID: string;
  signal: AbortSignal;
}

/** Verify criterion of a case: experiment id plus its timeout. */
export interface CaseVerify {
  experiment: string;
  timeoutMs: number;
}

/** Rerun facts the wake text reports back to the agent. */
export interface WakeFacts {
  caseId: string;
  experiment: string;
  attemptId: string;
  exitCode: number;
}

const CASE_ROOT = join(".zoo", "debug");

const CASE_ID_PATTERN = /^CASE-(\d+)$/;

/** Instruction to keep working until the verify experiment passes. */
export const CONTINUE_DIRECTIVE =
  "继续调查并修复，直到验证实验通过（退出码为 0）。" +
  "不要以自述判断完成：收敛由外部验证判据决定。";

/** Instruction to keep claims, experiments, and evidence on disk. */
export const ZDEBUG_REMINDER =
  "继续经 zdebug 记录你的假设、实验与证据" +
  "（claim / experiment / evidence），调查状态保存在磁盘上，" +
  "不依赖对话记忆。";

type Discovery = { kind: "none" } | { kind: "found"; caseDir: string };

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function verifyError(): AutoDebugDecision {
  return { kind: "silence", reason: "verify-error" };
}

function cancelled(): AutoDebugDecision {
  return { kind: "silence", reason: "cancelled" };
}

async function discoverCase(
  fs: AutoDebugFs,
  workspace: string,
): Promise<Discovery> {
  const root = join(workspace, CASE_ROOT);
  const entries = await fs.listDir(root);
  let newest = -1;
  let caseDir: string | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const match = CASE_ID_PATTERN.exec(entry.name);
    if (match === null) continue;
    const value = Number.parseInt(match[1], 10);
    if (value <= 0) continue;
    if (value > newest) {
      newest = value;
      caseDir = join(root, entry.name);
    }
  }
  if (caseDir === null) return { kind: "none" };
  return { kind: "found", caseDir };
}

function parseReport(stdout: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.ok !== true) return null;
  return isRecord(parsed.result) ? parsed.result : null;
}

function readVerify(value: unknown): CaseVerify | null {
  if (!isRecord(value)) return null;
  const experiment = value.experiment;
  if (typeof experiment !== "string") return null;
  const timeoutMs = value.timeout_ms;
  if (!isPositiveInteger(timeoutMs)) return null;
  return { experiment, timeoutMs };
}

interface VerifyRun {
  attemptId: string;
  exitCode: number;
}

function readRunResult(stdout: string): VerifyRun | null {
  const result = parseReport(stdout);
  if (result === null) return null;
  if (typeof result.exit_code !== "number") return null;
  return {
    attemptId: typeof result.attempt_id === "string" ? result.attempt_id : "",
    exitCode: result.exit_code,
  };
}

/** Wake text that tells the agent to resume from the on-disk state. */
export function renderWakeText(facts: WakeFacts): string {
  const summaryPath = join(CASE_ROOT, facts.caseId, "summary.md");
  const attempt = facts.attemptId === "" ? "(未记录)" : facts.attemptId;
  return [
    "【自动调试循环】验证判据重跑后仍未通过，请继续调查。",
    "",
    `判据重跑结果：实验 ${facts.experiment}、Attempt ${attempt}、退出码 ${facts.exitCode}。`,
    "",
    "## 恢复现状",
    "先运行 `zdebug case status`，再读取 " +
      `\`${summaryPath}\`，据磁盘状态恢复调查现状。`,
    "",
    "## 续写指令",
    CONTINUE_DIRECTIVE,
    "",
    "## 记录提醒",
    ZDEBUG_REMINDER,
  ].join("\n");
}

/**
 * Reruns the case verify experiment. Exit code 1 wakes the agent; code 0 or
 * a probe failure stays silent.
 */
export async function decide(
  ports: AutoDebugPorts,
  context: AutoDebugContext,
): Promise<AutoDebugDecision> {
  const { signal } = context;
  let discovery: Discovery;
  try {
    discovery = await discoverCase(ports.fs, context.workspace);
  } catch (err) {
    if (signal.aborted) return cancelled();
    log.warn({
      hook: "auto-debug",
      event: "discovery_error",
      sessionId: context.sessionID,
      error: String(err),
    });
    return { kind: "silence", reason: "discovery-error" };
  }
  if (signal.aborted) return cancelled();
  if (discovery.kind === "none") {
    return { kind: "silence", reason: "no-case" };
  }

  const caseDir = discovery.caseDir;
  let verify: CaseVerify;
  try {
    const report = await ports.zdebugExec(
      ["case", "status", "--json", "--case-dir", caseDir],
      context.workspace,
      signal,
    );
    if (signal.aborted) return cancelled();
    if (report.exitCode !== 0) return verifyError();
    const result = parseReport(report.stdout);
    if (result === null) return verifyError();
    if (result.lifecycle === "CLOSED") {
      return { kind: "silence", reason: "closed" };
    }
    const parsed = readVerify(result.verify);
    if (parsed === null) return { kind: "silence", reason: "no-verify" };
    verify = parsed;
  } catch (err) {
    if (signal.aborted) return cancelled();
    log.warn({
      hook: "auto-debug",
      event: "status_probe_error",
      sessionId: context.sessionID,
      error: String(err),
    });
    return verifyError();
  }

  let run: VerifyRun | null;
  try {
    const report = await ports.zdebugExec(
      ["experiment", "run", verify.experiment, "--json", "--case-dir", caseDir],
      context.workspace,
      signal,
    );
    if (signal.aborted) return cancelled();
    if (report.exitCode !== 0) return verifyError();
    run = readRunResult(report.stdout);
  } catch (err) {
    if (signal.aborted) return cancelled();
    log.warn({
      hook: "auto-debug",
      event: "experiment_run_error",
      sessionId: context.sessionID,
      error: String(err),
    });
    return verifyError();
  }

  if (run === null) return verifyError();
  if (run.exitCode === 0) {
    return { kind: "silence", reason: "converged" };
  }
  if (run.exitCode === 1) {
    return {
      kind: "wake",
      text: renderWakeText({
        caseId: basename(caseDir),
        experiment: verify.experiment,
        attemptId: run.attemptId,
        exitCode: run.exitCode,
      }),
    };
  }
  return verifyError();
}
