import {
  defineCompositionService,
  type HostCapabilities,
} from "../../core/compose.js";
import {
  type ConfigSnapshot,
  configCapabilities,
  type ProcessScope,
} from "../../core/config-snapshot.js";
import type { ContextRuntime } from "../../core/context/runtime.js";
import {
  defineExtensionService,
  defineSessionService,
  type ServiceMap,
  type SessionScope,
} from "../../core/lifecycle/index.js";
import { createLoopEngine, type LoopSession } from "../../core/loop/index.js";
import { ORCHESTRATOR_AGENT_NAME } from "../../core/orchestrator.js";
import type { ProcessState } from "../../core/process-state.js";
import {
  defineSessionResourcesService,
  type SessionResourceCatalog,
} from "../../core/session/resources.js";
import type { RunScope } from "../../core/subagent/registry.js";
import { REGISTRY } from "../../registry.js";
import { createOpenCodeAdapter } from "./adapter.js";
import {
  createOpenCodeHandoffTarget,
  type OpenCodeHandoffSession,
} from "./handoff-target.js";
import {
  createOpenCodeMessageInjector,
  type OpenCodeInjectorSession,
} from "./message-injector.js";
import type { ZooRpcEmitter } from "./rpc.js";
import {
  createOpenCodeSubagentTracker,
  type OpenCodeSubagentTracker,
} from "./subagent-source.js";
import {
  createOpenCodeTodoSource,
  createOpenCodeTodoStore,
  type OpenCodeStorage,
  type OpenCodeTodoStore,
} from "./todo-store.js";
import {
  createOpenCodeHistoryFetcher,
  createOpenCodeToolHost,
  type OpenCodeToolHostSession,
  resolveSessionAgent,
} from "./tool-host.js";

/** V2 session API subset required by OpenCode host services. */
export type OpenCodeServiceSession = OpenCodeToolHostSession &
  OpenCodeHandoffSession & {
    readonly prompt?: (input: {
      readonly sessionID: string;
      readonly id?: string | null;
      readonly text: string;
      readonly delivery?: "steer" | "queue" | null;
      readonly metadata?: {
        readonly zooInjected?: boolean;
        readonly zooContinuation?: boolean;
      };
    }) => Promise<unknown>;
    readonly switchAgent?: OpenCodeInjectorSession["switchAgent"];
  };

/** Host handles the OpenCode V2 service graph binds to config and sessions. */
export interface OpenCodeServiceHost {
  readonly scope: ProcessScope<ConfigSnapshot>;
  readonly session: OpenCodeServiceSession | null | undefined;
  readonly storage: OpenCodeStorage;
  readonly directory: string;
  readonly process: ProcessState;
  readonly contextRuntime: ContextRuntime;
  readonly sessionCatalog: SessionResourceCatalog;
  readonly rpcEmitter: ZooRpcEmitter;
}

/** Host capabilities plus the agent resolvers the OpenCode hooks call. */
export interface OpenCodeCapabilities extends HostCapabilities {
  readonly resolveAgent: (sessionID: string) => string | undefined;
  readonly resolveCallerAgent: (
    sessionID: string,
  ) => Promise<string | undefined>;
}

/** Per-session flags for aborts and injected echoes the loop consumes. */
export interface OpenCodeSessionState {
  readonly sessionID: string;
  readonly loop: LoopSession | undefined;
  markAborted(): void;
  takeAborted(): boolean;
  expectEcho(messageID: string): void;
  takeEcho(messageID: string | undefined): boolean;
  clearEcho(): void;
}

function createSessionRuntime(
  sessionID: string,
  loop: LoopSession | undefined,
): OpenCodeSessionState {
  let aborted = false;
  let echoMessageID: string | undefined;

  return {
    sessionID,
    loop,
    markAborted() {
      aborted = true;
    },
    takeAborted() {
      const observed = aborted;
      aborted = false;
      return observed;
    },
    expectEcho(messageID) {
      echoMessageID = messageID;
    },
    takeEcho(messageID) {
      if (echoMessageID === undefined || messageID !== echoMessageID) {
        return false;
      }
      echoMessageID = undefined;
      return true;
    },
    clearEcho() {
      echoMessageID = undefined;
    },
  };
}

/** Builds the extension and session service declarations for OpenCode V2. */
export function createOpenCodeHostServices(host: OpenCodeServiceHost) {
  const runs = host.process.runs.createScope();

  const runScope = defineExtensionService({
    name: "runScope",
    deps: [],
    create: (): RunScope => runs,
    dispose: (scope) => scope.dispose(),
  });

  const todoStore = defineExtensionService({
    name: "todoStore",
    deps: [],
    create: (): OpenCodeTodoStore =>
      createOpenCodeTodoStore(host.storage, {
        onChange: (sessionId) => {
          void host.rpcEmitter?.emitStateChanged({
            sessionID: sessionId,
            reason: "todo",
          });
        },
      }),
    dispose: (store) => store.flush(),
  });

  const subagentTracker = defineExtensionService({
    name: "subagentTracker",
    deps: [runScope],
    create: ({ deps }): OpenCodeSubagentTracker =>
      createOpenCodeSubagentTracker({
        runs: deps.runScope,
        onStateChange: (sessionID, reason) => {
          void host.rpcEmitter.emitStateChanged({ sessionID, reason });
        },
      }),
  });

  const capabilities = defineExtensionService({
    name: "capabilities",
    deps: [runScope, todoStore],
    create: ({ deps }): OpenCodeCapabilities => {
      const resolveAgent = (sessionID: string): string | undefined =>
        host.process.sessionAgents.resolve(sessionID);
      const resolveCallerAgent = (sessionID: string) =>
        resolveSessionAgent(sessionID, host.session, resolveAgent);
      const session = host.session;
      const promptFn = session?.prompt;
      const injectorSession: OpenCodeInjectorSession | null | undefined =
        session == null
          ? session
          : {
              ...(typeof promptFn === "function"
                ? {
                    prompt: (input) =>
                      promptFn({
                        sessionID: input.sessionID,
                        text: input.text,
                        ...(input.delivery !== undefined
                          ? { delivery: input.delivery }
                          : {}),
                        ...(input.metadata?.zooInjected === true
                          ? { metadata: { zooInjected: true } }
                          : {}),
                      }),
                  }
                : {}),
              ...(typeof session.switchAgent === "function"
                ? { switchAgent: session.switchAgent }
                : {}),
            };
      return {
        values: {
          ...configCapabilities(host.scope.snapshot),
          runs: deps.runScope,
          contextRuntime: host.contextRuntime,
          todoStore: deps.todoStore,
          todoSource: createOpenCodeTodoSource(deps.todoStore),
          directory: host.directory,
          resolveAgent,
          resolveCallerAgent,
          toolHost: createOpenCodeToolHost(
            host.session,
            resolveAgent,
            host.rpcEmitter,
          ),
          fetchHistory: createOpenCodeHistoryFetcher(host.session),
          adapter: createOpenCodeAdapter(),
          messageInjector: createOpenCodeMessageInjector(
            injectorSession,
            resolveAgent,
          ),
          handoffTarget: createOpenCodeHandoffTarget(
            host.session,
            host.directory,
            host.rpcEmitter,
          ),
        },
        resolveAgent,
        resolveCallerAgent,
      };
    },
  });

  const composition = defineCompositionService({
    scope: host.scope,
    capabilities,
    units: REGISTRY,
    orchestrator: ORCHESTRATOR_AGENT_NAME,
  });

  const loop = defineExtensionService({
    name: "loop",
    deps: [composition],
    create: ({ deps }) => {
      const strategies = deps.composition.composed.onSettled;
      return {
        engine:
          strategies.length > 0 ? createLoopEngine([...strategies]) : undefined,
      };
    },
  });

  const sessionRuntime = defineSessionService({
    name: "sessionRuntime",
    deps: [loop],
    create: ({ deps, sessionID }) =>
      createSessionRuntime(
        sessionID,
        deps.loop.engine?.createSession(sessionID),
      ),
  });

  return {
    extension: [
      runScope,
      todoStore,
      subagentTracker,
      capabilities,
      composition,
      loop,
    ] as const,
    session: [
      sessionRuntime,
      defineSessionResourcesService(host.sessionCatalog),
    ] as const,
  };
}

/** Service declaration set the host service builder returns. */
export type OpenCodeServiceDeclarations = ReturnType<
  typeof createOpenCodeHostServices
>;

/** Reads the session runtime from a scope; a stopped scope yields null. */
export function sessionScopeState(
  scope: SessionScope<
    ServiceMap<OpenCodeServiceDeclarations["session"]>
  > | null,
): OpenCodeSessionState | null {
  if (scope === null) return null;
  return scope.services.sessionRuntime;
}
