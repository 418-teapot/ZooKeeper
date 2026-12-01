import type {
  RunRegistry,
  RunSnapshot,
} from "../../../core/subagent/registry.js";
import type { RunLog } from "../../../core/subagent/run-log.js";
import type { TodoStateStore } from "../../../core/todo/store.js";
import type { TodoPhase } from "../../../core/todo/types.js";
import { log } from "../../../utils/logger.js";
import {
  beginHydration,
  hydrationState,
  waitForHydration,
} from "../hydrate.js";
import { readSessionCwd } from "../subagent-scan.js";
import {
  openTranscriptOverlay,
  TRANSCRIPT_NOT_RECORDED_NOTICE,
  TRANSCRIPT_UNAVAILABLE_NOTICE,
} from "./transcript.js";
import { createFleetWidget, type FleetWidget } from "./widget.js";

/** Host callbacks and state that the wiring binds to the widget. */
export interface FleetWiringDeps {
  runs: RunRegistry;
  getPrimary(): string | undefined;
  colorizeAgent(name: string): string;
  getSessionId(): string | undefined;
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

/** Wired widget plus the todo refresh handles the host calls. */
export interface FleetWiring {
  fleetWidget: FleetWidget;
  refreshTodoView(): void;
  seedTodoView(): void;
}

/** Binds the widget to runs, editor, todo store and overlay. */
export function createFleetWiring(deps: FleetWiringDeps): FleetWiring {
  let todoPhasesCache: readonly TodoPhase[] = [];
  let todoViewRequest = 0;
  let todoSeeded = false;
  const deferredOverlayOpens = new Set<string>();

  const fleetWidget = createFleetWidget({
    runs: deps.runs,
    getPrimary: () => deps.getPrimary(),
    colorizeAgent: deps.colorizeAgent,
    getSessionId: deps.getSessionId,
    getEditorText: deps.getEditorText,
    getTodoPhases: () => todoPhasesCache,
    enterRun: (run) => {
      const openOverlay = deps.getOpenOverlay();
      if (openOverlay === undefined) return false;
      fleetWidget.collapse();
      const open = (runLog: RunLog, emptyNotice?: string): boolean =>
        openTranscriptOverlay({
          log: runLog,
          title: deps.titleForRun(run),
          borderColorize: deps.borderColorizeForRun(run),
          cwd:
            typeof run.sessionPath === "string" && run.sessionPath.length > 0
              ? readSessionCwd(run.sessionPath)
              : undefined,
          ...(emptyNotice === undefined ? {} : { emptyNotice }),
          openOverlay,
        });
      const sessionPath = run.sessionPath;
      if (run.status !== "running" && run.log.facts().length === 0) {
        if (typeof sessionPath !== "string" || sessionPath.length === 0) {
          return open(run.log, TRANSCRIPT_NOT_RECORDED_NOTICE);
        }
        const state = hydrationState(run.id);
        if (state.kind === "ready") return open(state.log);
        if (state.kind === "failed") {
          return open(run.log, TRANSCRIPT_UNAVAILABLE_NOTICE);
        }
        if (deferredOverlayOpens.has(run.id)) return true;
        deferredOverlayOpens.add(run.id);
        beginHydration(run.id, sessionPath);
        void waitForHydration(run.id).then(() => {
          deferredOverlayOpens.delete(run.id);
          const settled = hydrationState(run.id);
          if (settled.kind === "ready") {
            open(settled.log);
          } else {
            open(run.log, TRANSCRIPT_UNAVAILABLE_NOTICE);
          }
        });
        return true;
      }
      return open(run.log);
    },
  });

  const refreshTodoView = (): void => {
    const request = ++todoViewRequest;
    const sessionId = deps.getSessionId();
    if (deps.todoStore === undefined || sessionId === undefined) {
      todoPhasesCache = [];
      fleetWidget.refresh();
      return;
    }
    todoSeeded = true;
    deps.todoStore
      .get(sessionId)
      .then((phases) => {
        if (request !== todoViewRequest) return;
        todoPhasesCache = phases;
        fleetWidget.refresh();
      })
      .catch((err) => {
        log.warn({
          hook: "plugin",
          event: "todo_view_refresh_failed",
          sessionId,
          error: String(err),
        });
      });
  };

  return {
    fleetWidget,
    refreshTodoView,
    seedTodoView() {
      if (!todoSeeded) refreshTodoView();
    },
  };
}
