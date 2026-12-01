import type { RunRegistry, RunSnapshot } from "../../core/subagent/registry.js";
import type { TodoStateStore } from "../../core/todo/store.js";
import type { PiToolHostContext } from "./tool-host.js";
import type { FleetWidget } from "./tui/widget.js";
import { createFleetWiring } from "./tui/wiring.js";

/** UI surface pi exposes to fleet widgets. */
export type PiFleetUi = NonNullable<PiToolHostContext["ui"]>;

/** Host callbacks the fleet widget resources need. */
export interface PiFleetSessionHost {
  readonly widget: FleetWidget;
  getPrimary(): string | undefined;
  getUi(): PiFleetUi | undefined;
}

/** Registration handle for the fleet widget of one session. */
export interface PiFleetSessionResources {
  register(): void;
  dispose(): void;
}

/** Fleet widget lifecycle bound to one pi session. */
export interface PiFleetSession {
  readonly sessionID: string;
  register(): void;
  refresh(): void;
  refreshTodoView(): void;
  seedTodoView(): void;
  dispose(): void;
}

/** Inputs that build a fleet session. */
export interface PiFleetSessionDeps {
  readonly sessionID: string;
  readonly runs: RunRegistry;
  getPrimary(): string | undefined;
  colorizeAgent(name: string): string;
  getUi(): PiFleetUi | undefined;
  getEditorText(): string;
  titleForRun(run: RunSnapshot): string;
  borderColorizeForRun(
    run: RunSnapshot,
  ): ((text: string) => string) | undefined;
  getOpenOverlay():
    | ((factory: unknown, options: unknown) => unknown)
    | undefined;
  todoStore?: TodoStateStore;
}

/** Routes fleet calls to the live session that owns the given id. */
export interface PiFleetSessionRegistry {
  bind(session: PiFleetSession): void;
  release(session: PiFleetSession): void;
  register(sessionID: string | undefined): void;
  refresh(sessionID: string | undefined): void;
  refreshTodoView(sessionID: string | undefined): void;
  seedTodoView(sessionID: string | undefined): void;
}

function normalizeSessionID(sessionID: string | undefined): string | null {
  if (typeof sessionID !== "string") return null;
  return sessionID.trim() === "" ? null : sessionID;
}

/** Creates an empty router for live fleet sessions. */
export function createPiFleetSessionRegistry(): PiFleetSessionRegistry {
  const live = new Map<string, PiFleetSession>();

  const route = (sessionID: string | undefined): PiFleetSession | undefined => {
    const id = normalizeSessionID(sessionID);
    if (id === null) return undefined;
    return live.get(id);
  };

  return {
    bind(session) {
      live.set(session.sessionID, session);
    },
    release(session) {
      if (live.get(session.sessionID) === session) {
        live.delete(session.sessionID);
      }
      session.dispose();
    },
    register(sessionID) {
      route(sessionID)?.register();
    },
    refresh(sessionID) {
      route(sessionID)?.refresh();
    },
    refreshTodoView(sessionID) {
      route(sessionID)?.refreshTodoView();
    },
    seedTodoView(sessionID) {
      route(sessionID)?.seedTodoView();
    },
  };
}

/** Builds the fleet widget session for one pi session. */
export function createPiFleetSession(deps: PiFleetSessionDeps): PiFleetSession {
  const wiring = createFleetWiring({
    runs: deps.runs,
    getPrimary: deps.getPrimary,
    colorizeAgent: deps.colorizeAgent,
    getSessionId: () => deps.sessionID,
    getEditorText: deps.getEditorText,
    titleForRun: deps.titleForRun,
    borderColorizeForRun: deps.borderColorizeForRun,
    getOpenOverlay: deps.getOpenOverlay,
    ...(deps.todoStore === undefined ? {} : { todoStore: deps.todoStore }),
  });
  const resources = createPiFleetSessionResources({
    widget: wiring.fleetWidget,
    getPrimary: deps.getPrimary,
    getUi: deps.getUi,
  });

  return {
    sessionID: deps.sessionID,
    register: () => resources.register(),
    refresh: () => wiring.fleetWidget.refresh(),
    refreshTodoView: wiring.refreshTodoView,
    seedTodoView: wiring.seedTodoView,
    dispose: () => resources.dispose(),
  };
}

/** Owns the fleet widget registration on the pi UI until disposed. */
export function createPiFleetSessionResources(
  host: PiFleetSessionHost,
): PiFleetSessionResources {
  let inputUnsubscribe: (() => void) | undefined;
  let disposed = false;

  const releaseListener = (): void => {
    if (inputUnsubscribe === undefined) return;
    inputUnsubscribe();
    inputUnsubscribe = undefined;
  };

  return {
    register() {
      if (disposed) return;
      const ui = host.getUi();
      if (ui === undefined) return;
      if (host.getPrimary() === undefined) return;
      releaseListener();
      if (typeof ui.setWidget === "function") {
        ui.setWidget(
          "zoo",
          (tui, theme) => {
            host.widget.attach(
              tui as Parameters<FleetWidget["attach"]>[0],
              theme as Parameters<FleetWidget["attach"]>[1],
            );
            return {
              render: (width: number) => host.widget.render(width),
              invalidate: () => host.widget.refresh(),
              dispose: () => {
                releaseListener();
                host.widget.dispose();
              },
            };
          },
          { placement: "aboveEditor" },
        );
      }
      if (typeof ui.onTerminalInput === "function") {
        inputUnsubscribe = ui.onTerminalInput((data) =>
          host.widget.handleKey(data),
        );
      }
      host.widget.refresh();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseListener();
      host.widget.dispose();
    },
  };
}
