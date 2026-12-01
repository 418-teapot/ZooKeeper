import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { CleanupReport } from "../../core/lifecycle/index.js";
import {
  filterAllowedSkills,
  type SkillPermissionMap,
} from "../../core/permissions/skill-permissions.js";
import type {
  SubagentDriver,
  SubagentProgress,
  SubagentResult,
} from "../../core/subagent/driver.js";
import type { AgentMessage } from "../../core/subagent/result.js";
import { classifyOutcome, reduceMessages } from "../../core/subagent/result.js";
import type { RunLog } from "../../core/subagent/run-log.js";
import { contextTokens } from "../../core/subagent/run-log.js";
import { log } from "../../utils/logger.js";
import {
  messageEndFact,
  projectMessageParts,
  projectMessageText,
  projectUsage,
  toolEndFact,
  toolStartFact,
  userMessageFact,
} from "./run-facts.js";
import type { ExtensionAPI } from "./types.js";

/** Child session the driver prompts and listens to. */
export interface PiAgentSession {
  subscribe(listener: (event: PiSessionEvent) => void): () => void;
  prompt(text: string): Promise<void>;
  abort(): Promise<void> | void;
  dispose(): void;
}

/** Session identity pi creates for one child run. */
export interface PiSessionManager {
  getSessionId(): string;
  getSessionFile?(): string | undefined;
}

/** Model registry lookup used to resolve a `provider/id` string. */
export interface PiModelRuntimeLike {
  getModel(provider: string, id: string): unknown;
}

/** Model instance plus the runtime that holds it. */
export interface PiResolvedModel {
  model: unknown;
  modelRuntime: PiModelRuntimeLike;
}

/** Event a child session emits; the driver reads the fields it needs. */
export interface PiSessionEvent {
  type: string;
  message?: unknown;
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  toolResults?: unknown;
  assistantMessageEvent?: unknown;
}

/** Message read by structure, so every field stays optional. */
export interface PiDuckMessage {
  role?: string;
  content?: unknown;
  stopReason?: string;
  errorMessage?: string;
  isError?: boolean;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    totalTokens?: number;
  };
}

/** Inputs of one child session creation. */
export interface PiCreateSessionOptions {
  cwd: string;
  sessionManager: PiSessionManager;
  model?: unknown;
  modelRuntime?: PiModelRuntimeLike;
  resourceLoader?: unknown;
}

/** Builds the loader that gives the child its skills and extension. */
export type PiResourceLoaderFactory = (
  options: PiResourceLoaderOptions,
) => Promise<unknown>;

/** Closes the child scopes; the report lists the cleanup failures. */
export type PiSessionClose = () => Promise<CleanupReport>;

/** Registers the child extension with pi. */
export type PiExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

/** `excludeExtensionPath` keeps the parent plugin out of the child. */
export interface PiResourceLoaderOptions {
  cwd: string;
  skillPaths: string[];
  extensionFactory?: PiExtensionFactory;
  excludeExtensionPath?: string;
}

/** Part of the pi settings the driver filters. */
export interface PiSettingsSnapshot {
  extensions?: string[];
  [field: string]: unknown;
}

/** Settings manager with the three scopes the driver rewrites. */
export interface PiSettingsManagerLike {
  getSettings(): PiSettingsSnapshot;
  getGlobalSettings(): PiSettingsSnapshot;
  getProjectSettings(): PiSettingsSnapshot;
  reload(): Promise<void>;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Copy without the entry; paths compare by real path. */
export function filterExtensionEntry<T extends PiSettingsSnapshot>(
  snapshot: T,
  entryPath: string,
): T {
  if (snapshot.extensions === undefined) return snapshot;
  const entry = canonical(entryPath);
  return {
    ...snapshot,
    extensions: snapshot.extensions.filter((item) => canonical(item) !== entry),
  };
}

/** Rewrites the manager in place so the child does not load the entry. */
export function withoutExtensionEntry<T extends PiSettingsManagerLike>(
  manager: T,
  entryPath: string,
): T {
  const read = (snapshot: PiSettingsSnapshot): PiSettingsSnapshot =>
    filterExtensionEntry(snapshot, entryPath);
  const { getSettings, getGlobalSettings, getProjectSettings } = manager;
  manager.getSettings = () => read(getSettings.call(manager));
  manager.getGlobalSettings = () => read(getGlobalSettings.call(manager));
  manager.getProjectSettings = () => read(getProjectSettings.call(manager));
  return manager;
}

/** Creates one child session. */
export type PiSessionFactory = (
  options: PiCreateSessionOptions,
) => Promise<{ session: PiAgentSession }>;

/** Creates the child session manager, linked to the parent session. */
export type PiSessionManagerFactory = (
  cwd: string,
  parentSession: string | undefined,
) => Promise<PiSessionManager>;

/** Resolves `provider/id`; undefined means pi does not know the model. */
export type PiModelResolver = (
  model: string,
) => Promise<PiResolvedModel | undefined>;

interface PiSdkLike {
  createAgentSession: PiSessionFactory;
  DefaultResourceLoader: new (options: {
    cwd: string;
    agentDir: string;
    settingsManager?: PiSettingsManagerLike;
    additionalSkillPaths?: string[];
    extensionFactories?: Array<{ name: string; factory: PiExtensionFactory }>;
  }) => { reload(): Promise<void> };
  SettingsManager: {
    create(cwd: string, agentDir: string): PiSettingsManagerLike;
  };
  getAgentDir(): string;
  SessionManager: {
    create(
      cwd: string,
      sessionDir?: string,
      options?: { parentSession?: string },
    ): PiSessionManager;
  };
  ModelRuntime: {
    create(options?: unknown): Promise<PiModelRuntimeLike>;
  };
}

const SDK_SPECIFIER = "@earendil-works/pi-coding-agent";

let sdkPromise: Promise<PiSdkLike> | undefined;

let modelRuntimePromise: Promise<PiModelRuntimeLike> | undefined;

function loadSdk(): Promise<PiSdkLike> {
  sdkPromise ??= import(SDK_SPECIFIER) as Promise<PiSdkLike>;
  return sdkPromise;
}

function projectMessage(raw: unknown): AgentMessage | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const message = raw as PiDuckMessage;
  const text = projectMessageText(message.content);
  switch (message.role) {
    case "assistant":
      return {
        role: "assistant",
        text,
        stopReason: message.stopReason,
        errored:
          typeof message.errorMessage === "string" &&
          message.errorMessage.length > 0,
      };
    case "user":
      return { role: "user", text, errored: false };
    case "toolResult":
      return { role: "toolResult", text, errored: message.isError === true };
    default:
      return undefined;
  }
}

function lastAssistantStopReason(messages: AgentMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      return messages[i].stopReason;
    }
  }
  return undefined;
}

function streamRunPartial(log: RunLog, event: PiSessionEvent): void {
  if (event.type === "agent_end") {
    log.setPartial([]);
    return;
  }
  if (event.type !== "message_update") return;
  const message = event.message as PiDuckMessage | undefined;
  if (message?.role !== "assistant") return;
  log.setPartial(projectMessageParts(message.content));
}

function appendRunFact(log: RunLog, event: PiSessionEvent): void {
  switch (event.type) {
    case "tool_execution_start":
      log.append(
        toolStartFact(
          {
            id: event.toolCallId,
            name: event.toolName ?? "tool",
            args: event.args ?? {},
          },
          Date.now(),
        ),
      );
      break;
    case "tool_execution_end":
      log.append(
        toolEndFact(
          {
            toolCallId: event.toolCallId,
            toolName: event.toolName ?? "tool",
            content: (event.result as { content?: unknown } | undefined)
              ?.content,
            isError: event.isError === true,
          },
          Date.now(),
        ),
      );
      break;
    case "message_end": {
      const message = event.message as PiDuckMessage | undefined;
      if (message?.role === "assistant") {
        log.append(messageEndFact(message.content, message.usage, Date.now()));
      } else if (message?.role === "user") {
        const fact = userMessageFact(message.content, Date.now());
        if (fact !== undefined) log.append(fact);
      }
      break;
    }
    default:
      break;
  }
}

function observe(
  event: PiSessionEvent,
  messages: AgentMessage[],
  log?: RunLog,
): void {
  if (log !== undefined) streamRunPartial(log, event);
  const projected =
    event.type === "message_end" ? projectMessage(event.message) : undefined;
  if (projected !== undefined) messages.push(projected);
  if (log !== undefined) appendRunFact(log, event);
}

function modelIdOf(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  const id = model.slice(slash + 1);
  return id.length > 0 ? id : undefined;
}

/** Overrides of the pi SDK calls; production uses the SDK defaults. */
export interface PiSubagentDriverOptions {
  createSession?: PiSessionFactory;
  createSessionManager?: PiSessionManagerFactory;
  resolveModel?: PiModelResolver;
  skillPermissions?: SkillPermissionMap;
  getProfileSkills?: () => string[];
  collectSkillPaths?: (names: string[]) => string[];
  createResourceLoader?: PiResourceLoaderFactory;
  entryPath?: string;
  createChildExtension?: (
    onClose: (close: PiSessionClose) => void,
    agent: string,
  ) => PiExtensionFactory;
}

async function defaultCreateSessionManager(
  cwd: string,
  parentSession: string | undefined,
): Promise<PiSessionManager> {
  const sdk = await loadSdk();
  return sdk.SessionManager.create(
    cwd,
    undefined,
    parentSession !== undefined ? { parentSession } : undefined,
  );
}

async function defaultResolveModel(
  model: string,
): Promise<PiResolvedModel | undefined> {
  const sdk = await loadSdk();
  modelRuntimePromise ??= sdk.ModelRuntime.create({
    allowModelNetwork: false,
  });
  const modelRuntime = await modelRuntimePromise;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  const provider = model.slice(0, slash);
  const id = model.slice(slash + 1);
  const resolved = modelRuntime.getModel(provider, id);
  if (resolved === undefined) return undefined;
  return { model: resolved, modelRuntime };
}

async function defaultCreateResourceLoader(
  options: PiResourceLoaderOptions,
): Promise<unknown> {
  const sdk = await loadSdk();
  const { extensionFactory, excludeExtensionPath } = options;
  const agentDir = sdk.getAgentDir();
  const settingsManager =
    excludeExtensionPath === undefined
      ? undefined
      : withoutExtensionEntry(
          sdk.SettingsManager.create(options.cwd, agentDir),
          excludeExtensionPath,
        );
  const loader = new sdk.DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    ...(settingsManager === undefined ? {} : { settingsManager }),
    additionalSkillPaths: options.skillPaths,
    extensionFactories:
      extensionFactory === undefined
        ? []
        : [{ name: "zookeeper", factory: extensionFactory }],
  });
  await loader.reload();
  return loader;
}

const CLOSE_SERVICE = "pi-subagent-close";

/** Runs one child session per request; failures return an error result. */
export function createPiSubagentDriver(
  options: PiSubagentDriverOptions = {},
): SubagentDriver {
  const createSession =
    options.createSession ??
    (async (opts) => {
      const sdk = await loadSdk();
      return sdk.createAgentSession(opts);
    });
  const createSessionManager =
    options.createSessionManager ?? defaultCreateSessionManager;
  const resolveModel = options.resolveModel ?? defaultResolveModel;
  const createResourceLoader =
    options.createResourceLoader ?? defaultCreateResourceLoader;
  const collectSkillPaths = options.collectSkillPaths;
  const getProfileSkills = options.getProfileSkills;
  const createChildExtension = options.createChildExtension;
  const resolveSkillPaths = (agent: string): string[] => {
    if (collectSkillPaths === undefined || getProfileSkills === undefined) {
      return [];
    }
    const kept = filterAllowedSkills(
      getProfileSkills(),
      options.skillPermissions?.[agent],
    );
    return kept.length > 0 ? collectSkillPaths(kept) : [];
  };

  return {
    async run(request, ctx): Promise<SubagentResult> {
      const { signal, onProgress } = ctx;
      const runLog = ctx.log;
      const messages: AgentMessage[] = [];
      let sessionId = "";
      let sessionPath: string | undefined;
      let modelId: string | undefined;
      let contextLen: number | undefined;
      let session: PiAgentSession | undefined;
      let unsubscribe: (() => void) | undefined;
      let closeScope: PiSessionClose | undefined;
      const extensionFactory = createChildExtension?.((close) => {
        closeScope = close;
      }, request.agent);
      let aborted = false;
      const onAbort = (): void => {
        aborted = true;
        void session?.abort();
      };
      const report = (p: SubagentProgress): void => {
        if (typeof onProgress !== "function") return;
        onProgress({
          ...p,
          ...(modelId !== undefined ? { model: modelId } : {}),
          ...(sessionId !== "" ? { childSession: sessionId } : {}),
          ...(sessionPath !== undefined ? { sessionPath } : {}),
          ...(contextLen !== undefined ? { tokens: contextLen } : {}),
        });
      };
      const reportEvent = (event: PiSessionEvent): void => {
        switch (event.type) {
          case "tool_execution_start":
            report({ currentTool: event.toolName ?? "tool", done: false });
            break;
          case "tool_execution_end":
            report({ currentTool: null, done: false });
            break;
          case "message_end": {
            const message = event.message as PiDuckMessage | undefined;
            if (message?.role !== "assistant") break;
            const reported = contextTokens(projectUsage(message.usage));
            if (reported !== undefined) contextLen = reported;
            report({ done: false });
            break;
          }
          default:
            break;
        }
      };
      const emitDone = (): void => {
        try {
          report({ done: true });
        } catch {}
      };

      try {
        const cwd = process.cwd();
        const sessionManager = await createSessionManager(
          cwd,
          request.parentSession,
        );
        sessionId = sessionManager.getSessionId();
        sessionPath =
          typeof sessionManager.getSessionFile === "function"
            ? sessionManager.getSessionFile()
            : undefined;
        log.debug({
          hook: "subagent-driver",
          event: "session_start",
          sessionId,
          agent: request.agent,
          ...(sessionPath !== undefined ? { sessionPath } : {}),
        });

        const resolved = await resolveModel(request.model);
        if (resolved === undefined) {
          const errorMessage = `子 agent 模型解析失败：配置的模型 "${request.model}" 无法在 pi 模型注册表中解析（provider 或 id 不存在）。请检查 ~/.pi/agent/agents.json 中 "${request.agent}" 的 provider/model 配置后重试。`;
          log.warn({
            hook: "subagent-driver",
            event: "model_resolution_failed",
            sessionId,
            agent: request.agent,
            model: request.model,
          });
          const result: SubagentResult = {
            kind: "error",
            text: "",
            errorMessage,
          };
          emitDone();
          return result;
        }
        modelId = modelIdOf(request.model);
        const skillPaths = resolveSkillPaths(request.agent);
        const resourceLoader =
          skillPaths.length > 0 || extensionFactory !== undefined
            ? await createResourceLoader({
                cwd,
                skillPaths,
                ...(extensionFactory !== undefined ? { extensionFactory } : {}),
                ...(options.entryPath !== undefined
                  ? { excludeExtensionPath: options.entryPath }
                  : {}),
              })
            : undefined;
        const { session: created } = await createSession({
          cwd,
          sessionManager,
          model: resolved.model,
          modelRuntime: resolved.modelRuntime,
          ...(resourceLoader !== undefined ? { resourceLoader } : {}),
        });
        session = created;
        unsubscribe = session.subscribe((event) => {
          observe(event, messages, runLog);
          reportEvent(event);
        });

        if (signal.aborted) {
          aborted = true;
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        if (!aborted) {
          await session.prompt(request.prompt);
        }
        if (aborted) {
          const result: SubagentResult = {
            kind: "aborted",
            text: reduceMessages(messages),
          };
          emitDone();
          return result;
        }

        const stopReason = lastAssistantStopReason(messages);
        const result = classifyOutcome({ stopReason, messages });
        emitDone();
        return result;
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        log.warn({
          hook: "subagent-driver",
          event: "sdk_error",
          sessionId,
          agent: request.agent,
          error: errorMessage,
        });
        const result: SubagentResult = {
          kind: "error",
          text: reduceMessages(messages),
          errorMessage,
        };
        emitDone();
        return result;
      } finally {
        signal.removeEventListener("abort", onAbort);
        unsubscribe?.();
        runLog?.setPartial([]);
        if (closeScope !== undefined) {
          try {
            const report = await closeScope();
            for (const failure of report.errors) {
              log.warn({
                hook: "lifecycle",
                event: "cleanup_failed",
                sessionId,
                scope: failure.scope,
                service: failure.service,
                error: String(failure.error),
              });
            }
          } catch (error) {
            log.warn({
              hook: "lifecycle",
              event: "cleanup_failed",
              sessionId,
              service: CLOSE_SERVICE,
              error: String(error),
            });
          }
        }
        session?.dispose();
      }
    },
  };
}
