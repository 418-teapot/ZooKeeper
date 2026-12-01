import {
  type EditorComponent,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type {
  RunRegistry,
  RunSnapshot,
} from "../../../core/subagent/registry.js";
import {
  type CardLine,
  type FleetRunningSummary,
  renderFleetCollapsed,
} from "../../../core/subagent/view.js";
import type { TodoPhase } from "../../../core/todo/types.js";
import { type TodoViewLine, todoLines } from "../../../core/todo/view.js";
import {
  columnWidths,
  isNarrowLayout,
  joinColumns,
  padToWidth,
} from "./columns.js";
import {
  type FleetColumnOptions,
  type FleetColumnThemeLike,
  renderFleetColumn,
} from "./fleet-column.js";
import { hueToPiColor } from "./theme.js";
import {
  renderTodoCollapsed,
  renderTodoColumn,
  type TodoColumnOptions,
  type TodoColumnThemeLike,
} from "./todo-column.js";

/** Run rows the expanded fleet column keeps in view. */
export const FLEET_WINDOW_ROWS = 7;

/** Line budget of the whole expanded widget. */
export const FLEET_MAX_LINES = 10;

/** Default repaint interval; `refreshMs` in the deps overrides it. */
export const FLEET_REFRESH_MS = 150;

const NARROW_FULL_ROWS = 7;

const NARROW_WINDOW_ROWS = 3;

type FocusColumn = "fleet" | "todo";

/** Widget inputs; `enterRun` returns false to decline the run. */
export interface FleetWidgetDeps {
  runs: RunRegistry;
  getPrimary(): string | undefined;
  colorizeAgent(name: string): string;
  getSessionId(): string | undefined;
  getEditorText(): string;
  enterRun?(run: RunSnapshot): boolean | undefined;
  refreshMs?: number;
  setInterval?: (fn: () => void, ms: number) => { unref?(): void };
  clearInterval?: (handle: unknown) => void;
  now?: () => number;
  getTodoPhases?(): readonly TodoPhase[];
}

/** Host terminal handle the widget repaints through. */
export interface FleetTuiLike {
  requestRender?(force?: boolean): void;
  focusedComponent?: unknown;
}

/** Theme subset the widget paints with; `bg` marks the selected row. */
export interface FleetThemeLike {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
}

/**
 * Docked widget; the host attaches it, forwards keys, and renders it.
 */
export interface FleetWidget {
  attach(tui: FleetTuiLike, theme: FleetThemeLike): void;
  handleKey(data: string): { consume?: boolean; data?: string } | undefined;
  collapse(): void;
  refresh(): void;
  render(width: number): string[];
  dispose(): void;
}

/** Creates the widget; it stays collapsed until the user opens it. */
export function createFleetWidget(deps: FleetWidgetDeps): FleetWidget {
  const refreshMs = deps.refreshMs ?? FLEET_REFRESH_MS;
  const setIntervalFn =
    deps.setInterval ??
    ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearIntervalFn =
    deps.clearInterval ??
    ((handle: unknown) => globalThis.clearInterval(handle as never));
  const now = deps.now ?? Date.now;

  let tui: FleetTuiLike | undefined;
  let theme: FleetThemeLike | undefined;
  let expanded = false;
  let focusColumn: FocusColumn = "fleet";
  let selectedId: string | undefined;
  let todoSelected = 0;
  const todoFoldOverrides = new Map<string, boolean>();
  let todoFoldVersion = 0;
  let todoProjectionPhases: readonly TodoPhase[] | undefined;
  let todoProjectionVersion = -1;
  let todoProjectionRows: TodoViewLine[] = [];
  let frameSeq = 0;
  let timer: { unref?(): void } | undefined;

  const sessionIdOf = (): string | undefined => deps.getSessionId();

  const rosterIds = (): string[] => {
    const sessionId = sessionIdOf();
    if (sessionId === undefined) return [];
    const tops = deps.runs.topLevel(sessionId);
    const childrenByParent = deps.runs.childrenIndex(tops);
    const ids: string[] = [];
    const walk = (runId: string): void => {
      ids.push(runId);
      for (const child of childrenByParent.get(runId) ?? []) walk(child.id);
    };
    for (const top of tops) walk(top.id);
    return ids;
  };

  const todoPhases = (): readonly TodoPhase[] => deps.getTodoPhases?.() ?? [];

  const todoRows = (): TodoViewLine[] => {
    const phases = todoPhases();
    if (
      todoProjectionPhases === phases &&
      todoProjectionVersion === todoFoldVersion
    ) {
      return todoProjectionRows;
    }
    todoProjectionPhases = phases;
    todoProjectionVersion = todoFoldVersion;
    todoProjectionRows = todoLines(phases, {
      foldOverrides: todoFoldOverrides,
    });
    return todoProjectionRows;
  };

  const hasTodoRows = (): boolean => todoRows().length > 0;

  const hasFleetContent = (): boolean => {
    const primary = deps.getPrimary();
    return (
      (primary !== undefined && primary.length > 0) || rosterIds().length > 0
    );
  };

  const projectedTodoRowCount = (): number => todoRows().length;

  const todoTheme = (): TodoColumnThemeLike =>
    theme ?? { fg: (_color: string, text: string) => text };

  const fleetTheme = (): FleetColumnThemeLike =>
    theme ?? { fg: (_color: string, text: string) => text };

  const currentTops = (): RunSnapshot[] => {
    const sessionId = sessionIdOf();
    return sessionId !== undefined ? deps.runs.topLevel(sessionId) : [];
  };

  const fleetColumnOpts = (
    windowRows: number,
    maxLines: number,
  ): FleetColumnOptions => ({
    runs: deps.runs,
    windowRows,
    maxLines,
    selectedId,
    focused: focusColumn === "fleet",
    frame: frameSeq,
    now: now(),
    theme: fleetTheme(),
    colorizeAgent: deps.colorizeAgent,
  });

  const todoColumnOpts = (
    columnWidth: number,
    maxRows: number,
  ): TodoColumnOptions => ({
    width: columnWidth,
    maxRows,
    frame: frameSeq,
    focused: focusColumn === "todo",
    theme: todoTheme(),
    foldOverrides: todoFoldOverrides,
    ...(focusColumn === "todo"
      ? {
          selectedIndex: Math.max(
            0,
            Math.min(todoSelected, projectedTodoRowCount() - 1),
          ),
        }
      : {}),
  });

  const syncTimer = (): void => {
    const running = (currentRunningOf(sessionIdOf())?.length ?? 0) > 0;
    const shouldRun = expanded || running;
    if (shouldRun && tui !== undefined && timer === undefined) {
      timer = setIntervalFn(() => {
        frameSeq += 1;
        tui?.requestRender?.();
      }, refreshMs);
      timer.unref?.();
    } else if (!shouldRun && timer !== undefined) {
      clearIntervalFn(timer);
      timer = undefined;
    }
  };

  const refresh = (): void => {
    syncTimer();
    tui?.requestRender?.();
  };

  const collapse = (): void => {
    expanded = false;
    focusColumn = "fleet";
    selectedId = undefined;
    todoSelected = 0;
    todoFoldOverrides.clear();
    todoFoldVersion += 1;
    syncTimer();
    refresh();
  };

  const colorize = (line: CardLine): string => {
    if (theme === undefined) return line.text;
    const th = theme;
    if (line.segments !== undefined && line.segments.length > 0) {
      return line.segments
        .map((segment) => {
          if (segment.agent !== undefined) {
            return deps.colorizeAgent(segment.agent);
          }
          return segment.hue === undefined
            ? segment.text
            : th.fg(hueToPiColor(segment.hue), segment.text);
        })
        .join("");
    }
    return th.fg(hueToPiColor(line.hue), line.text);
  };

  const dim = (text: string): string =>
    theme !== undefined ? theme.fg("dim", text) : text;

  const currentRunningOf = (
    sessionId: string | undefined,
  ): FleetRunningSummary[] | undefined => {
    if (sessionId === undefined) return undefined;
    const tops = deps.runs.topLevel(sessionId);
    const childrenByParent = deps.runs.childrenIndex(tops);
    const running: FleetRunningSummary[] = [];
    const collect = (run: RunSnapshot): void => {
      if (run.status === "running") {
        running.push({
          agent: run.agent,
          label: run.label,
          elapsedMs: now() - run.startedAt,
        });
      }
      for (const child of childrenByParent.get(run.id) ?? []) collect(child);
    };
    for (const top of tops) collect(top);
    return running;
  };

  const collapsedLine = (): CardLine => {
    const primary = deps.getPrimary() ?? "";
    const sessionId = sessionIdOf();
    const currentRunning = currentRunningOf(sessionId);
    const sum =
      sessionId !== undefined
        ? {
            ...deps.runs.summary(sessionId),
            running: currentRunning?.length ?? 0,
          }
        : { running: 0, done: 0, failed: 0, aborted: 0 };
    return renderFleetCollapsed(
      primary,
      primary.length > 0 ? deps.colorizeAgent(primary) : undefined,
      sum,
      currentRunning,
      frameSeq,
    );
  };

  const expandedHeaderLines = (width: number): string[] => {
    const primary = deps.getPrimary();
    const title =
      primary !== undefined && primary.length > 0
        ? `◆ ${deps.colorizeAgent(primary)}`
        : "◆";
    const hasTab = hasTodoRows();
    const hasEnter = deps.enterRun !== undefined;
    const hint = isNarrowLayout(width)
      ? [
          "↑↓/jk",
          ...(hasTab ? ["tab"] : []),
          ...(hasEnter ? ["enter"] : []),
          "esc",
        ].join(" · ")
      : [
          "↑↓/jk select",
          ...(hasTab ? ["tab switch"] : []),
          ...(hasEnter ? ["enter inspect"] : []),
          "esc back",
        ].join(" · ");
    return [title, dim(hint)];
  };

  const editorHasFocus = (): boolean => {
    const focused = (
      tui as unknown as { focusedComponent?: unknown } | undefined
    )?.focusedComponent;
    if (
      focused === undefined ||
      focused === null ||
      typeof focused !== "object"
    ) {
      return false;
    }
    const candidate = focused as Partial<EditorComponent>;
    return (
      typeof candidate.render === "function" &&
      typeof candidate.invalidate === "function" &&
      typeof candidate.handleInput === "function" &&
      typeof candidate.getText === "function" &&
      typeof candidate.setText === "function"
    );
  };

  return {
    attach(nextTui, nextTheme) {
      tui = nextTui;
      theme = nextTheme;
      syncTimer();
    },

    handleKey(data) {
      if (isKeyRelease(data)) return undefined;
      if (!editorHasFocus()) {
        if (expanded) collapse();
        return undefined;
      }
      if (!expanded) {
        const activates = matchesKey(data, "down");
        if (!activates || deps.getEditorText() !== "") return undefined;
        expanded = true;
        focusColumn = hasFleetContent() ? "fleet" : "todo";
        todoSelected = 0;
        selectedId = rosterIds()[0] ?? undefined;
        syncTimer();
        refresh();
        return { consume: true };
      }

      if (matchesKey(data, "tab")) {
        const target = focusColumn === "fleet" ? "todo" : "fleet";
        const focusable = target === "todo" ? hasTodoRows() : hasFleetContent();
        if (focusable) {
          focusColumn = target;
          refresh();
        }
        return { consume: true };
      }

      if (focusColumn === "todo") {
        const last = Math.max(0, projectedTodoRowCount() - 1);
        if (matchesKey(data, "down") || matchesKey(data, "j")) {
          todoSelected = Math.min(todoSelected, last);
          todoSelected = Math.min(last, todoSelected + 1);
          refresh();
          return { consume: true };
        }
        if (matchesKey(data, "up") || matchesKey(data, "k")) {
          todoSelected = Math.min(todoSelected, last);
          if (todoSelected <= 0) {
            collapse();
          } else {
            todoSelected -= 1;
            refresh();
          }
          return { consume: true };
        }
        if (matchesKey(data, "escape")) {
          collapse();
          return { consume: true };
        }
        if (matchesKey(data, "enter")) {
          const rows = todoRows();
          const index = Math.max(0, Math.min(todoSelected, rows.length - 1));
          const row = rows[index];
          if (row !== undefined && row.kind === "header") {
            const effective = todoFoldOverrides.get(row.name) ?? !row.settled;
            todoFoldOverrides.set(row.name, !effective);
            todoFoldVersion += 1;
            refresh();
          }
          return { consume: true };
        }
        collapse();
        return undefined;
      }

      const roster = rosterIds();
      const index = roster.indexOf(selectedId ?? "");
      if (matchesKey(data, "down") || matchesKey(data, "j")) {
        selectedId =
          roster[Math.min(roster.length - 1, Math.max(0, index + 1))];
        refresh();
        return { consume: true };
      }
      if (matchesKey(data, "up") || matchesKey(data, "k")) {
        if (index <= 0) {
          collapse();
        } else {
          selectedId = roster[index - 1];
          refresh();
        }
        return { consume: true };
      }
      if (matchesKey(data, "escape")) {
        collapse();
        return { consume: true };
      }
      if (matchesKey(data, "enter")) {
        const run = deps.runs.get(selectedId ?? "");
        if (run === undefined || deps.enterRun === undefined) return undefined;
        if (deps.enterRun(run) === false) return undefined;
        return { consume: true };
      }
      collapse();
      return undefined;
    },

    collapse,

    refresh,

    render(width) {
      const safeWidth = Math.max(1, width);
      const phases = todoPhases();
      const hasTodo = hasTodoRows();
      const hasFleet = hasFleetContent();
      if (!hasFleet && !hasTodo) return [];

      if (!expanded) {
        if (!hasFleet) {
          return [
            truncateToWidth(
              renderTodoCollapsed(phases, { theme: todoTheme() }),
              safeWidth,
            ),
          ];
        }
        const fleetLine = colorize(collapsedLine());
        if (!hasTodo) return [truncateToWidth(fleetLine, safeWidth)];
        const todoSegment = renderTodoCollapsed(phases, { theme: todoTheme() });
        const joined =
          joinColumns([fleetLine], [todoSegment], safeWidth)[0] ?? "";
        return [truncateToWidth(joined, safeWidth)];
      }

      if (!hasFleet) {
        return renderTodoColumn(
          phases,
          todoColumnOpts(safeWidth, FLEET_MAX_LINES),
        ).map((l) => truncateToWidth(l, safeWidth));
      }

      const header = expandedHeaderLines(safeWidth);
      const bodyBudget = FLEET_MAX_LINES - header.length;
      const tops = currentTops();

      if (!hasTodo) {
        const fleet = renderFleetColumn(
          tops,
          fleetColumnOpts(FLEET_WINDOW_ROWS, bodyBudget),
        );
        return [...header, ...fleet].map((l) => truncateToWidth(l, safeWidth));
      }

      if (!isNarrowLayout(safeWidth)) {
        const left = renderFleetColumn(
          tops,
          fleetColumnOpts(FLEET_WINDOW_ROWS, bodyBudget),
        );
        const { right: todoWidth } = columnWidths(safeWidth);
        const right = renderTodoColumn(
          phases,
          todoColumnOpts(todoWidth, bodyBudget),
        );
        const body = joinColumns(left, right, safeWidth);
        return [
          ...header.map((l) =>
            padToWidth(truncateToWidth(l, safeWidth), safeWidth),
          ),
          ...body.map((l) => truncateToWidth(l, safeWidth)),
        ];
      }

      let todo = renderTodoColumn(
        phases,
        todoColumnOpts(safeWidth, NARROW_FULL_ROWS),
      );
      let fleet = renderFleetColumn(
        tops,
        fleetColumnOpts(FLEET_WINDOW_ROWS, bodyBudget),
      );
      if (header.length + fleet.length + todo.length > FLEET_MAX_LINES) {
        todo = renderTodoColumn(
          phases,
          todoColumnOpts(safeWidth, NARROW_WINDOW_ROWS),
        );
        fleet = renderFleetColumn(
          tops,
          fleetColumnOpts(
            NARROW_WINDOW_ROWS,
            Math.max(1, FLEET_MAX_LINES - header.length - todo.length),
          ),
        );
      }
      return [...header, ...fleet, ...todo].map((l) =>
        truncateToWidth(l, safeWidth),
      );
    },

    dispose() {
      if (timer !== undefined) {
        clearIntervalFn(timer);
        timer = undefined;
      }
      tui = undefined;
      expanded = false;
      focusColumn = "fleet";
      selectedId = undefined;
      todoSelected = 0;
      todoFoldOverrides.clear();
      todoFoldVersion += 1;
    },
  };
}
