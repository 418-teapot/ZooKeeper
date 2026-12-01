import {
  type Component,
  Container,
  stripTerminalSequences,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { type DisplayHue, fitToBudget } from "../../../core/display.js";
import { isRecord } from "../../../core/records.js";
import type { TodoOperation, TodoPhase } from "../../../core/todo/types.js";
import { isTodoPhase } from "../../../core/todo/types.js";
import {
  collapsedSummaryLine,
  overflowLine,
  type TodoViewLine,
  todoLines,
} from "../../../core/todo/view.js";
import type { MarkdownThemeSource } from "./theme.js";
import { hueToPiColor } from "./theme.js";
import { todoRowBody } from "./todo-row.js";

const COLLAPSED_BODY_ROWS = 5;

const EXPANDED_BODY_ROWS = 16;

const MAX_TITLE_TARGETS = 3;

const TODO_OP_LABELS: Record<TodoOperation, string> = {
  init: "初始化",
  start: "开始",
  done: "完成",
  drop: "放弃",
  rm: "删除",
  block: "阻塞",
  unblock: "解除阻塞",
  append: "追加",
  view: "查看",
};

interface TodoToolArgs {
  op?: unknown;
  list?: unknown;
  tasks?: unknown;
  phase?: unknown;
  task?: unknown;
  reason?: unknown;
}

interface TodoToolResult {
  content?: Array<{ type?: string; text?: string }>;
  details?: unknown;
}

interface PiRenderOptionsLike {
  expanded?: boolean;
  isPartial?: boolean;
}

interface PiRenderContextLike {
  state?: { frame?: number };
  toolCallId?: string;
}

function parseSnapshot(details: unknown): TodoPhase[] | undefined {
  if (!isRecord(details)) return undefined;
  if (typeof details.op !== "string") return undefined;
  const phases: unknown = details.phases;
  if (!Array.isArray(phases) || !phases.every(isTodoPhase)) return undefined;
  return phases;
}

function deliveredText(result: TodoToolResult): string {
  return result.content?.[0]?.type === "text"
    ? (result.content[0].text ?? "")
    : "";
}

function rowComponent(
  row: TodoViewLine,
  colorize: ((hue: DisplayHue, text: string) => string) | undefined,
  strikethrough: ((text: string) => string) | undefined,
  frame: number,
): Component {
  const body = todoRowBody(row, frame, strikethrough);
  return new Text(
    colorize === undefined ? body : colorize(row.hue, body),
    0,
    0,
  );
}

class TitleLine implements Component {
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    return [stripTerminalSequences(truncateToWidth(this.text, safeWidth))];
  }
}

function collectStrings(value: unknown, targets: string[]): void {
  if (typeof value === "string" && value.length > 0) {
    targets.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.length > 0) targets.push(item);
    }
  }
}

function callTargets(args: TodoToolArgs): string[] {
  const targets: string[] = [];
  const list = Array.isArray(args.list) ? args.list : [];
  for (const phase of list) {
    if (isRecord(phase) && typeof phase.phase === "string") {
      targets.push(phase.phase);
    }
  }
  collectStrings(args.phase, targets);
  collectStrings(args.task, targets);
  collectStrings(args.tasks, targets);
  return targets;
}

/** Renders the call row from the operation and its target names. */
export function renderCall(args: TodoToolArgs): Component {
  const container = new Container();
  const op = typeof args?.op === "string" ? args.op : undefined;
  const label =
    op === undefined
      ? "todo"
      : `todo(${TODO_OP_LABELS[op as TodoOperation] ?? op})`;
  const targets = callTargets(args ?? {});
  const shown = targets.slice(0, MAX_TITLE_TARGETS);
  const hidden = targets.length - shown.length;
  const title =
    shown.length === 0
      ? label
      : `${label} · ${shown.join(", ")}${hidden > 0 ? ` +${hidden}` : ""}`;
  container.addChild(new TitleLine(title));
  return container;
}

/** Renders the card; the collapsed card starts with a summary line. */
export function renderResult(
  result: TodoToolResult,
  options: PiRenderOptionsLike,
  theme: MarkdownThemeSource,
  context?: PiRenderContextLike,
): Component {
  const container = new Container();
  const phases = parseSnapshot(result?.details);
  if (phases === undefined) {
    const text = deliveredText(result ?? {});
    if (text.length > 0) container.addChild(new Text(text, 0, 0));
    return container;
  }

  const colorize =
    typeof theme?.fg === "function"
      ? (hue: DisplayHue, text: string): string =>
          theme.fg(hueToPiColor(hue), text)
      : undefined;
  const strikethrough =
    typeof theme?.strikethrough === "function"
      ? (text: string): string => theme.strikethrough(text)
      : undefined;
  const frame = context?.state?.frame ?? 0;

  const budget =
    options?.expanded === true ? EXPANDED_BODY_ROWS : COLLAPSED_BODY_ROWS;
  const projected = todoLines(phases);
  const rows =
    projected.length === 0
      ? [collapsedSummaryLine(phases)]
      : options?.expanded === true
        ? fitToBudget(projected, budget, overflowLine)
        : [
            collapsedSummaryLine(phases),
            ...fitToBudget(projected, budget, overflowLine),
          ];
  for (const row of rows) {
    container.addChild(rowComponent(row, colorize, strikethrough, frame));
  }
  return container;
}

/** Pi tool renderer pair for todo calls and todo results. */
export function buildTodoCardRenderer(): {
  renderCall: (args: unknown, theme: unknown, context?: unknown) => unknown;
  renderResult: (
    result: unknown,
    options: unknown,
    theme: unknown,
    context?: unknown,
  ) => unknown;
} {
  return {
    renderCall: (args, _theme) => renderCall((args ?? {}) as TodoToolArgs),
    renderResult: (result, options, theme, context) =>
      renderResult(
        (result ?? {}) as TodoToolResult,
        (options ?? {}) as PiRenderOptionsLike,
        (theme ?? {}) as MarkdownThemeSource,
        context as PiRenderContextLike | undefined,
      ),
  };
}
