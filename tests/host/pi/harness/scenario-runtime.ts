import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CheckSink, type ScenarioReport } from "./checks.js";
import {
  MARKERS,
  PLAN_COMPLETE_TEXT,
  PLAN_OPS,
  REQUIRED_TOOLS,
} from "./constants.js";
import {
  buildChildEnv,
  createIsolatedRoot,
  type IsolatedRoot,
  MODEL_ID,
  MODEL_REF,
  PROVIDER_ID,
} from "./isolation.js";
import { descendantPids, isAlive, waitForGone } from "./process.js";
import { RpcClient, type RpcExit, type RpcRecord } from "./rpc-client.js";

export const RUN_TIMEOUT_MS = 240_000;

export const SUBAGENT_TIMEOUT_MS = 600_000;

const CLOSE_TIMEOUT_MS = 120_000;

export interface TraceRecord {
  ts?: string;
  pid?: number;
  loadId?: string;
  seq?: number;
  event?: string;
  [key: string]: any;
}

export interface ToolExecution {
  tool: string;
  toolCallId: string | undefined;
  isError: boolean;
  text: string;
  args: Record<string, any>;
}

export interface PromptStep {
  response: RpcRecord;
  disposition: string | null;
  records: RpcRecord[];
  assistantTexts: string[];
  toolStarts: ToolExecution[];
  toolResults: ToolExecution[];
}

export interface SessionState {
  sessionId: string | null;
  sessionFile: string | null;
  model: string | null;
  messageCount: number;
}

export interface ViewMessageRecord {
  i: number;
  role: string;
  ref?: string;
  header?: string;
  tags?: string[];
}

export interface ProviderRequest {
  seq: number;
  decision: string;
  view: ViewMessageRecord[];
}

export function providerRequests(session: PiSession): ProviderRequest[] {
  return session
    .trace()
    .filter((record) => record.event === "provider_call")
    .map((record) => ({
      seq: typeof record.seq === "number" ? record.seq : 0,
      decision: String(record.decision ?? ""),
      view: Array.isArray(record.view)
        ? (record.view as ViewMessageRecord[])
        : [],
    }));
}

export function viewRefs(
  view: readonly ViewMessageRecord[],
): (string | null)[] {
  return view
    .filter((message) => message.role !== "system")
    .map((message) => message.ref ?? null);
}

export function refsAreDense(view: readonly ViewMessageRecord[]): boolean {
  const refs = viewRefs(view).filter((ref): ref is string => ref !== null);
  return refs.length > 0 && refs.every((ref, index) => ref === `m${index + 1}`);
}

export function taggedIndices(
  view: readonly ViewMessageRecord[],
  tag: string,
): number[] {
  return view
    .filter((message) => message.tags?.includes(tag) === true)
    .map((message) => message.i);
}

export function viewHeaders(view: readonly ViewMessageRecord[]): string[] {
  return view
    .map((message) => message.header)
    .filter((header): header is string => typeof header === "string");
}

export interface ScenarioDefinition {
  id: string;
  title: string;
  risk: string;
  isolatedZoo?: {
    subagentTimeoutSeconds: number;
  };
  run(ctx: ScenarioContext): Promise<void>;
  verifyAfterShutdown?(
    ctx: ScenarioContext,
    facts: { exit: RpcExit; trace: TraceRecord[] },
  ): void;
}

export interface ScenarioContext {
  checks: CheckSink;
  isolated: IsolatedRoot;
  pi: PiSession;
}

export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) =>
      part !== null &&
      typeof part === "object" &&
      (part as { type?: string }).type === "text"
        ? ((part as { text?: string }).text ?? "")
        : "",
    )
    .join("");
}

export function readJsonl(path: string): TraceRecord[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as TraceRecord);
  } catch {
    return [];
  }
}

export class PiSession {
  readonly client: RpcClient;
  readonly isolated: IsolatedRoot;

  constructor(isolated: IsolatedRoot, binary: string) {
    this.isolated = isolated;
    this.client = new RpcClient({
      label: isolated.scenario,
      binary,
      args: [
        "--mode",
        "rpc",
        "--offline",
        "--no-approve",
        "--no-mcp",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--provider",
        PROVIDER_ID,
        "--model",
        MODEL_ID,
      ],
      cwd: isolated.workDir,
      env: buildChildEnv(process.env, isolated, {
        ZOO_E2E_TRACE: isolated.tracePath,
      }),
      recordsPath: join(isolated.artifactsDir, "rpc.jsonl"),
      stderrPath: join(isolated.artifactsDir, "stderr.log"),
      defaultTimeoutMs: RUN_TIMEOUT_MS,
    });
  }

  start(): this {
    this.client.start();
    return this;
  }

  get records(): RpcRecord[] {
    return this.client.records;
  }

  get pid(): number | undefined {
    return this.client.pid;
  }

  trace(): TraceRecord[] {
    return readJsonl(this.isolated.tracePath);
  }

  send(command: Record<string, unknown>, timeoutMs = RUN_TIMEOUT_MS) {
    return this.client.send(command, timeoutMs);
  }

  async state(): Promise<SessionState> {
    const response = await this.send({ type: "get_state" });
    const data = (response.data ?? {}) as Record<string, any>;
    return {
      sessionId: typeof data.sessionId === "string" ? data.sessionId : null,
      sessionFile:
        typeof data.sessionFile === "string" ? data.sessionFile : null,
      model:
        data.model === undefined
          ? null
          : `${data.model.provider}/${data.model.id}`,
      messageCount:
        typeof data.messageCount === "number" ? data.messageCount : 0,
    };
  }

  async prompt(
    message: string,
    timeoutMs = RUN_TIMEOUT_MS,
  ): Promise<PromptStep> {
    const mark = this.client.mark();
    const response = await this.send({ type: "prompt", message }, timeoutMs);
    const disposition: string | null = response.data?.disposition ?? null;
    if (response.success === true && disposition !== "handled") {
      await this.client.waitFor((record) => record.type === "agent_settled", {
        label: `agent_settled after ${message}`,
        timeoutMs,
        fromIndex: mark,
      });
    }
    return analyze(response, disposition, this.client.since(mark));
  }

  async entriesJson(): Promise<string> {
    const response = await this.send({ type: "get_entries" });
    if (response.success !== true) return "";
    return JSON.stringify(response.data?.entries ?? []);
  }

  newSession() {
    return this.send({ type: "new_session" });
  }

  switchSession(sessionPath: string) {
    return this.send({ type: "switch_session", sessionPath });
  }

  fork(entryId: string) {
    return this.send({ type: "fork", entryId });
  }

  async forkMessages(): Promise<{ entryId: string; text: string }[]> {
    const response = await this.send({ type: "get_fork_messages" });
    const messages = response.data?.messages;
    return Array.isArray(messages)
      ? (messages as { entryId: string; text: string }[])
      : [];
  }

  close() {
    return this.client.close({ timeoutMs: CLOSE_TIMEOUT_MS });
  }
}

function analyze(
  response: RpcRecord,
  disposition: string | null,
  records: RpcRecord[],
): PromptStep {
  const argumentsById = new Map<string, Record<string, any>>();
  for (const record of records) {
    if (
      record.type === "tool_execution_start" &&
      typeof record.toolCallId === "string"
    ) {
      argumentsById.set(record.toolCallId, record.args ?? {});
    }
  }
  const assistantTexts = records
    .filter(
      (record) =>
        record.type === "message_end" && record.message?.role === "assistant",
    )
    .map((record) => contentText(record.message?.content));
  const toolStarts: ToolExecution[] = records
    .filter((record) => record.type === "tool_execution_start")
    .map((record) => ({
      tool: String(record.toolName ?? ""),
      toolCallId:
        typeof record.toolCallId === "string" ? record.toolCallId : undefined,
      isError: false,
      text: "",
      args: (record.args ?? {}) as Record<string, any>,
    }));
  const toolResults: ToolExecution[] = records
    .filter((record) => record.type === "tool_execution_end")
    .map((record) => ({
      tool: String(record.toolName ?? ""),
      toolCallId:
        typeof record.toolCallId === "string" ? record.toolCallId : undefined,
      isError: record.isError === true,
      text: contentText(record.result?.content),
      args: (argumentsById.get(String(record.toolCallId)) ?? {}) as Record<
        string,
        any
      >,
    }));
  return {
    response,
    disposition,
    records,
    assistantTexts,
    toolStarts,
    toolResults,
  };
}

export async function waitForTrace(
  session: PiSession,
  predicate: (record: TraceRecord) => boolean,
  options: { timeoutMs?: number; occurrences?: number } = {},
): Promise<TraceRecord | undefined> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const wanted = options.occurrences ?? 1;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = session.trace().filter(predicate);
    if (hits.length >= wanted) return hits[hits.length - 1];
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function assertToolInventory(
  ctx: ScenarioContext,
  reason: string,
  options: { occurrences?: number; label?: string } = {},
): Promise<void> {
  const label = options.label ?? reason;
  const last = await waitForTrace(
    ctx.pi,
    (record) => record.event === "session_start" && record.reason === reason,
    { occurrences: options.occurrences ?? 1 },
  );
  const tracked: string[] = Array.isArray(last?.trackedTools)
    ? last.trackedTools
    : [];
  const duplicates: string[] = Array.isArray(last?.duplicateTools)
    ? last.duplicateTools
    : [];
  ctx.checks.add({
    id: `tools_registered_${label}`,
    title: `session_start(${reason}) 后工具注册完整且无重复`,
    status:
      last !== undefined &&
      REQUIRED_TOOLS.every((tool) => tracked.includes(tool)) &&
      duplicates.length === 0,
    detail:
      last === undefined
        ? `未观察到 session_start(${reason})`
        : `toolCount=${last.toolCount} tracked=${JSON.stringify(tracked)} duplicates=${JSON.stringify(duplicates)}`,
    evidence: "trace.jsonl",
  });
}

export async function createCompletedPlan(ctx: ScenarioContext): Promise<void> {
  const step = await ctx.pi.prompt(MARKERS.todo);
  const ops = step.toolStarts
    .filter((call) => call.tool === "todo")
    .map((call) => call.args.op);
  const results = step.toolResults.filter((call) => call.tool === "todo");
  const view = results[results.length - 1];
  const finalText = step.assistantTexts[step.assistantTexts.length - 1] ?? "";
  ctx.checks.add({
    id: "plan_created",
    title: "真实 todo 工具完成 init→done×3→view 且无错误",
    status:
      JSON.stringify(ops) === JSON.stringify(PLAN_OPS) &&
      results.length === PLAN_OPS.length &&
      results.every((call) => !call.isError),
    detail: `ops=${JSON.stringify(ops)} results=${results.length} errors=${results.filter((call) => call.isError).length}`,
    evidence: "rpc.jsonl",
  });
  ctx.checks.add({
    id: "plan_completed",
    title: "todo view 回读全部完成（3/3 done, 0 open）",
    status: view?.text.includes(PLAN_COMPLETE_TEXT) ?? false,
    detail: `view=${JSON.stringify(view?.text ?? "").slice(0, 200)}`,
    evidence: "rpc.jsonl",
  });
  ctx.checks.add({
    id: "plan_final_text",
    title: "同一 run 的最终 assistant 文本回显已完成计划",
    status: finalText.includes(PLAN_COMPLETE_TEXT),
    detail: `text=${JSON.stringify(finalText).slice(0, 240)}`,
    evidence: "rpc.jsonl",
  });
}

export function assertNoExternalProvider(
  ctx: ScenarioContext,
  options: { oneToOne?: boolean } = {},
): void {
  const oneToOne = options.oneToOne ?? true;
  const assistantCount = ctx.pi.records.filter(
    (record) =>
      record.type === "message_end" && record.message?.role === "assistant",
  ).length;
  const providerCalls = ctx.pi
    .trace()
    .filter((record) => record.event === "provider_call");
  const foreign = providerCalls.filter((record) => record.model !== MODEL_REF);
  ctx.checks.add({
    id: "no_external_provider",
    title: "每次模型响应都来自进程内确定性 provider（无外部调用）",
    status:
      providerCalls.length > 0 &&
      (oneToOne ? providerCalls.length === assistantCount : true) &&
      providerCalls.length >= assistantCount &&
      foreign.length === 0,
    detail: `providerCalls=${providerCalls.length} assistantMessages=${assistantCount} oneToOne=${oneToOne} foreign=${JSON.stringify(foreign.map((record) => record.model))}`,
    evidence: "trace.jsonl",
  });
}

export async function runScenario(
  definition: ScenarioDefinition,
  options: {
    repoRoot: string;
    piBinary: string;
    baseDir: string;
    keep: boolean;
  },
): Promise<ScenarioReport> {
  const startedAt = Date.now();
  const checks = new CheckSink(definition.id);
  const isolated = createIsolatedRoot({
    repoRoot: options.repoRoot,
    scenario: definition.id,
    baseDir: options.baseDir,
    ...(definition.isolatedZoo === undefined
      ? {}
      : {
          subagentTimeoutSeconds: definition.isolatedZoo.subagentTimeoutSeconds,
        }),
  });
  const session = new PiSession(isolated, options.piBinary);
  let error: string | undefined;
  const pid = (() => {
    try {
      session.start();
      return session.pid;
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      return undefined;
    }
  })();
  checks.info(
    "host_environment",
    "场景运行在隔离目录并使用确定性模型",
    `pid=${pid ?? "none"} root=${isolated.root} home=${isolated.home} model=${MODEL_REF} session_dir=${isolated.sessionDir}`,
  );
  try {
    if (error === undefined) {
      await definition.run({ checks, isolated, pi: session });
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    checks.add({
      id: "unexpected_error",
      title: "场景无异常中断",
      status: false,
      detail: error,
      evidence: ["rpc.jsonl", "stderr.log", "trace.jsonl"],
    });
  } finally {
    const descendants = pid === undefined ? null : descendantPids(pid);
    const exit = await session.close();
    const alive = (descendants ?? []).filter((child) => isAlive(child));
    const gone = pid === undefined ? true : await waitForGone(pid, 5_000);
    const trace = session.trace();
    const shutdowns = trace.filter(
      (record) => record.event === "session_shutdown",
    );
    checks.add({
      id: "process_exit",
      title: "关闭 stdin 后 pi 进程以 0 退出",
      status: exit.code === 0 && gone,
      detail: `exit=${JSON.stringify(exit)} reaped=${gone} pid=${pid ?? "none"}`,
      evidence: ["rpc.jsonl", "stderr.log"],
    });
    checks.add({
      id: "ordered_shutdown",
      title: "退出前触发 session_shutdown(reason=quit)",
      status: shutdowns.some((record) => record.reason === "quit"),
      detail:
        shutdowns.length === 0
          ? "未观察到 session_shutdown"
          : `reasons=${JSON.stringify(shutdowns.map((record) => record.reason))}`,
      evidence: "trace.jsonl",
    });
    checks.add({
      id: "no_leftover_processes",
      title: "场景结束后没有遗留子进程",
      status: descendants === null ? "info" : alive.length === 0,
      detail:
        descendants === null
          ? "本机没有 /proc，无法枚举子进程；已核验 pi 进程本身退出"
          : `spawned=${JSON.stringify(descendants)} alive=${JSON.stringify(alive)}`,
      evidence: "rpc.jsonl",
    });
    if (definition.verifyAfterShutdown !== undefined) {
      try {
        definition.verifyAfterShutdown(
          { checks, isolated, pi: session },
          {
            exit,
            trace,
          },
        );
      } catch (caught) {
        checks.add({
          id: "post_shutdown_assertion_error",
          title: "退出后断言未抛异常",
          status: false,
          detail: caught instanceof Error ? caught.message : String(caught),
          evidence: "trace.jsonl",
        });
      }
    }
  }
  const durationMs = Date.now() - startedAt;
  const failed = checks.failed;
  const retain = failed || options.keep;
  if (!retain) rmSync(isolated.root, { recursive: true, force: true });
  return {
    id: definition.id,
    title: definition.title,
    risk: definition.risk,
    durationMs,
    status: failed ? "fail" : "pass",
    artifactsDir: retain ? isolated.root : null,
    checks: checks.checks,
    ...(error === undefined ? {} : { error }),
  };
}
