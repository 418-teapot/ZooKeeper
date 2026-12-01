/** Braille frames that animate an active status glyph. */
export const SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
];

/** Semantic color slots that a host maps to its theme palette. */
export type DisplayHue = "running" | "success" | "error" | "muted" | "accent";

/** Lifecycle states that a displayed run or phase can hold. */
export type PresentationStatus =
  | "active"
  | "waiting"
  | "succeeded"
  | "failed"
  | "blocked"
  | "cancelled";

/** Glyph and hue for one status; `spinner` marks animated rendering. */
export interface StatusPresentation {
  glyph: string;
  hue: DisplayHue;
  spinner?: boolean;
}

/** Presentation for every `PresentationStatus` value. */
export const STATUS_PRESENTATION: Record<
  PresentationStatus,
  StatusPresentation
> = {
  active: { glyph: "", hue: "running", spinner: true },
  waiting: { glyph: "○", hue: "muted" },
  succeeded: { glyph: "●", hue: "success" },
  failed: { glyph: "■", hue: "error" },
  blocked: { glyph: "●", hue: "running" },
  cancelled: { glyph: "■", hue: "muted" },
};

/** Maps `seq` onto the frame list and tolerates negative values. */
export function spinnerFrameIndex(seq: number): number {
  return (
    ((Math.max(0, seq) % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) %
    SPINNER_FRAMES.length
  );
}

/** Glyph of a collapsed fold line. */
export const FOLD_COLLAPSED = "▸";

/** Glyph of an expanded fold line. */
export const FOLD_EXPANDED = "▾";

/** Tree connector for a node that has following siblings. */
export const TREE_BRANCH = "├─";

/** Tree connector for a last child. */
export const TREE_LAST = "└─";

/** Tree indent that continues a parent's vertical line. */
export const TREE_PIPE = "│  ";

/** Keeps `budget` lines, replacing the dropped tail with one marker line. */
export function fitToBudget<T>(
  lines: readonly T[],
  budget: number,
  makeOverflow: (hiddenCount: number) => T,
): T[] {
  if (budget < 1) {
    return lines.length > 0 ? [makeOverflow(lines.length)] : [];
  }
  if (lines.length <= budget) return [...lines];
  const hidden = lines.length - (budget - 1);
  return [...lines.slice(0, budget - 1), makeOverflow(hidden)];
}
