import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcDomain } from "@opencode/plugin/promise/rpc";
import type {
  ConfigSnapshot,
  ProcessScope,
} from "../../core/config-snapshot.js";
import type { ContextRuntime } from "../../core/context/runtime.js";
import { createContextRuntime } from "../../core/context/runtime.js";
import type { CleanupReport } from "../../core/lifecycle/index.js";
import type { ProcessState } from "../../core/process-state.js";
import type { RuntimeOwner } from "../../core/runtime.js";
import { createSessionAgentResource } from "../../core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
} from "../../core/session/resources.js";
import { flushLogs, log } from "../../utils/logger.js";
import {
  type OpenCodeEventContext,
  type OpenCodeEventLoopHandle,
  startEventLoop,
} from "./events.js";
import {
  createOpenCodeTokenCache,
  type OpenCodeHookContext,
  registerHooks,
} from "./hooks.js";
import { createOpenCodeLifecycleWiring } from "./lifecycle-wiring.js";
import {
  createZooRpcEmitter,
  ZooRpc,
  type ZooRpcEventSink,
  type ZooRpcGetSessionStateInput,
} from "./rpc.js";
import {
  createOpenCodeHostServices,
  type OpenCodeServiceSession,
  sessionScopeState,
} from "./services.js";
import type { OpenCodeStorage, OpenCodeTodoStore } from "./todo-store.js";
import {
  type OpenCodeTransformContext,
  registerTransforms,
} from "./transforms.js";

const DEFAULT_SKILLS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../skills",
);

/** V2 plugin context subset required by ZooKeeper's OpenCode server entry. */
export interface OpenCodePluginContext {
  readonly location: { readonly directory: string };
  readonly storage: OpenCodeStorage;
  readonly session: OpenCodeServiceSession &
    OpenCodeHookContext["session"] &
    OpenCodeEventContext["session"];
  readonly agent: OpenCodeTransformContext["agent"];
  readonly skill: OpenCodeTransformContext["skill"];
  readonly tool: OpenCodeTransformContext["tool"] & OpenCodeHookContext["tool"];
  readonly command: OpenCodeTransformContext["command"];
  readonly model: OpenCodeHookContext["model"];
  readonly event: OpenCodeEventContext["event"];
  readonly rpc: Pick<RpcDomain, "register">;
}

/** Test seams for start: context runtime and skill directory override. */
export interface OpenCodeStartOverrides {
  contextRuntime?: ContextRuntime;
  skillsDir?: string;
}

/** Prepared V2 plugin start result carrying cleanup and dispose handles. */
export interface OpenCodeStartPrepared {
  readonly cleanup: () => Promise<void>;
  readonly dispose: () => Promise<CleanupReport>;
}

/** Published V2 plugin handles returned by `buildPlugin`. */
export interface OpenCodeStartPublication {
  readonly cleanup: () => Promise<void>;
  readonly dispose: () => Promise<CleanupReport>;
}

/** Inputs that bind the plugin runtime to one host process scope. */
export interface OpenCodeRuntimeInput {
  readonly scope: ProcessScope<ConfigSnapshot>;
  readonly process: ProcessState;
  readonly pluginInput: OpenCodePluginContext;
  readonly overrides?: OpenCodeStartOverrides;
}

/** Builds the runtime owner; stop aborts events, disposes registrations, and flushes stores. */
export function createOpenCodeRuntime(
  input: OpenCodeRuntimeInput,
): RuntimeOwner<OpenCodeStartPrepared, OpenCodeStartPublication> {
  const { scope, process, pluginInput, overrides } = input;
  const directory = pluginInput.location?.directory ?? "";
  const contextRuntime = overrides?.contextRuntime ?? createContextRuntime();
  const skillsDir = overrides?.skillsDir ?? DEFAULT_SKILLS_DIR;

  const sessionCatalog = createSessionResourceCatalog([
    ...contextSessionResources(contextRuntime),
    createSessionAgentResource(process.sessionAgents),
  ]);

  let rpcSink: ZooRpcEventSink | null = null;
  const rpcEmitter = createZooRpcEmitter({
    emit: (...args) => (rpcSink ? rpcSink.emit(...args) : Promise.resolve()),
  });

  const hostServices = createOpenCodeHostServices({
    scope,
    session: pluginInput.session,
    storage: pluginInput.storage,
    directory,
    process,
    contextRuntime,
    sessionCatalog,
    rpcEmitter,
  });

  const lifecycle = createOpenCodeLifecycleWiring({
    extensionServices: hostServices.extension,
    sessionServices: hostServices.session,
    sessionCatalog,
  });

  const registrations: Registration[] = [];
  let eventLoop: OpenCodeEventLoopHandle | undefined;
  let todoStoreRef: OpenCodeTodoStore | undefined;
  let stopPromise: Promise<CleanupReport> | undefined;

  const stop = async (): Promise<CleanupReport> => {
    stopPromise ??= (async () => {
      try {
        if (eventLoop !== undefined) {
          await eventLoop.stop();
        }
        rpcSink = null;
        if (registrations.length > 0) {
          const results = await Promise.allSettled(
            registrations.splice(0).map((reg) => reg.dispose()),
          );
          for (const res of results) {
            if (res.status === "rejected") {
              log.warn({
                hook: "plugin",
                event: "registration_dispose_failed",
                error: String(res.reason),
              });
            }
          }
        }
        await todoStoreRef?.flush();
        return await lifecycle.dispose();
      } finally {
        flushLogs();
      }
    })();
    return stopPromise;
  };

  const cleanup = async (): Promise<void> => {
    await stop();
  };

  async function prepare(): Promise<OpenCodeStartPrepared> {
    const { services } = await lifecycle.activateExtension();
    const { capabilities, composition, subagentTracker, todoStore } = services;
    todoStoreRef = todoStore;
    const { composed, selection } = composition;

    log.info({
      hook: "plugin",
      event: "plugin_init",
      agents: composed.agents.map((a) => a.name),
      skills: composed.skills.map((s) => s.name),
      limits: capabilities.values.limits,
    });

    const rpcReg = await pluginInput.rpc.register(ZooRpc, {
      getSessionState: async (rawInput) => {
        const { sessionID } = rawInput as ZooRpcGetSessionStateInput;
        const exists = lifecycle.hasSession(sessionID);
        const counts = exists
          ? await lifecycle.runSession(sessionID, (permit) =>
              contextRuntime.read(permit, (state) => {
                let foldedCount = 0;
                for (const block of state.blocks.values()) {
                  if (block.status === "active") foldedCount += 1;
                }
                let releasedCount = 0;
                for (const mark of state.marks.values()) {
                  if (mark.effective) releasedCount += 1;
                }
                return { foldedCount, releasedCount };
              }),
            )
          : undefined;
        const cachedAgent = capabilities.resolveAgent(sessionID);
        const agent = exists
          ? await capabilities.resolveCallerAgent(sessionID)
          : cachedAgent;
        const mode = scope.snapshot.modeProfile?.name;
        const todos = await todoStore.peek(sessionID);
        return {
          sessionID,
          ...(mode !== undefined ? { mode } : {}),
          ...(agent !== undefined ? { agent } : {}),
          foldedCount: counts?.foldedCount ?? 0,
          releasedCount: counts?.releasedCount ?? 0,
          subagents: subagentTracker.listForSession(sessionID),
          todos,
        };
      },
    });
    rpcSink = rpcReg.events;
    registrations.push(rpcReg);

    registrations.push(
      ...(await registerTransforms(pluginInput, {
        composed,
        selection,
        agentModes: scope.snapshot.agentModes,
        runSession: lifecycle,
        skillsDir,
      })),
    );

    const tokenCache = createOpenCodeTokenCache();

    registrations.push(
      ...(await registerHooks(pluginInput, {
        composed,
        agentModes: scope.snapshot.agentModes,
        contextRuntime,
        runSession: lifecycle,
        sessionAgents: process.sessionAgents,
        tokenCache,
        resolveCallerAgent: capabilities.resolveCallerAgent,
      })),
    );

    eventLoop = startEventLoop(pluginInput, {
      orchestrator: selection.orchestrator,
      sessionAgents: process.sessionAgents,
      resolveAgent: capabilities.resolveAgent,
      resolveCallerAgent: capabilities.resolveCallerAgent,
      subagentTracker,
      todoStore,
      tokenCache,
      runSession: lifecycle,
      sessions: {
        sessionState: async (sessionID) =>
          sessionScopeState(await lifecycle.ensureSession(sessionID)),
        handleEvent: (event) => lifecycle.handleEvent(event),
      },
    });

    return { cleanup, dispose: stop };
  }

  return {
    publisher: {
      prepare,
      publish: (prepared) => ({
        cleanup: prepared.cleanup,
        dispose: prepared.dispose,
      }),
    },
    stop,
  };
}
