import { truncateToWidth } from "@earendil-works/pi-tui";
import { fitToBudget } from "../../../core/display.js";
import type { TodoPhase } from "../../../core/todo/types.js";
import {
  collapsedSummaryLine,
  overflowLine,
  type TodoSummaryLine,
  type TodoViewLine,
  todoLines,
} from "../../../core/todo/view.js";
import { hueToPiColor } from "./theme.js";
import { todoRowBody } from "./todo-row.js";

const EMPTY_PLACEHOLDER = "待办 —";

/** Theme subset for the todo column; `bg` marks the focused row. */
export interface TodoColumnThemeLike {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  strikethrough?(text: string): string;
}

/** Todo column inputs; `selectedIndex` follows the keyboard cursor. */
export interface TodoColumnOptions {
  width: number;
  frame: number;
  focused: boolean;
  theme: TodoColumnThemeLike;
  selectedIndex?: number;
  maxRows: number;
  foldOverrides?: ReadonlyMap<string, boolean>;
}

/** Collapsed inputs; omit `width` to skip clipping the summary line. */
export interface TodoCollapsedOptions {
  theme: TodoColumnThemeLike;
  width?: number;
}

function colorize(
  theme: TodoColumnThemeLike,
  hue: TodoViewLine["hue"],
  text: string,
): string {
  return typeof theme?.fg === "function"
    ? theme.fg(hueToPiColor(hue), text)
    : text;
}

function placeholderLine(): TodoSummaryLine {
  return {
    kind: "summary",
    done: 0,
    total: 0,
    text: EMPTY_PLACEHOLDER,
    hue: "muted",
  };
}

function clip(row: string, width: number): string {
  return truncateToWidth(row, Math.max(1, width));
}

interface RowWindow {
  rows: TodoViewLine[];
  hiddenAbove: number;
  hiddenBelow: number;
  selectedIndex: number;
}

function windowRows(
  rows: readonly TodoViewLine[],
  selectedIndex: number,
  budget: number,
): RowWindow {
  const n = rows.length;
  const sel = Math.min(
    Math.max(0, Math.floor(selectedIndex)),
    Math.max(0, n - 1),
  );
  if (n <= budget) {
    return {
      rows: [...rows],
      hiddenAbove: 0,
      hiddenBelow: 0,
      selectedIndex: sel,
    };
  }
  if (budget < 3) {
    return {
      rows: [rows[sel]],
      hiddenAbove: budget === 1 ? 0 : sel,
      hiddenBelow: budget === 1 ? 0 : n - sel - 1,
      selectedIndex: 0,
    };
  }
  let cap = Math.max(1, budget - 2);
  let start = Math.min(sel, Math.max(0, n - cap));
  let hiddenAbove = start;
  let hiddenBelow = n - (start + cap);
  if (hiddenAbove === 0 && hiddenBelow > 0 && cap < budget - 1) {
    cap = Math.min(budget - 1, n);
    start = 0;
    hiddenAbove = 0;
    hiddenBelow = n - cap;
  } else if (hiddenBelow === 0 && hiddenAbove > 0 && cap < budget - 1) {
    cap = Math.min(budget - 1, n);
    start = Math.max(0, n - cap);
    hiddenAbove = start;
    hiddenBelow = 0;
  }
  return {
    rows: rows.slice(start, start + cap),
    hiddenAbove,
    hiddenBelow,
    selectedIndex: sel - start,
  };
}

/**
 * Todo column lines bounded by `maxRows`; hidden rows are counted.
 */
export function renderTodoColumn(
  phases: readonly TodoPhase[],
  opts: TodoColumnOptions,
): string[] {
  const { width, frame, focused, theme, selectedIndex, foldOverrides } = opts;
  const budget = Math.max(1, Math.floor(opts.maxRows));
  const empty = phases.length === 0;

  let rows: TodoViewLine[];
  let selectedLocal: number | undefined;
  let hiddenAbove = 0;
  let hiddenBelow = 0;
  if (selectedIndex === undefined) {
    rows = empty
      ? [placeholderLine()]
      : fitToBudget(todoLines(phases, { foldOverrides }), budget, overflowLine);
    selectedLocal = focused ? 0 : undefined;
  } else {
    const projected = empty
      ? [placeholderLine()]
      : todoLines(phases, { foldOverrides });
    const windowed = windowRows(projected, selectedIndex, budget);
    rows = windowed.rows;
    selectedLocal = windowed.selectedIndex;
    hiddenAbove = windowed.hiddenAbove;
    hiddenBelow = windowed.hiddenBelow;
  }

  const out: string[] = [];
  const merged = hiddenAbove > 0 && hiddenBelow > 0 && budget < 3;
  if (hiddenAbove > 0 && !merged) {
    out.push(clip(colorize(theme, "muted", `↑ ${hiddenAbove} more`), width));
  }
  if (merged) {
    out.push(
      clip(
        colorize(theme, "muted", `↑ ${hiddenAbove} ↓ ${hiddenBelow}`),
        width,
      ),
    );
  }
  rows.forEach((row, index) => {
    const strikethrough =
      typeof theme?.strikethrough === "function"
        ? theme.strikethrough
        : undefined;
    let rendered = colorize(
      theme,
      row.hue,
      todoRowBody(row, frame, strikethrough),
    );
    if (focused && selectedLocal === index && typeof theme?.bg === "function") {
      rendered = theme.bg("selectedBg", rendered);
    }
    out.push(clip(rendered, width));
  });
  if (hiddenBelow > 0 && !merged) {
    out.push(clip(colorize(theme, "muted", `↓ ${hiddenBelow} more`), width));
  }
  return out;
}

/** Single summary line for the collapsed todo column. */
export function renderTodoCollapsed(
  phases: readonly TodoPhase[],
  opts: TodoCollapsedOptions,
): string {
  const { theme, width } = opts;
  const line =
    phases.length === 0
      ? colorize(theme, "muted", EMPTY_PLACEHOLDER)
      : (() => {
          const summary = collapsedSummaryLine(phases);
          return colorize(theme, summary.hue, summary.text);
        })();
  return width === undefined ? line : clip(line, width);
}
