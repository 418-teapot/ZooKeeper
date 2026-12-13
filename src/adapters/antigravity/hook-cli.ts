import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultAutoDebugFs } from "../../core/autodebug/workspace-fs.js";
import { defaultZdebugExec } from "../../core/autodebug/zdebug-exec.js";
import { evaluateEditRules } from "../../core/permissions/edit-rules.js";
import type {
  EditRule,
  ShellRule,
} from "../../core/permissions/permission-rules.js";
import { evaluateShellRules } from "../../core/permissions/shell-rules.js";
import {
  JSON_ERROR_REMINDER,
  JSON_ERROR_REMINDER_MARKER,
} from "../../core/prompts.js";
import { isRecord } from "../../core/records.js";
import { recoverJsonError } from "../../core/recovery.js";
import type { TodoSource } from "../../core/todo/source.js";
import {
  type AutoDebugPorts,
  decide as decideAutoDebug,
} from "../../hooks/auto-debug/decide.js";
import { nudgeDirectWork } from "../../hooks/direct-work-nudge/hook.js";
import { nudgePostSubagent } from "../../hooks/post-subagent-nudge/hook.js";
import { judgeSubagentPrompt } from "../../hooks/subagent-prompt/hook.js";
import { decide as decideTodoContinuation } from "../../hooks/todo-continuation/decide.js";
import { silenceLogger } from "../../utils/logger.js";
import {
  hasTrailingSubagentMessage,
  readLatestTodosFromTranscript,
} from "./transcript.js";
import type {
  AntigravityAgentHookConfig,
  AntigravityHookConfig,
} from "./types.js";

declare const __ZOO_HOOK_CONFIG__: AntigravityHookConfig | undefined;

export interface HookDecisionAllow {
  readonly decision: "allow";
}

export interface HookDecisionAsk {
  readonly decision: "ask";
  readonly reason: string;
}

export interface HookDecisionDeny {
  readonly decision: "deny";
  readonly reason: string;
}

export interface HookDecisionContinue {
  readonly decision: "continue";
  readonly reason: string;
}

export type HookDecision =
  | HookDecisionAllow
  | HookDecisionAsk
  | HookDecisionDeny;

export type StopDecision = HookDecisionAllow | HookDecisionContinue;

export interface PostToolUseResult {
  readonly overwriteResult?: string;
}

export interface PreInvocationInjectStep {
  readonly systemMessage: {
    readonly systemMessage: string;
  };
}

export interface PreInvocationResult {
  readonly injectSteps?: readonly PreInvocationInjectStep[];
}

export type HookEventOutput =
  | HookDecision
  | StopDecision
  | PostToolUseResult
  | PreInvocationResult;

const ALLOW_DECISION: HookDecisionAllow = { decision: "allow" };
const EMPTY_RESULT: Record<string, never> = {};

const DEFAULT_AUTO_DEBUG_PORTS: AutoDebugPorts = {
  fs: defaultAutoDebugFs,
  zdebugExec: defaultZdebugExec,
};

export interface StopHookDeps {
  readonly autoDebugPorts?: AutoDebugPorts;
}

const DEFAULT_HOOK_CONFIG: AntigravityHookConfig = {
  limits: {},
  agents: {},
};

const DIRECT_WORK_TOOL_MAP: Readonly<Record<string, string>> = {
  edit_file: "edit",
  write_file: "write",
};

const JSON_ERROR_TOOL_MAP: Readonly<Record<string, string>> = {
  run_command: "bash",
  read_file: "read",
  search_web: "websearch",
  invoke_subagent: "subagent",
};

export function isDirectEntrypoint(
  metaUrl: string,
  argv1: string | undefined,
): boolean {
  if (argv1 === undefined || argv1.length === 0) return false;
  return resolve(fileURLToPath(metaUrl)) === resolve(argv1);
}

/** Parses `--agent <name>` from CLI arguments. */
export function parseAgentArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--agent") continue;
    const next = argv[i + 1];
    if (typeof next !== "string") return null;
    const trimmed = next.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function writeStderrError(err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[zookeeper:hook-cli] fail-open: ${detail}\n`);
}

function readEmbeddedHookConfig(): AntigravityHookConfig {
  return typeof __ZOO_HOOK_CONFIG__ !== "undefined"
    ? __ZOO_HOOK_CONFIG__
    : DEFAULT_HOOK_CONFIG;
}

function resolveAgentConfig(
  agentName: string | null,
  config: AntigravityHookConfig,
): AntigravityAgentHookConfig | null {
  if (
    agentName === null ||
    agentName.length === 0 ||
    !Object.hasOwn(config.agents, agentName)
  ) {
    return null;
  }
  return config.agents[agentName];
}

function toRuleHookDecision(
  effect: "ask" | "deny",
  label: string,
  target: string,
  resource: string,
  verb: string,
): HookDecision {
  if (effect === "deny") {
    return {
      decision: "deny",
      reason: `${label} "${target}" 命中禁止规则 "${resource}"，已拒绝${verb}`,
    };
  }
  return {
    decision: "ask",
    reason: `${label} "${target}" 命中确认规则 "${resource}"，需要用户确认`,
  };
}

function evaluateRunCommand(
  toolCall: Record<string, unknown>,
  shellRules: readonly ShellRule[],
): HookDecision {
  if (shellRules.length === 0) return ALLOW_DECISION;
  const args = isRecord(toolCall.args) ? toolCall.args : undefined;
  const commandLine = args?.CommandLine;
  if (typeof commandLine !== "string" || commandLine.trim().length === 0) {
    return ALLOW_DECISION;
  }
  const hit = evaluateShellRules(commandLine, shellRules);
  if (hit === null) return ALLOW_DECISION;
  return toRuleHookDecision(
    hit.effect,
    "命令",
    hit.segment,
    hit.resource,
    "执行",
  );
}

function evaluateEditTool(
  payload: Record<string, unknown>,
  toolCall: Record<string, unknown>,
  editRules: readonly EditRule[],
): HookDecision {
  if (editRules.length === 0) return ALLOW_DECISION;
  const args = isRecord(toolCall.args) ? toolCall.args : undefined;
  const targetPath = args?.Path;
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return ALLOW_DECISION;
  }
  const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
  const hit = evaluateEditRules(targetPath, editRules, cwd);
  if (hit === null) return ALLOW_DECISION;
  return toRuleHookDecision(
    hit.effect,
    "文件路径",
    hit.path,
    hit.resource,
    "写入",
  );
}

function evaluatePreToolUsePayload(
  parsed: Record<string, unknown>,
  agentName: string | null,
  config: AntigravityHookConfig,
  onError: (err: unknown) => void,
): HookDecision {
  const toolCall = parsed.toolCall;
  if (!isRecord(toolCall)) {
    onError(new Error("PreToolUse payload missing toolCall object"));
    return ALLOW_DECISION;
  }

  const agentCfg = resolveAgentConfig(agentName, config);
  if (agentCfg === null) {
    return ALLOW_DECISION;
  }

  if (toolCall.name === "invoke_subagent") {
    if (!agentCfg.subagentPrompt) {
      return ALLOW_DECISION;
    }
    const args = isRecord(toolCall.args) ? toolCall.args : undefined;
    const rawPrompt = args?.Prompt;
    const prompt = typeof rawPrompt === "string" ? rawPrompt : undefined;
    const refusal = judgeSubagentPrompt({ prompt }, config.limits);
    if (refusal !== null) {
      return { decision: "deny", reason: refusal.reason };
    }
    return ALLOW_DECISION;
  }

  if (toolCall.name === "run_command") {
    return evaluateRunCommand(toolCall, agentCfg.shellRules ?? []);
  }

  if (toolCall.name === "write_file" || toolCall.name === "edit_file") {
    return evaluateEditTool(parsed, toolCall, agentCfg.editRules ?? []);
  }

  return ALLOW_DECISION;
}

function createTranscriptTodoSource(transcriptPath: string): TodoSource {
  return async () => readLatestTodosFromTranscript(transcriptPath);
}

async function evaluatePostToolUsePayload(
  parsed: Record<string, unknown>,
  agentName: string | null,
  config: AntigravityHookConfig,
  onError: (err: unknown) => void,
): Promise<PostToolUseResult> {
  const toolCall = parsed.toolCall;
  if (!isRecord(toolCall)) {
    onError(new Error("PostToolUse payload missing toolCall object"));
    return EMPTY_RESULT;
  }

  const agentCfg = resolveAgentConfig(agentName, config);
  if (agentCfg === null) return EMPTY_RESULT;

  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  const callID = typeof toolCall.id === "string" ? toolCall.id : undefined;
  const sessionID =
    typeof parsed.conversationId === "string" ? parsed.conversationId : "";
  const cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
  const transcriptPath =
    typeof parsed.transcriptPath === "string" ? parsed.transcriptPath : "";
  const resultText = typeof parsed.result === "string" ? parsed.result : "";
  const errorText = typeof parsed.error === "string" ? parsed.error : "";
  const baseOutput = resultText.length > 0 ? resultText : errorText;
  const out: { output?: string } = { output: baseOutput };

  const mappedDirectTool = Object.hasOwn(DIRECT_WORK_TOOL_MAP, toolName)
    ? DIRECT_WORK_TOOL_MAP[toolName]
    : undefined;
  if (agentCfg.directWorkNudge && mappedDirectTool !== undefined) {
    await nudgeDirectWork({ tool: mappedDirectTool, sessionID, callID }, out, {
      todoSource: createTranscriptTodoSource(transcriptPath),
      planDir: cwd,
    });
  }

  if (agentCfg.jsonErrorNudge && toolName.length > 0) {
    const mappedJsonTool = Object.hasOwn(JSON_ERROR_TOOL_MAP, toolName)
      ? JSON_ERROR_TOOL_MAP[toolName]
      : toolName;
    recoverJsonError({ tool: mappedJsonTool, sessionID, callID }, out);

    if (
      resultText.length > 0 &&
      errorText.length > 0 &&
      !(out.output ?? "").includes(JSON_ERROR_REMINDER_MARKER)
    ) {
      const errorProbe: { output?: string } = { output: errorText };
      recoverJsonError({ tool: mappedJsonTool, sessionID, callID }, errorProbe);
      if (errorProbe.output !== errorText) {
        out.output = `${out.output ?? ""}\n\n${JSON_ERROR_REMINDER}`;
      }
    }
  }

  if (out.output !== undefined && out.output !== baseOutput) {
    return { overwriteResult: out.output };
  }
  return EMPTY_RESULT;
}

async function evaluatePreInvocationPayload(
  parsed: Record<string, unknown>,
  agentName: string | null,
  config: AntigravityHookConfig,
): Promise<PreInvocationResult> {
  const agentCfg = resolveAgentConfig(agentName, config);
  if (agentCfg === null || !agentCfg.postSubagentNudge) {
    return EMPTY_RESULT;
  }

  const transcriptPath =
    typeof parsed.transcriptPath === "string" ? parsed.transcriptPath : "";
  const sessionID =
    typeof parsed.conversationId === "string" ? parsed.conversationId : "";
  const rootConversationId =
    typeof parsed.rootConversationId === "string"
      ? parsed.rootConversationId
      : "";
  const excludeSenderId =
    rootConversationId.length > 0 && sessionID !== rootConversationId
      ? rootConversationId
      : undefined;
  if (
    !hasTrailingSubagentMessage(
      transcriptPath,
      excludeSenderId !== undefined ? { excludeSenderId } : undefined,
    )
  ) {
    return EMPTY_RESULT;
  }

  const cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
  const out: { output?: string } = { output: "" };

  await nudgePostSubagent(
    createTranscriptTodoSource(transcriptPath),
    { tool: "subagent", sessionID },
    out,
    cwd,
  );

  const text = (out.output ?? "").replace(/^\n+/, "");
  if (text.length === 0) {
    return EMPTY_RESULT;
  }
  return {
    injectSteps: [{ systemMessage: { systemMessage: text } }],
  };
}

/** Evaluates a Stop hook payload for one agent, returning allow or continue. */
export async function evaluateStopPayload(
  parsed: Record<string, unknown>,
  agentName: string | null,
  config: AntigravityHookConfig,
  deps: StopHookDeps = {},
): Promise<StopDecision> {
  const agentCfg = resolveAgentConfig(agentName, config);
  if (
    agentCfg === null ||
    (agentCfg.todoContinuationMaxWakes === undefined &&
      agentCfg.autoDebugMaxWakes === undefined)
  ) {
    return ALLOW_DECISION;
  }

  if (
    parsed.fullyIdle !== true ||
    parsed.terminationReason !== "NO_TOOL_CALL"
  ) {
    return ALLOW_DECISION;
  }

  if (
    typeof parsed.executionNum !== "number" ||
    !Number.isInteger(parsed.executionNum) ||
    parsed.executionNum < 0
  ) {
    return ALLOW_DECISION;
  }
  const executionNum = parsed.executionNum;

  if (
    agentCfg.todoContinuationMaxWakes !== undefined &&
    executionNum < agentCfg.todoContinuationMaxWakes
  ) {
    const transcriptPath =
      typeof parsed.transcriptPath === "string" ? parsed.transcriptPath : "";
    const tasks = readLatestTodosFromTranscript(transcriptPath);
    const decision = decideTodoContinuation(tasks);
    if (decision.kind === "wake") {
      return { decision: "continue", reason: decision.text };
    }
  }

  const cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
  if (
    agentCfg.autoDebugMaxWakes !== undefined &&
    executionNum < agentCfg.autoDebugMaxWakes &&
    cwd.length > 0
  ) {
    const sessionID =
      typeof parsed.conversationId === "string" ? parsed.conversationId : "";
    const ports = deps.autoDebugPorts ?? DEFAULT_AUTO_DEBUG_PORTS;
    const decision = await decideAutoDebug(ports, {
      workspace: cwd,
      sessionID,
      signal: new AbortController().signal,
    });
    if (decision.kind === "wake") {
      return { decision: "continue", reason: decision.text };
    }
  }

  return ALLOW_DECISION;
}

/**
 * Evaluates a PreToolUse hook payload for one agent; fails open on parse or
 * runtime errors because Antigravity treats non-zero exit as tool denial.
 */
export function evaluatePreToolUse(
  rawStdin: string,
  agentName: string | null = null,
  config: AntigravityHookConfig = DEFAULT_HOOK_CONFIG,
  onError: (err: unknown) => void = writeStderrError,
): HookDecision {
  try {
    const parsed: unknown = JSON.parse(rawStdin);
    if (!isRecord(parsed)) {
      onError(new Error("PreToolUse payload must be a JSON object"));
      return ALLOW_DECISION;
    }
    if (parsed.hookEventName !== "PreToolUse") {
      return ALLOW_DECISION;
    }
    return evaluatePreToolUsePayload(parsed, agentName, config, onError);
  } catch (err) {
    onError(err);
    return ALLOW_DECISION;
  }
}

/**
 * Evaluates any Antigravity hook event for one agent and returns the
 * corresponding fail-open response object.
 */
export async function evaluateHookEvent(
  rawStdin: string,
  agentName: string | null = null,
  config: AntigravityHookConfig = DEFAULT_HOOK_CONFIG,
  onError: (err: unknown) => void = writeStderrError,
  deps: StopHookDeps = {},
): Promise<HookEventOutput> {
  let eventName: unknown;
  try {
    const parsed: unknown = JSON.parse(rawStdin);
    if (!isRecord(parsed)) {
      onError(new Error("Hook payload must be a JSON object"));
      return ALLOW_DECISION;
    }

    eventName = parsed.hookEventName;
    if (eventName === "PreToolUse") {
      return evaluatePreToolUsePayload(parsed, agentName, config, onError);
    }
    if (eventName === "PostToolUse") {
      return await evaluatePostToolUsePayload(
        parsed,
        agentName,
        config,
        onError,
      );
    }
    if (eventName === "PreInvocation") {
      return await evaluatePreInvocationPayload(parsed, agentName, config);
    }
    if (eventName === "Stop") {
      return await evaluateStopPayload(parsed, agentName, config, deps);
    }
    return EMPTY_RESULT;
  } catch (err) {
    onError(err);
    return typeof eventName === "string" &&
      eventName !== "PreToolUse" &&
      eventName !== "Stop"
      ? EMPTY_RESULT
      : ALLOW_DECISION;
  }
}

async function runCli(): Promise<void> {
  try {
    silenceLogger();
    const raw = readFileSync(0, "utf-8");
    const agentName = parseAgentArg(process.argv.slice(2));
    const output = await evaluateHookEvent(
      raw,
      agentName,
      readEmbeddedHookConfig(),
    );
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (err) {
    writeStderrError(err);
    process.stdout.write(`${JSON.stringify(ALLOW_DECISION)}\n`);
  }
}

if (isDirectEntrypoint(import.meta.url, process.argv[1])) {
  await runCli();
}
