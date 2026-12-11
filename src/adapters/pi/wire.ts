import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { ASK_TOOL_NAME } from "../../core/ask.js";
import { configCapabilities } from "../../core/capabilities.js";
import type { HostAdapter } from "../../core/context/lens.js";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../core/context/runtime.js";
import type { CleanupReport, WorkPermit } from "../../core/lifecycle/index.js";
import type { QuestionChannelProvider } from "../../core/ports/ask.js";
import type { Capabilities } from "../../core/ports/index.js";
import type { SwitchHost } from "../../core/ports/switch.js";
import type { ToolHost } from "../../core/ports/tool-host.js";
import { originAgent, type RuntimeOrigin } from "../../core/runtime.js";
import {
  createSessionAgentResource,
  type SessionAgentRegistry,
} from "../../core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
} from "../../core/session/resources.js";
import { scanSkillDirectories } from "../../core/skills.js";
import type { SubagentDriver } from "../../core/subagent/driver.js";
import type {
  RunRegistry,
  RunScope,
  RunSnapshot,
} from "../../core/subagent/registry.js";
import { todoSourceFromStore } from "../../core/todo/source.js";
import type { ToolCallContext, ToolContribution } from "../../core/unit.js";
import { loadHtmlConverter } from "../../core/webfetch/native.js";
import type { HtmlConverter } from "../../core/webfetch/pipeline.js";
import { flushLogs, log } from "../../utils/logger.js";
import { createPiAdapter } from "./adapter.js";
import { createPiQuestionChannel } from "./ask-form.js";
import type { PiProcessScope } from "./config.js";
import { createPiEventHandlers } from "./handlers.js";
import { createPiHandoffTarget, type PiCommandCtx } from "./handoff-target.js";
import type { PiLifecycleContext } from "./lifecycle.js";
import {
  createPiLifecycleWiring,
  type PiLifecycleWiring,
  type PiSessionWorkRunner,
  SDK_STOP_REASON,
} from "./lifecycle-wiring.js";
import { createPiMessageInjector } from "./message-injector.js";
import type { PiProcessState } from "./process.js";
import {
  applyToolDefinitionContributions,
  buildPiCommandRegistrationPlan,
} from "./registration.js";
import { createPiHostServices, type PiCapabilities } from "./services.js";
import { createPiSubagentDriver } from "./subagent.js";
import { createPiHandoffIdentity } from "./switch-host.js";
import { mergeTerminalToolDetails, truecolorWrap } from "./terminal-details.js";
import { withAskVisibility } from "./tool-availability.js";
import {
  buildSubagentCardRenderer,
  buildTodoCardRenderer,
} from "./tui/index.js";
import { buildPiNoticeEntryRenderer } from "./tui/notice.js";
import { buildPiViewEntryRenderer } from "./tui/view.js";
import type {
  ExtensionAPI,
  PiCommandContext,
  PiEventHandlers,
} from "./types.js";
import { createPiViewHost } from "./view-host.js";

const __dirname = dirname(realpathSync(fileURLToPath(import.meta.url)));

/** Sources that name the agent of a session. */
export interface PiAgentSources {
  readonly sessionAgents: SessionAgentRegistry;
  readonly runs: RunRegistry;
  fixedAgent?: string;
  orchestrator: () => string | undefined;
}

/** Bound agent, then fixed agent, child run, orchestrator; hits are stored. */
export function buildPiResolveAgent(
  sources: PiAgentSources,
): (sessionID: string) => string | undefined {
  const { sessionAgents, runs } = sources;
  return (sessionID: string): string | undefined => {
    const known = sessionAgents.resolve(sessionID);
    if (known !== undefined) return known;
    const fixed = sources.fixedAgent;
    if (fixed !== undefined) {
      sessionAgents.bind(sessionID, fixed);
      return fixed;
    }
    const run = runs.findByChildSession(sessionID);
    if (run !== undefined) {
      sessionAgents.bind(sessionID, run.agent);
      return run.agent;
    }
    const orchestrator = sources.orchestrator();
    if (orchestrator === undefined) return undefined;
    sessionAgents.bind(sessionID, orchestrator);
    return orchestrator;
  };
}

type HtmlConverterLoader = () => HtmlConverter | null;

/** Wraps the loader; a missing converter logs a warning and yields null. */
export function loadPiHtmlConverter(
  loadConverter: HtmlConverterLoader = loadHtmlConverter,
): HtmlConverter | null {
  const converter = loadConverter();
  if (converter === null) {
    log.warn({ hook: "fetch-tool", event: "converter_unavailable" });
    return null;
  }
  return converter;
}

/** Fills capabilities from the config snapshot and the host dependencies. */
export function buildPiCapabilities(
  scope: PiProcessScope,
  processState: PiProcessState,
  hostDeps?: {
    contextRuntime?: ContextRuntime;
    adapter?: HostAdapter<unknown>;
    toolHost?: ToolHost;
    switchHost?: SwitchHost;
    getCommandCtx?: (sessionID: string) => PiCommandCtx | null | undefined;
    fixedAgent?: string;
    messageInjector?: Partial<Capabilities>["messageInjector"];
    runs?: RunScope;
    subagentDriver?: SubagentDriver;
    todoStore?: Partial<Capabilities>["todoStore"];
    directory?: string;
    zdebugExec?: Partial<Capabilities>["zdebugExec"];
    loadHtmlConverter?: HtmlConverterLoader;
    truncateHead?: Partial<Capabilities>["truncateHead"];
    askQuestionChannel?: Partial<Capabilities>["askQuestionChannel"];
    viewHost?: Partial<Capabilities>["viewHost"];
  },
): PiCapabilities {
  const { modeProfile, askConfig, subagentConfig, subagentModels } =
    scope.snapshot;

  let selectedOrchestrator: string | undefined;
  const resolveAgent = buildPiResolveAgent({
    sessionAgents: processState.sessionAgents,
    runs: processState.runs,
    ...(hostDeps?.fixedAgent === undefined
      ? {}
      : { fixedAgent: hostDeps.fixedAgent }),
    orchestrator: () => selectedOrchestrator,
  });
  const resolveCallerAgent = async (
    sessionID: string,
  ): Promise<string | undefined> => resolveAgent(sessionID);

  const htmlConverter =
    modeProfile === null ? null : (hostDeps?.loadHtmlConverter?.() ?? null);

  const contextRuntime = hostDeps?.contextRuntime ?? createContextRuntime();

  const values: Partial<Capabilities> = {
    ...configCapabilities(scope.snapshot),
    askTimeoutSeconds: askConfig?.timeoutSeconds,
    subagentTimeoutSeconds: subagentConfig?.timeoutSeconds,
    switchHost: hostDeps?.switchHost,
    subagentDriver: hostDeps?.subagentDriver,
    runs: hostDeps?.runs,
    todoStore: hostDeps?.todoStore,
    todoSource:
      hostDeps?.todoStore === undefined
        ? undefined
        : todoSourceFromStore(hostDeps.todoStore),
    subagentModels,
    htmlConverter: htmlConverter ?? undefined,
    truncateHead: hostDeps?.truncateHead,
    askQuestionChannel: hostDeps?.askQuestionChannel,
    viewHost: hostDeps?.viewHost,
    zdebugExec: hostDeps?.zdebugExec,
    contextRuntime,
    directory: hostDeps?.directory ?? process.cwd(),
    resolveCallerAgent,
    toolHost: hostDeps?.toolHost,
    messageInjector: hostDeps?.messageInjector,
    adapter: hostDeps?.adapter ?? createPiAdapter(),
    handoffTarget: createPiHandoffTarget({
      getCommandCtx: (sessionID) => hostDeps?.getCommandCtx?.(sessionID),
      identity: createPiHandoffIdentity(processState),
    }),
    resolveAgent,
  };

  return {
    values,
    adopt: (selection) => {
      selectedOrchestrator = selection.orchestrator;
    },
    resolveAgent,
    resolveCallerAgent,
  };
}

/** Resolves profile skills under the repository `skills` directory. */
export function collectSkillPaths(profileSkills: string[]): string[] {
  const skillsDir = resolve(__dirname, "../../../skills");
  return scanSkillDirectories(skillsDir, profileSkills);
}

/** Result shape pi expects back from a tool execute. */
export interface PiToolBridgeResult {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
}

interface PiRepaintSignal {
  content: [];
}

type PiOnUpdate = (partial: PiRepaintSignal) => void;

/** Wraps a tool contribution as the pi execute callback of one tool. */
export function buildPiToolExecute(
  tool: ToolContribution,
  run: PiSessionWorkRunner,
  publish: (sessionID: string, ctx: unknown) => void,
  questionChannel: QuestionChannelProvider,
  runs: RunRegistry,
): (
  toolCallId: unknown,
  params: unknown,
  signal: unknown,
  onUpdate: unknown,
  ctx: unknown,
) => Promise<PiToolBridgeResult> {
  return async (toolCallId, params, signal, onUpdate, ctx) => {
    const caller = signal instanceof AbortSignal ? signal : undefined;
    const result = await run.runSession(
      ctx,
      async (permit) => {
        publish(permit.sessionID, ctx);
        const channel = questionChannel(ctx);
        const repaint =
          typeof onUpdate === "function" ? (onUpdate as PiOnUpdate) : undefined;
        const call: ToolCallContext = {
          sessionID: permit.sessionID,
          ...(typeof toolCallId === "string" && toolCallId.length > 0
            ? { callID: toolCallId }
            : {}),
          signal: permit.signal,
          permit,
          notifyChanged: () => {
            if (repaint === undefined) return;
            try {
              repaint({ content: [] });
            } catch (err) {
              log.warn({
                hook: "pi-tool-bridge",
                event: "notify_changed_failed",
                sessionId: permit.sessionID,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          },
          ...(channel !== undefined ? { questionChannel: channel } : {}),
        };
        const outcome = await tool.execute(params, call);
        return {
          content: [{ type: "text" as const, text: outcome.text }],
          details: mergeTerminalToolDetails(toolCallId, outcome.data, runs),
        };
      },
      caller,
    );
    return result ?? { content: [], details: {} };
  };
}

/** Tool entry pi registers when the extension loads. */
export interface PiToolRegistration {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: object;
  readonly defaultActive?: boolean;
  readonly renderCall?: unknown;
  readonly renderResult?: unknown;
  readonly execute: (
    toolCallId: unknown,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<PiToolBridgeResult>;
}

/** Command entry pi registers when the extension loads. */
export interface PiCommandStart {
  readonly name: string;
  readonly description: string;
  readonly handler: (args: string, ctx: unknown) => Promise<void>;
}

/** Handlers, tools and renderers the extension registers. */
export interface PiStartPrepared extends PiEventHandlers {
  readonly tools: readonly PiToolRegistration[];
  readonly commands: readonly PiCommandStart[];
  readonly noticeRenderer: unknown;
  readonly viewRenderer: unknown;
}

/** Host and test overrides applied while the runtime starts. */
export interface PiStartOptions {
  subagentDriver?: SubagentDriver;
  directory?: string;
  zdebugExec?: Partial<Capabilities>["zdebugExec"];
  entryPath?: string;
  contextRuntime?: ContextRuntime;
  askQuestionChannel?: QuestionChannelProvider;
  applyToolDefinitions?: typeof applyToolDefinitionContributions;
  childRuntime?: (
    onClose: (close: () => Promise<CleanupReport>) => void,
    agent: string,
  ) => (pi: ExtensionAPI) => Promise<void>;
}

type PiExtensionDeclarations = ReturnType<
  typeof createPiHostServices
>["extension"];

type PiSessionDeclarations = ReturnType<typeof createPiHostServices>["session"];

/** Live runtime of one pi extension load. */
export interface PiRuntimeInstance {
  readonly contextRuntime: ContextRuntime;
  readonly askQuestionChannel: QuestionChannelProvider;
  readonly lifecycle: PiLifecycleWiring<
    PiExtensionDeclarations,
    PiSessionDeclarations
  >;
  readonly stop: () => Promise<CleanupReport>;
}

/** Inputs that create a runtime instance. */
export interface PiRuntimeInstanceInput {
  readonly scope: PiProcessScope;
  readonly origin: RuntimeOrigin;
  readonly process: PiProcessState;
  readonly piApi?: ExtensionAPI;
  readonly overrides?: PiStartOptions;
}

/** Start input that already holds the runtime instance. */
export interface PiStartInput extends PiRuntimeInstanceInput {
  readonly instance: PiRuntimeInstance;
}

/** Builds services and renderers; `stop` shuts the extension down. */
export function createPiRuntimeInstance(
  input: PiRuntimeInstanceInput,
): PiRuntimeInstance {
  const { scope, origin, process, piApi, overrides } = input;
  const fixedAgent = originAgent(origin);
  const appendEntry =
    typeof piApi?.appendEntry === "function"
      ? piApi.appendEntry.bind(piApi)
      : undefined;
  const agentColors = scope.snapshot.agentColors;
  const skillPermissions = scope.snapshot.skillPermissions;
  const colorizeAgent = (name: string): string => {
    const hex = agentColors[name];
    if (hex === undefined) return name;
    return truecolorWrap(hex, name);
  };
  const runTitle = (run: RunSnapshot): string => {
    const labelPart =
      run.label !== undefined && run.label.length > 0 ? ` · ${run.label}` : "";
    return `${colorizeAgent(run.agent)}${labelPart}`;
  };
  const agentBorderColorize = (
    run: RunSnapshot,
  ): ((text: string) => string) | undefined => {
    const hex = agentColors[run.agent];
    if (hex === undefined) return undefined;
    return (text) => truecolorWrap(hex, text);
  };

  const contextRuntime = overrides?.contextRuntime ?? createContextRuntime();
  const sessionCatalog = createSessionResourceCatalog([
    ...contextSessionResources(contextRuntime),
    createSessionAgentResource(process.sessionAgents),
  ]);

  const askQuestionChannel =
    overrides?.askQuestionChannel ?? createPiQuestionChannel;

  const declarations = createPiHostServices({
    scope,
    contextRuntime,
    sessionCatalog,
    piApi,
    appendEntry,
    colorizeAgent,
    titleForRun: runTitle,
    borderColorizeForRun: agentBorderColorize,
    process,
    capabilities: (ports) =>
      buildPiCapabilities(scope, process, {
        contextRuntime,
        runs: ports.runScope,
        adapter: ports.adapter,
        toolHost: ports.toolHost,
        switchHost: ports.switchHost.host,
        ...(fixedAgent === undefined ? {} : { fixedAgent }),
        directory: overrides?.directory,
        zdebugExec: overrides?.zdebugExec,
        getCommandCtx: (sessionID) =>
          ports.sessionContexts.commandForSession(sessionID),
        messageInjector: piApi ? createPiMessageInjector(piApi) : undefined,
        subagentDriver:
          overrides?.subagentDriver ??
          (piApi
            ? createPiSubagentDriver({
                skillPermissions,
                getProfileSkills: () => ports.profileCatalog.get(),
                collectSkillPaths,
                entryPath: overrides?.entryPath,
                ...(overrides?.childRuntime === undefined
                  ? {}
                  : { createChildExtension: overrides.childRuntime }),
              })
            : undefined),
        todoStore: piApi === undefined ? undefined : ports.todo,
        loadHtmlConverter: loadPiHtmlConverter,
        truncateHead,
        askQuestionChannel,
        viewHost: createPiViewHost(appendEntry),
      }),
  });

  const resolveSessionID = (ctx: unknown): string | undefined =>
    (ctx as PiLifecycleContext | undefined)?.sessionManager?.getSessionId?.();

  const lifecycle = createPiLifecycleWiring({
    extensionServices: declarations.extension,
    sessionServices: declarations.session,
    sessionCatalog,
    getSessionID: resolveSessionID,
  });

  const stop = async (): Promise<CleanupReport> => {
    try {
      return await lifecycle.stopExtension({
        type: "session_shutdown",
        reason: SDK_STOP_REASON,
      });
    } finally {
      flushLogs();
    }
  };

  return { contextRuntime, askQuestionChannel, lifecycle, stop };
}

/** Activates the extension and returns the registrations pi needs. */
export async function preparePiStart(
  input: PiStartInput,
): Promise<PiStartPrepared> {
  const { scope, origin, piApi, overrides, instance } = input;
  const fixedAgent = originAgent(origin);
  const applyToolDefinitions =
    overrides?.applyToolDefinitions ?? applyToolDefinitionContributions;
  const skillPermissions = scope.snapshot.skillPermissions;
  const { contextRuntime, askQuestionChannel, lifecycle } = instance;

  const extension = await lifecycle.activateExtension();
  const {
    sessionContexts,
    capabilities,
    todo,
    profileCatalog,
    toolBaselines,
    fleet,
    switchHost,
    composition,
    loop,
  } = extension.services;

  const { composed } = composition;
  const { resolveAgent, resolveCallerAgent } = capabilities;
  const { runScope: runs } = extension.services;
  const snapshot = scope.snapshot;

  const hasSettledHandlers = loop.engine !== undefined;

  const askRegistered =
    piApi?.registerTool !== undefined &&
    Object.values(composed.tools).some((tool) => tool.name === ASK_TOOL_NAME);

  const askDeniedByPrimary = (sessionID: string): boolean => {
    const primary = resolveAgent(sessionID);
    if (primary === undefined) return true;
    return (snapshot.agentPermissions[primary] ?? []).includes(ASK_TOOL_NAME);
  };

  const applyToolSet = (
    sessionID: string,
    ctx: unknown,
    candidates: readonly string[],
  ): void => {
    const next = withAskVisibility(candidates, {
      registered: askRegistered,
      available: askQuestionChannel(ctx) !== undefined,
      denied: askDeniedByPrimary(sessionID),
    });
    const current = piApi?.getActiveTools?.();
    if (
      current !== undefined &&
      current.length === next.length &&
      next.every((tool, index) => current[index] === tool)
    ) {
      return;
    }
    piApi?.setActiveTools?.(next);
    const hadAsk = candidates.includes(ASK_TOOL_NAME);
    const hasAsk = next.includes(ASK_TOOL_NAME);
    if (hadAsk !== hasAsk) {
      log.debug({
        hook: "permissions",
        event: hasAsk ? "ask_tool_activated" : "ask_tool_hidden",
        sessionId: sessionID,
      });
    }
  };

  let degraded = false;
  const applyActiveTools = (sessionID: string, ctx: unknown): void => {
    const primary = resolveAgent(sessionID);
    const baseline =
      primary === undefined ? undefined : toolBaselines.primary();
    if (baseline === undefined || baseline.length === 0) {
      if (fixedAgent !== undefined) {
        if (degraded) return;
        piApi?.setActiveTools?.([]);
        degraded = true;
        log.warn({
          hook: "permissions",
          event: "baseline_unavailable",
          agent: fixedAgent,
          sessionId: sessionID,
        });
        return;
      }
      const current = piApi?.getActiveTools?.();
      if (current !== undefined) applyToolSet(sessionID, ctx, current);
      return;
    }
    degraded = false;
    const denied =
      primary === undefined ? [] : (snapshot.agentPermissions[primary] ?? []);
    const deniedSet = new Set(denied);
    applyToolSet(
      sessionID,
      ctx,
      baseline.filter((tool) => !deniedSet.has(tool)),
    );
    const removed = denied.filter((tool) => baseline.includes(tool));
    if (removed.length > 0) {
      log.info({
        hook: "permissions",
        event: "primary_tools_trimmed",
        agent: primary,
        removed,
      });
    }
  };

  const registerFleetWidget = (sessionID: string | undefined): void => {
    fleet.register(sessionID);
  };

  log.info({
    hook: "plugin",
    event: "plugin_init",
    agents: composed.agents.map((agent) => agent.name),
    skills: composed.skills.map((skill) => skill.name),
    limits: snapshot.limits,
  });

  profileCatalog.publish(composed.skills.map((skill) => skill.name));

  const definitionEnrichedTools = await applyToolDefinitions(
    composed.tools,
    composed.toolDefinition,
  );
  const cardRenderers = new Map([
    ["subagent", buildSubagentCardRenderer(runs)],
    ["todo", buildTodoCardRenderer()],
  ]);
  const tools: PiToolRegistration[] = [];
  const registered = new Set<string>();
  for (const tool of Object.values(definitionEnrichedTools)) {
    if (registered.has(tool.name)) continue;
    registered.add(tool.name);
    const args = tool.args ?? {};
    const required = tool.required ?? Object.keys(args);
    const card = cardRenderers.get(tool.name);
    tools.push({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      ...(tool.name === ASK_TOOL_NAME ? { defaultActive: false } : {}),
      ...(card === undefined
        ? {}
        : { renderCall: card.renderCall, renderResult: card.renderResult }),
      parameters: {
        type: "object",
        properties: args,
        ...(required.length > 0 ? { required } : {}),
      } as unknown as object,
      execute: buildPiToolExecute(
        tool,
        lifecycle,
        (sessionID, ctx) => sessionContexts.bind(sessionID, ctx),
        askQuestionChannel,
        runs,
      ),
    });
  }

  const commands: PiCommandStart[] = buildPiCommandRegistrationPlan(
    composed.commands,
  ).map((registration) => ({
    name: registration.name,
    description: registration.description,
    handler: async (args: string, ctx: unknown): Promise<void> => {
      const work = (permit: WorkPermit) => {
        sessionContexts.bindCommand(permit.sessionID, ctx as PiCommandCtx);
        return registration.handler(args, ctx as PiCommandContext, permit);
      };
      await (registration.replacesSession
        ? lifecycle.runControl(ctx, work)
        : lifecycle.runSession(ctx, work));
    },
  }));

  const noticeRenderer = buildPiNoticeEntryRenderer();

  const viewRenderer = buildPiViewEntryRenderer();

  const handlers = createPiEventHandlers({
    sessionContexts,
    contextRuntime,
    composed,
    hasSettledHandlers,
    skillPermissions,
    getProfileSkills: () => profileCatalog.get(),
    collectSkillPaths,
    applyActiveTools,
    registerFleetWidget,
    refreshTodoView: (sessionID) => fleet.refreshTodoView(sessionID),
    seedTodoView: (sessionID) => fleet.seedTodoView(sessionID),
    claimPendingSwitchOps: (sessionID, facts) => {
      if (fixedAgent !== undefined) return;
      switchHost.claimPending(sessionID, facts);
    },
    drainPendingSwitchOps: (sessionID, ctx) => {
      if (fixedAgent !== undefined) return;
      const deferred = switchHost.drainPendingOps(sessionID);
      if (deferred === undefined) return;
      applyToolSet(sessionID, ctx, deferred);
    },
    runs,
    invalidateTodo: (sessionId) => todo.invalidate(sessionId),
    resolveAgent,
    resolveCallerAgent,
    ...(fixedAgent === undefined ? {} : { fixedAgent }),
    runSession: (ctx, work, signal) =>
      lifecycle.runSession(
        ctx,
        (permit, services) =>
          work(permit, {
            settle: services.settleState,
            loop: services.loopSession,
          }),
        signal,
      ),
    startSession: (event, ctx) => lifecycle.startSession(event, ctx),
    stopExtension: (event) => lifecycle.stopExtension(event),
  });

  return { ...handlers, tools, commands, noticeRenderer, viewRenderer };
}
