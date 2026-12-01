import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const COLUMN_SEPARATOR = " │ ";

const SEPARATOR_WIDTH = 3;

const WIDE_LAYOUT_MIN_WIDTH = 100;

const LEFT_COLUMN_SHARE = 0.55;

/** Right-pads a line to `width` visible columns; wider lines pass through. */
export function padToWidth(line: string, width: number): string {
  const padding = width - visibleWidth(line);
  if (padding <= 0) {
    return line;
  }
  return line + " ".repeat(padding);
}

/** True when `width` is too narrow to split into two columns. */
export function isNarrowLayout(width: number): boolean {
  return width < WIDE_LAYOUT_MIN_WIDTH;
}

/** Left and right column widths for a layout `totalWidth` columns wide. */
export function columnWidths(totalWidth: number): {
  left: number;
  right: number;
} {
  const contentWidth = Math.max(0, totalWidth - SEPARATOR_WIDTH);
  const left = Math.floor(contentWidth * LEFT_COLUMN_SHARE);
  return { left, right: contentWidth - left };
}

/** Merges both sides row by row; the shorter side fills with blanks. */
export function joinColumns(
  left: readonly string[],
  right: readonly string[],
  totalWidth: number,
): string[] {
  const { left: leftWidth, right: rightWidth } = columnWidths(totalWidth);
  const rows = Math.max(left.length, right.length);

  const lines: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    const leftLine = padToWidth(
      truncateToWidth(left[row] ?? "", leftWidth),
      leftWidth,
    );
    const rightLine = padToWidth(
      truncateToWidth(right[row] ?? "", rightWidth),
      rightWidth,
    );
    lines.push(leftLine + COLUMN_SEPARATOR + rightLine);
  }
  return lines;
}
