import {
  type RunRegistry,
  type RunSnapshot,
  type WindowSlice,
  windowRuns,
} from "../../../core/subagent/registry.js";
import { type CardLine, renderFleetRows } from "../../../core/subagent/view.js";
import { hueToPiColor } from "./theme.js";

/** Theme subset for the fleet column; `bg` marks the selected row. */
export interface FleetColumnThemeLike {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
}

/** Fleet column inputs; `windowRows` and `maxLines` bound its height. */
export interface FleetColumnOptions {
  runs: RunRegistry;
  windowRows: number;
  maxLines: number;
  selectedId?: string;
  focused: boolean;
  frame: number;
  now: number;
  theme: FleetColumnThemeLike;
  colorizeAgent(name: string): string;
}

function colorize(
  line: CardLine,
  theme: FleetColumnThemeLike,
  colorizeAgent: (name: string) => string,
): string {
  if (line.segments !== undefined && line.segments.length > 0) {
    return line.segments
      .map((segment) => {
        if (segment.agent !== undefined) {
          return colorizeAgent(segment.agent);
        }
        return segment.hue === undefined
          ? segment.text
          : theme.fg(hueToPiColor(segment.hue), segment.text);
      })
      .join("");
  }
  return theme.fg(hueToPiColor(line.hue), line.text);
}

function dim(theme: FleetColumnThemeLike, text: string): string {
  return theme.fg("dim", text);
}

function highlight(theme: FleetColumnThemeLike, text: string): string {
  return theme.bg !== undefined
    ? theme.bg("selectedBg", text)
    : `\x1b[48;5;239m${text}\x1b[49m`;
}

function anchorFor(
  tops: readonly RunSnapshot[],
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>,
  selectedId: string | undefined,
): string | undefined {
  if (selectedId === undefined) return undefined;
  const contains = (runId: string): boolean => {
    if (runId === selectedId) return true;
    return (childrenByParent.get(runId) ?? []).some((child) =>
      contains(child.id),
    );
  };
  for (const top of tops) {
    if (contains(top.id)) return top.id;
  }
  return undefined;
}

/**
 * Lines of the visible run window; hidden runs are counted on both edges.
 */
export function renderFleetColumn(
  tops: readonly RunSnapshot[],
  opts: FleetColumnOptions,
): string[] {
  const { windowRows, maxLines, selectedId, focused, frame, now, theme } = opts;
  const childrenByParent = opts.runs.childrenIndex(tops);

  const descendantCount = (runId: string): number => {
    const children = childrenByParent.get(runId);
    if (children === undefined) return 0;
    let total = 0;
    for (const child of children) total += 1 + descendantCount(child.id);
    return total;
  };
  const rowsOf = (run: RunSnapshot): number => 1 + descendantCount(run.id);
  const anchor = anchorFor(tops, childrenByParent, selectedId);

  const budgetCap = Math.max(1, Math.floor(windowRows));
  let slice!: WindowSlice;
  for (let budget = budgetCap; budget >= 1; budget--) {
    const candidate = windowRuns([...tops], anchor, budget, rowsOf);
    slice = candidate;
    const runRows = candidate.rows.reduce((sum, r) => sum + rowsOf(r), 0);
    const indicators =
      (candidate.hiddenAbove > 0 ? 1 : 0) + (candidate.hiddenBelow > 0 ? 1 : 0);
    if (runRows + indicators <= maxLines) break;
  }

  const paint = (line: CardLine): string => {
    const colored = colorize(line, theme, opts.colorizeAgent);
    const banded = line.selected === true && focused;
    return banded ? highlight(theme, colored) : colored;
  };

  const out: string[] = [];
  if (slice.hiddenAbove > 0) {
    out.push(dim(theme, `↑ ${slice.hiddenAbove} more`));
  }
  const rendered = renderFleetRows(
    slice.rows,
    childrenByParent,
    selectedId,
    frame,
    now,
  );
  for (const line of rendered) out.push(paint(line));
  if (slice.hiddenBelow > 0) {
    out.push(dim(theme, `↓ ${slice.hiddenBelow} more`));
  }

  const budget = Math.floor(maxLines);
  if (budget < 1 || out.length <= budget) return out;

  const childLines = rendered.slice(1);
  const lines = [paint(rendered[0])];
  const roomForChildren = budget - 1;
  if (childLines.length > 0 && roomForChildren >= 1) {
    if (childLines.length <= roomForChildren) {
      for (const line of childLines) lines.push(paint(line));
    } else {
      const keep = roomForChildren - 1;
      for (let i = 0; i < keep; i++) lines.push(paint(childLines[i]));
      lines.push(dim(theme, `… +${childLines.length - keep} more`));
    }
  }
  return lines;
}
