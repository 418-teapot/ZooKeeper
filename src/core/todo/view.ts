import {
  type DisplayHue,
  FOLD_COLLAPSED,
  FOLD_EXPANDED,
  type PresentationStatus,
  STATUS_PRESENTATION,
} from "../display.js";
import type { TodoItem, TodoPhase, TodoStatus } from "./types.js";

/** Status to shared presentation mapping for todo rows. */
export const TODO_PRESENTATION: Record<TodoStatus, PresentationStatus> = {
  pending: "waiting",
  in_progress: "active",
  completed: "succeeded",
  abandoned: "cancelled",
  blocked: "blocked",
};

/** Phase header row with fold marker and progress counts. */
export interface TodoHeaderLine {
  kind: "header";
  name: string;
  index: number;
  done: number;
  total: number;
  active: boolean;
  settled: boolean;
  fold: string;
  text: string;
  hue: DisplayHue;
}

/** Task row; blocked tasks append their reason. */
export interface TodoTaskViewLine {
  kind: "task";
  content: string;
  status: TodoStatus;
  glyph: string;
  hue: DisplayHue;
  spinner: boolean;
  strikethrough: boolean;
  blocker?: string;
  text: string;
}

/** Placeholder row for tasks hidden by the fold. */
export interface TodoOverflowLine {
  kind: "overflow";
  count: number;
  text: string;
  hue: DisplayHue;
}

/** Single-line digest with the current task when open work exists. */
export interface TodoSummaryLine {
  kind: "summary";
  done: number;
  total: number;
  current?: string;
  text: string;
  hue: DisplayHue;
}

/** Any row the todo list can render. */
export type TodoViewLine =
  | TodoHeaderLine
  | TodoTaskViewLine
  | TodoOverflowLine
  | TodoSummaryLine;

function isClosed(item: TodoItem): boolean {
  return item.status === "completed" || item.status === "abandoned";
}

function isOpen(item: TodoItem): boolean {
  return (
    item.status === "pending" ||
    item.status === "in_progress" ||
    item.status === "blocked"
  );
}

function activePhaseIndex(phases: readonly TodoPhase[]): number {
  for (let i = 0; i < phases.length; i++) {
    if (phases[i].tasks.some((task) => task.status === "in_progress")) {
      return i;
    }
  }
  for (let i = 0; i < phases.length; i++) {
    if (phases[i].tasks.some((task) => task.status === "pending")) return i;
  }
  return -1;
}

function taskLine(item: TodoItem): TodoTaskViewLine {
  const presentation = STATUS_PRESENTATION[TODO_PRESENTATION[item.status]];
  const blocker =
    item.status === "blocked" && item.blocker !== undefined
      ? item.blocker
      : undefined;
  return {
    kind: "task",
    content: item.content,
    status: item.status,
    glyph: presentation.glyph,
    hue: presentation.hue,
    spinner: presentation.spinner === true,
    strikethrough: item.status === "completed",
    ...(blocker !== undefined ? { blocker } : {}),
    text: blocker !== undefined ? `${item.content} — ${blocker}` : item.content,
  };
}

function headerLine(
  phase: TodoPhase,
  index: number,
  active: boolean,
  enumerated: boolean,
): TodoHeaderLine {
  const done = phase.tasks.filter(isClosed).length;
  const total = phase.tasks.length;
  const fold = enumerated ? FOLD_EXPANDED : FOLD_COLLAPSED;
  return {
    kind: "header",
    name: phase.name,
    index,
    done,
    total,
    active,
    settled: done === total,
    fold,
    text: `${fold} ${phase.name}  ${done}/${total}`,
    hue: active ? "running" : "muted",
  };
}

/** Build the row that counts hidden tasks. */
export function overflowLine(count: number): TodoOverflowLine {
  return { kind: "overflow", count, text: `+${count} more`, hue: "muted" };
}

/** Fold state per phase name, overriding the default. */
export interface TodoLinesOptions {
  foldOverrides?: ReadonlyMap<string, boolean>;
}

/** Render phases as rows; settled phases start folded. */
export function todoLines(
  phases: readonly TodoPhase[],
  opts: TodoLinesOptions = {},
): TodoViewLine[] {
  const overrides = opts.foldOverrides;
  const activeIdx = activePhaseIndex(phases);
  const lines: TodoViewLine[] = [];
  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i];
    if (phase.tasks.length === 0) continue;
    const settled = !phase.tasks.some(isOpen);
    const enumerated = overrides?.get(phase.name) ?? !settled;
    lines.push(headerLine(phase, i + 1, i === activeIdx, enumerated));
    if (enumerated) {
      for (const item of phase.tasks) lines.push(taskLine(item));
    }
  }
  return lines;
}

/** Render the collapsed digest of the whole list. */
export function collapsedSummaryLine(
  phases: readonly TodoPhase[],
): TodoSummaryLine {
  const tasks = phases.flatMap((phase) => phase.tasks);
  const done = tasks.filter(isClosed).length;
  const total = tasks.length;
  const current =
    tasks.find((task) => task.status === "in_progress") ??
    tasks.find((task) => task.status === "pending");
  const currentContent = current?.content;
  return {
    kind: "summary",
    done,
    total,
    ...(currentContent !== undefined ? { current: currentContent } : {}),
    text:
      currentContent !== undefined
        ? `${done}/${total} done — ${currentContent}`
        : `${done}/${total} done`,
    hue: current?.status === "in_progress" ? "running" : "muted",
  };
}
