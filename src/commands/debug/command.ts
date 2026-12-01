import { join } from "node:path";
import type {
  AutoDebugFs,
  ZdebugExec,
  ZdebugExecResult,
} from "../../core/ports/autodebug.js";
import type { MessageInjector } from "../../core/ports/handoff.js";
import type { ToolHost } from "../../core/ports/tool-host.js";
import { log } from "../../utils/logger.js";

const CASE_ROOT = join(".zoo", "debug");

const CASE_ID_PATTERN = /^CASE-(\d+)$/;

/** Upper bound of case-id retries when a concurrent create wins. */
export const MAX_CASE_ID_ATTEMPTS = 100;

/** Host ports and inputs the /debug command needs to open a case. */
export interface DebugCommandOptions {
  zdebugExec: ZdebugExec;
  signal: AbortSignal;
  fs: AutoDebugFs;
  directory: string;
  messageInjector: MessageInjector | undefined;
}

async function nextCaseId(fs: AutoDebugFs, workspace: string): Promise<string> {
  const entries = await fs.listDir(join(workspace, CASE_ROOT));
  let highest = 0;
  for (const entry of entries) {
    if (!entry.isDirectory) continue;
    const match = CASE_ID_PATTERN.exec(entry.name);
    if (match === null) continue;
    const value = Number.parseInt(match[1], 10);
    if (value > highest) highest = value;
  }
  return `CASE-${highest + 1}`;
}

function deriveTitle(objective: string): string {
  return objective.replace(/\s+/gu, " ").trim();
}

function buildInitArgs(
  caseId: string,
  title: string,
  objective: string,
  workspace: string,
): string[] {
  return [
    "case",
    "init",
    caseId,
    "--json",
    "--title",
    title,
    "--objective",
    objective,
    "--workspace",
    workspace,
  ];
}

interface CliError {
  code: string;
  message: string;
}

function parseCliError(stderr: string): CliError | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stderr);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.ok !== false) return null;
  return {
    code: typeof record.code === "string" ? record.code : "",
    message: typeof record.message === "string" ? record.message : "",
  };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function initCase(
  options: DebugCommandOptions,
  objective: string,
): Promise<string> {
  const title = deriveTitle(objective);
  let lastDetail = "";
  for (let attempt = 0; attempt < MAX_CASE_ID_ATTEMPTS; attempt++) {
    const caseId = await nextCaseId(options.fs, options.directory);
    let result: ZdebugExecResult;
    try {
      result = await options.zdebugExec(
        buildInitArgs(caseId, title, objective, options.directory),
        options.directory,
        options.signal,
      );
    } catch (err) {
      throw new Error(
        `无法运行 zdebug：${reasonOf(err)}。请确认 zdebug 已安装并在 PATH 中。`,
      );
    }
    if (result.exitCode === 0) return caseId;
    const cliError = parseCliError(result.stderr);
    if (cliError === null || cliError.code !== "CASE_EXISTS") {
      const detail =
        cliError === null
          ? `退出码 ${result.exitCode}`
          : `${cliError.code} — ${cliError.message}`;
      throw new Error(`创建调试 Case 失败：${detail}`);
    }
    lastDetail = `${cliError.code} — ${cliError.message}`;
  }
  throw new Error(
    `创建调试 Case 失败：连续 ${MAX_CASE_ID_ATTEMPTS} 次遇到 CASE_EXISTS` +
      `（${lastDetail}），请稍后重试。`,
  );
}

/** Startup message that names the new case and asks to start work. */
export function buildStartupText(caseId: string, objective: string): string {
  const caseDir = [".zoo", "debug", caseId].join("/");
  return [
    `【调试 Case ${caseId} 已创建】目录：\`${caseDir}/\``,
    "",
    "调查目标：",
    objective,
    "",
    "请加载 `auto-debug` skill，并立即开始调查：先读取该 skill，",
    "按其纪律经 zdebug 记录假设、实验与证据，调查状态保存在磁盘上。",
  ].join("\n");
}

/**
 * Creates a debug case for the objective and requests investigation.
 * Empty arguments print the usage text instead.
 */
export async function handleDebugCommand(
  toolHost: ToolHost | null | undefined,
  sessionID: string,
  args: string,
  options: DebugCommandOptions,
): Promise<void> {
  const objective = args;
  if (objective.trim() === "") {
    await toolHost?.notify(
      sessionID,
      [
        "━━  用法 ━━",
        "",
        "/debug <调查目标>",
        "",
        "将调查目标原文作为 objective 创建一个调试 Case，",
        "并立即开始自主调查。",
      ].join("\n"),
    );
    return;
  }

  const caseId = await initCase(options, objective);

  if (options.messageInjector === undefined) {
    await reportInjectFailure(
      toolHost,
      sessionID,
      caseId,
      "宿主未提供消息注入能力",
    );
    return;
  }

  try {
    await options.messageInjector.inject(
      sessionID,
      buildStartupText(caseId, objective),
    );
  } catch (err) {
    log.warn({
      hook: "debug-command",
      event: "inject_failed",
      sessionId: sessionID,
      caseId,
      error: reasonOf(err),
    });
    await reportInjectFailure(toolHost, sessionID, caseId, reasonOf(err));
    return;
  }

  await toolHost?.notify(
    sessionID,
    `已创建调试 Case ${caseId}，已请求立即开始调查。`,
  );
}

async function reportInjectFailure(
  toolHost: ToolHost | null | undefined,
  sessionID: string,
  caseId: string,
  reason: string,
): Promise<void> {
  const text =
    `已创建调试 Case ${caseId}，但未能自动启动调查：${reason}。` +
    "请手动加载 `auto-debug` skill 继续。";
  await toolHost?.notify(sessionID, text);
  toolHost?.toast?.(sessionID, { source: "debug", level: "warning", text });
}
