import type { HostCapabilities } from "../../core/composition.js";
import { defineCompositionService } from "../../core/composition.js";
import type { ContextRuntime } from "../../core/context/runtime.js";
import {
  defineExtensionService,
  defineSessionService,
} from "../../core/lifecycle/index.js";
import {
  createLoopEngine,
  type LoopEngine,
  type LoopSession,
} from "../../core/loop/index.js";
import { ORCHESTRATOR_AGENT_NAME } from "../../core/orchestrator.js";
import type { SwitchHost } from "../../core/ports/switch.js";
import {
  defineSessionResourcesService,
  type SessionResourceCatalog,
} from "../../core/session/resources.js";
import type {
  RunRegistry,
  RunScope,
  RunSnapshot,
} from "../../core/subagent/registry.js";
import type { FetchCandidates } from "../../core/todo/store.js";
import { REGISTRY } from "../../registry.js";
import { log } from "../../utils/logger.js";
import { createPiAdapter } from "./adapter.js";
import type { PiProcessScope } from "./config.js";
import {
  createPiFleetSession,
  createPiFleetSessionRegistry,
  type PiFleetSession,
} from "./fleet-session.js";
import type { PiProcessState } from "./process.js";
import {
  createPiSessionContexts,
  type PiSessionContexts,
} from "./session-contexts.js";
import type { PiHistoryEntry } from "./subagent-scan.js";
import {
  createPiSwitchHost,
  type PiSessionStartFacts,
  type PiSwitchHostController,
} from "./switch-host.js";
import { scanTodoSnapshots } from "./todo-scan.js";
import { createPiTodoSessions } from "./todo-sessions.js";
import { createPiToolHost, type PiAppendEntry } from "./tool-host.js";
import type { ExtensionAPI } from "./types.js";

/** Copy of the tools pi had active before the extension trimmed them. */
export interface PiToolBaselines {
  primary(): string[] | undefined;
  release(): void;
}

/** Captures the active tools once; after release the baseline is undefined. */
export function createPiToolBaselines(
  piApi: ExtensionAPI | undefined,
): PiToolBaselines {
  let shared: string[] | undefined;
  let released = false;

  const capture = (): string[] | undefined => {
    if (shared === undefined) {
      shared = piApi?.getActiveTools?.()?.slice();
    }
    return shared;
  };

  return {
    primary() {
      return released ? undefined : capture();
    },
    release() {
      released = true;
      shared = undefined;
    },
  };
}

/** Skill names of the active profile, published after composition. */
export interface PiProfileCatalog {
  publish(names: readonly string[]): void;
  get(): string[];
  release(): void;
}

/** Copies on the way in and out; publishes after release are ignored. */
export function createPiProfileCatalog(): PiProfileCatalog {
  let published: string[] = [];
  let released = false;

  return {
    publish(names) {
      if (released) return;
      published = [...names];
    },
    get() {
      return [...published];
    },
    release() {
      released = true;
      published = [];
    },
  };
}

/** Prompt nesting depth plus the turns of the last settled run. */
export interface PiSettleState {
  enterPrompt(): void;
  leavePrompt(): void;
  resetPrompt(): void;
  awaitingInput(): boolean;
  recordRun(messages: readonly unknown[]): void;
  lastRun(): readonly unknown[];
  release(): void;
}

/** State changes stop at release; reads then report no pending prompt. */
export function createPiSettleState(): PiSettleState {
  let promptDepth = 0;
  let lastRun: readonly unknown[] = [];
  let released = false;

  return {
    enterPrompt() {
      if (released) return;
      promptDepth += 1;
    },
    leavePrompt() {
      if (released) return;
      if (promptDepth > 0) promptDepth -= 1;
    },
    resetPrompt() {
      if (released) return;
      promptDepth = 0;
    },
    awaitingInput() {
      return promptDepth > 0;
    },
    recordRun(messages) {
      if (released) return;
      lastRun = messages;
    },
    lastRun() {
      return lastRun;
    },
    release() {
      released = true;
      promptDepth = 0;
      lastRun = [];
    },
  };
}

/** Session service that releases the settle state when the session ends. */
export const piSettleStateService = defineSessionService({
  name: "settleState",
  deps: [],
  create: () => createPiSettleState(),
  dispose: (state) => state.release(),
});

/** Session services handed to settle and loop work. */
export interface PiSessionServices {
  readonly settle: PiSettleState;
  readonly loop: LoopSession | undefined;
}

/** Fleet view refresh calls keyed by session. */
export interface PiFleetFacade {
  refresh(sessionID: string | undefined): void;
  refreshTodoView(sessionID: string | undefined): void;
  seedTodoView(sessionID: string | undefined): void;
  register(sessionID: string | undefined): void;
}

/** Fleet facade plus the session attach, detach and dispose hooks. */
export interface PiFleetSurface extends PiFleetFacade {
  attach(session: PiFleetSession): void;
  detach(session: PiFleetSession): void;
  dispose(): void;
}

/** Switch host of the runtime; undefined when pi exposes no API. */
export interface PiSwitchSurface {
  readonly host: SwitchHost | undefined;
  claimPending(sessionID: string, facts: PiSessionStartFacts): void;
  drainPendingOps(sessionID: string): string[] | undefined;
}

/** Host facts and renderers the service graph reads. */
export interface PiServiceHost {
  readonly scope: PiProcessScope;
  readonly process: PiProcessState;
  readonly piApi?: ExtensionAPI;
  readonly appendEntry?: PiAppendEntry;
  capabilities(ports: PiCompositionPorts): PiCapabilities;
  readonly contextRuntime: ContextRuntime;
  readonly sessionCatalog: SessionResourceCatalog;
  colorizeAgent(name: string): string;
  titleForRun(run: RunSnapshot): string;
  borderColorizeForRun(
    run: RunSnapshot,
  ): ((text: string) => string) | undefined;
}

/** Services that the capability wiring and the switch wiring read. */
export interface PiCompositionPorts {
  readonly sessionContexts: PiSessionContexts;
  readonly adapter: ReturnType<typeof createPiAdapter>;
  readonly toolHost: ReturnType<typeof createPiToolHost>;
  readonly todo: ReturnType<typeof createPiTodoSessions>;
  readonly profileCatalog: PiProfileCatalog;
  readonly toolBaselines: PiToolBaselines;
  readonly fleet: PiFleetFacade;
  readonly switchHost: PiSwitchSurface;
  readonly runScope: RunScope;
}

/** Capabilities plus the agent resolution the pi host adds. */
export interface PiCapabilities extends HostCapabilities {
  readonly resolveAgent: (sessionID: string) => string | undefined;
  readonly resolveCallerAgent: (
    sessionID: string,
  ) => Promise<string | undefined>;
}

function createTodoCandidates(
  sessionContexts: PiSessionContexts,
): FetchCandidates {
  return async (sessionId) => {
    const sessionManager =
      sessionContexts.forSession(sessionId)?.sessionManager;
    if (sessionManager?.getBranch === undefined) return [];
    try {
      return scanTodoSnapshots(sessionManager.getBranch() as PiHistoryEntry[]);
    } catch (err) {
      log.warn({
        hook: "plugin",
        event: "todo_history_failed",
        error: String(err),
      });
      throw err;
    }
  };
}

function createPiFleetSurface(runs: RunRegistry): PiFleetSurface {
  const sessions = createPiFleetSessionRegistry();
  const unsubscribe = runs.subscribe((change) => {
    sessions.refresh(change.parentSession);
  });

  return {
    refresh: (sessionID) => sessions.refresh(sessionID),
    refreshTodoView: (sessionID) => sessions.refreshTodoView(sessionID),
    seedTodoView: (sessionID) => sessions.seedTodoView(sessionID),
    register: (sessionID) => sessions.register(sessionID),
    attach: (session) => sessions.bind(session),
    detach: (session) => sessions.release(session),
    dispose: () => unsubscribe(),
  };
}

function createPiSwitchSurface(
  host: PiServiceHost,
  deps: {
    readonly sessionContexts: PiSessionContexts;
    readonly toolBaselines: PiToolBaselines;
    readonly fleet: PiFleetFacade;
  },
): PiSwitchSurface {
  if (host.piApi === undefined) {
    return {
      host: undefined,
      claimPending: () => {},
      drainPendingOps: () => undefined,
    };
  }
  const controller: PiSwitchHostController = createPiSwitchHost(
    {
      getBaselineTools: () => deps.toolBaselines.primary(),
      setActiveTools: (names) => host.piApi?.setActiveTools?.(names),
      refreshFleetWidget: (sessionID) => deps.fleet.refresh(sessionID),
      getCommandCtx: (sessionID) =>
        deps.sessionContexts.commandForSession(sessionID),
      setContext: (sessionID, ctx) => deps.sessionContexts.bind(sessionID, ctx),
    },
    host.process,
  );
  return {
    host: controller.host,
    claimPending: (sessionID, facts) =>
      controller.claimPending(sessionID, facts),
    drainPendingOps: (sessionID) => controller.drainPendingOps(sessionID),
  };
}

/** Declares the extension and session services one runtime activates. */
export function createPiHostServices(host: PiServiceHost) {
  const runs = host.process.runs.createScope();

  const runScope = defineExtensionService({
    name: "runScope",
    deps: [],
    create: () => runs,
    dispose: (scope) => scope.dispose(),
  });

  const sessionContexts = defineExtensionService({
    name: "sessionContexts",
    deps: [],
    create: () => createPiSessionContexts(),
    dispose: (contexts) => contexts.release(),
  });

  const adapter = defineExtensionService({
    name: "adapter",
    deps: [],
    create: () => createPiAdapter(),
  });

  const toolHost = defineExtensionService({
    name: "toolHost",
    deps: [sessionContexts],
    create: ({ deps }) =>
      createPiToolHost(deps.sessionContexts, host.appendEntry),
  });

  const todo = defineExtensionService({
    name: "todo",
    deps: [sessionContexts],
    create: ({ deps }) =>
      createPiTodoSessions(createTodoCandidates(deps.sessionContexts)),
    dispose: (sessions) => sessions.release(),
  });

  const profileCatalog = defineExtensionService({
    name: "profileCatalog",
    deps: [],
    create: () => createPiProfileCatalog(),
    dispose: (catalog) => catalog.release(),
  });

  const toolBaselines = defineExtensionService({
    name: "toolBaselines",
    deps: [],
    create: () => createPiToolBaselines(host.piApi),
    dispose: (baselines) => baselines.release(),
  });

  const fleet = defineExtensionService({
    name: "fleet",
    deps: [runScope],
    create: ({ deps }) => createPiFleetSurface(deps.runScope),
    dispose: (surface) => surface.dispose(),
  });

  const switchHost = defineExtensionService({
    name: "switchHost",
    deps: [sessionContexts, toolBaselines, fleet],
    create: ({ deps }) => createPiSwitchSurface(host, deps),
  });

  const capabilities = defineExtensionService({
    name: "capabilities",
    deps: [
      sessionContexts,
      adapter,
      toolHost,
      todo,
      profileCatalog,
      toolBaselines,
      fleet,
      switchHost,
      runScope,
    ],
    create: ({ deps }) => host.capabilities(deps),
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
    create: ({ deps }): { engine: LoopEngine | undefined } => {
      const strategies = deps.composition.composed.onSettled;
      if (strategies.length === 0) return { engine: undefined };
      return { engine: createLoopEngine([...strategies]) };
    },
  });

  const sessionContext = defineSessionService({
    name: "sessionContext",
    deps: [sessionContexts],
    create: ({ deps, sessionID }) => ({
      release: () => deps.sessionContexts.releaseSession(sessionID),
    }),
    dispose: (owner) => owner.release(),
  });

  const todoStore = defineSessionService({
    name: "todoStore",
    deps: [todo],
    create: ({ deps, sessionID }) => deps.todo.own(sessionID),
    dispose: (handle) => handle.dispose(),
  });

  const fleetSession = defineSessionService({
    name: "fleetSession",
    deps: [fleet, sessionContexts, todoStore, capabilities, runScope],
    create: ({ deps, sessionID }) => {
      const session = createPiFleetSession({
        sessionID,
        runs: deps.runScope,
        getPrimary: () => deps.capabilities.resolveAgent(sessionID),
        colorizeAgent: host.colorizeAgent,
        getUi: () =>
          host.piApi === undefined
            ? undefined
            : deps.sessionContexts.forSession(sessionID)?.ui,
        getEditorText: () =>
          deps.sessionContexts.forSession(sessionID)?.ui?.getEditorText?.() ??
          "",
        titleForRun: host.titleForRun,
        borderColorizeForRun: host.borderColorizeForRun,
        getOpenOverlay: () => {
          const ui = deps.sessionContexts.forSession(sessionID)?.ui;
          if (ui?.custom === undefined) return undefined;
          return ui.custom.bind(ui);
        },
        ...(host.piApi === undefined
          ? {}
          : { todoStore: deps.todoStore.store }),
      });
      deps.fleet.attach(session);
      return {
        session,
        dispose: () => deps.fleet.detach(session),
      };
    },
    dispose: (service) => service.dispose(),
  });

  const loopSession = defineSessionService({
    name: "loopSession",
    deps: [loop],
    create: ({ deps, sessionID }) => deps.loop.engine?.createSession(sessionID),
  });

  return {
    extension: [
      runScope,
      sessionContexts,
      adapter,
      toolHost,
      todo,
      profileCatalog,
      toolBaselines,
      fleet,
      switchHost,
      capabilities,
      composition,
      loop,
    ] as const,
    session: [
      sessionContext,
      todoStore,
      fleetSession,
      loopSession,
      piSettleStateService,
      defineSessionResourcesService(host.sessionCatalog),
    ] as const,
  };
}
