import { configCapabilities } from "../../core/capabilities.js";
import {
  defineCompositionService,
  type HostCapabilities,
} from "../../core/composition.js";
import type {
  ConfigSnapshot,
  ProcessScope,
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
import type { Capabilities } from "../../core/ports/index.js";
import type { ProcessState } from "../../core/process-state.js";
import {
  defineSessionResourcesService,
  type SessionResourceCatalog,
} from "../../core/session/resources.js";
import type { RunScope } from "../../core/subagent/registry.js";
import { REGISTRY } from "../../registry.js";
import { createV1Adapter } from "./adapter.js";
import { readHostMaterialisation } from "./config.js";
import { createOpenCodeHandoffTarget } from "./handoff-target.js";
import { createOpenCodeMessageInjector } from "./message-injector.js";
import { todoSourceFromClient } from "./todo-source.js";
import { createV1ToolHost, resolveSessionAgent } from "./tool-host.js";

/** Host handles the OpenCode service graph binds to config and sessions. */
export interface OpenCodeServiceHost {
  readonly scope: ProcessScope<ConfigSnapshot>;
  readonly client: any;
  readonly directory: string;
  readonly process: ProcessState;
  readonly contextRuntime: ContextRuntime;
  readonly sessionCatalog: SessionResourceCatalog;
  readonly zdebugExec?: Partial<Capabilities>["zdebugExec"];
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

/** Builds the extension and session service declarations for OpenCode. */
export function createOpenCodeHostServices(host: OpenCodeServiceHost) {
  const runs = host.process.runs.createScope();

  const runScope = defineExtensionService({
    name: "runScope",
    deps: [],
    create: (): RunScope => runs,
    dispose: (scope) => scope.dispose(),
  });

  const capabilities = defineExtensionService({
    name: "capabilities",
    deps: [runScope],
    create: async ({ deps }): Promise<OpenCodeCapabilities> => {
      const resolveAgent = (sessionID: string): string | undefined =>
        host.process.sessionAgents.resolve(sessionID);
      const resolveCallerAgent = (sessionID: string) =>
        resolveSessionAgent(sessionID, host.client, resolveAgent);
      const materialisation =
        host.scope.snapshot.modeProfile === null
          ? undefined
          : await readHostMaterialisation(host.client);
      return {
        values: {
          ...configCapabilities(host.scope.snapshot),
          runs: deps.runScope,
          contextRuntime: host.contextRuntime,
          todoSource: todoSourceFromClient(host.client),
          directory: host.directory,
          zdebugExec: host.zdebugExec,
          resolveAgent,
          resolveCallerAgent,
          toolHost: createV1ToolHost(host.client, resolveAgent),
          adapter: createV1Adapter(),
          messageInjector: createOpenCodeMessageInjector(
            host.client,
            resolveAgent,
          ),
          handoffTarget: createOpenCodeHandoffTarget(
            host.client,
            host.directory,
          ),
        },
        ...(materialisation === undefined ? {} : { materialisation }),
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
    extension: [runScope, capabilities, composition, loop] as const,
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
