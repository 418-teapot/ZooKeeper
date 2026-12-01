import { SPINNER_FRAMES, spinnerFrameIndex } from "../../../core/display.js";
import type { TodoViewLine } from "../../../core/todo/view.js";

/** Todo row text with its glyph; spinner rows animate from `frame`. */
export function todoRowBody(
  row: TodoViewLine,
  frame: number,
  strikethrough?: (text: string) => string,
): string {
  if (row.kind !== "task") return row.text;
  const glyph = row.spinner
    ? SPINNER_FRAMES[spinnerFrameIndex(frame)]
    : row.glyph;
  const text =
    row.strikethrough === true && strikethrough !== undefined
      ? strikethrough(row.text)
      : row.text;
  return `${glyph} ${text}`;
}
