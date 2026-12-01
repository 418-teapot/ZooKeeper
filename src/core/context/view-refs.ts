import type { BlockSpan, ViewItem } from "./lens.js";

/** View item with the line number shown to the model. */
export interface NumberedItem {
  n: number;
  item: ViewItem;
}

/** Resolved message span of a ref, or the reason the ref is unusable. */
export type ResolvedEndpoint =
  | { start: number; end: number }
  | { error: string };

/** Numbers the view items and skips the originals that are fully hidden. */
export function numberView(
  items: ViewItem[],
  isHidden: (ordinal: number) => boolean,
): NumberedItem[] {
  const numbered: NumberedItem[] = [];
  for (const item of items) {
    if (item.type === "original") {
      let unitHidden = true;
      for (let ordinal = item.start; ordinal < item.end; ordinal++) {
        if (!isHidden(ordinal)) {
          unitHidden = false;
          break;
        }
      }
      if (unitHidden) continue;
    }
    numbered.push({ n: numbered.length + 1, item });
  }
  return numbered;
}

/** Message ordinals that a view item covers. */
export function itemInterval(item: ViewItem): { start: number; end: number } {
  return item.type === "original"
    ? { start: item.start, end: item.end }
    : { start: item.block.start, end: item.block.end };
}

/** Numbered item that covers the ordinal, if any. */
export function itemAtOrdinal(
  items: NumberedItem[],
  ordinal: number,
): NumberedItem | undefined {
  for (const entry of items) {
    const { start, end } = itemInterval(entry.item);
    if (start <= ordinal && ordinal < end) return entry;
  }
  return undefined;
}

/** Ref of the item that covers the ordinal, if any. */
export function refAtOrdinal(
  items: NumberedItem[],
  ordinal: number,
): string | undefined {
  const entry = itemAtOrdinal(items, ordinal);
  return entry === undefined ? undefined : `m${entry.n}`;
}

/** Matches a ref at the start of a message line. */
export const LINE_START_REF_PREFIX = /^\[m\d+\] /;

/** Formats a line number as the ref prefix used in messages. */
export function refPrefix(n: number): string {
  return `[m${n}] `;
}

/** Formats the summary header with block id, span size and title. */
export function formatSummaryLabel(block: BlockSpan & { id?: number }): string {
  const count = block.end - block.start;
  const idPart = block.id === undefined ? "" : `b${block.id} · `;
  const header = `[Block ${idPart}${count} 条]`;
  const title =
    block.title === undefined || block.title === "" ? undefined : block.title;
  return title === undefined ? header : `${header} ${title}`;
}

/** Formats a summary entry, with its ref prefix when a line number is given. */
export function formatSummaryText(
  block: BlockSpan & { id?: number },
  lineNumber?: number,
): string {
  const label = formatSummaryLabel(block);
  const body = block.summary.length > 0 ? `\n${block.summary}` : "";
  return lineNumber === undefined
    ? `${label}${body}`
    : `${refPrefix(lineNumber)}${label}${body}`;
}

function parseLineNumber(ref: string): number | null {
  const bare =
    ref.startsWith("[") && ref.endsWith("]") ? ref.slice(1, -1) : ref;
  const match = /^m(\d+)$/.exec(bare);
  return match === null ? null : Number(match[1]);
}

/** Resolves a ref to a span, or to an error text that describes the ref. */
export function resolveEndpoint(
  ref: string,
  items: NumberedItem[],
): ResolvedEndpoint {
  const line = parseLineNumber(ref);
  if (line === null) {
    return {
      error:
        `无法解析行号 "${ref}"：行号格式应为 mN 或 [mN]` +
        `（如 m3 或 [m3]，N 为当轮视图行号）`,
    };
  }
  const target = items.find((item) => item.n === line);
  if (target === undefined) {
    return {
      error:
        items.length === 0
          ? `行号 m${line} 不存在：当轮视图共 0 行，无有效行号`
          : `行号 m${line} 不存在：当轮视图共 ${items.length} 行，` +
            `有效 m1..m${items.length}`,
    };
  }
  return itemInterval(target.item);
}

/** Resolves two refs to one span; a reversed order returns an error text. */
export function resolveRange(
  fromRef: string,
  toRef: string,
  items: NumberedItem[],
): ResolvedEndpoint {
  const from = resolveEndpoint(fromRef, items);
  if ("error" in from) return from;
  const to = resolveEndpoint(toRef, items);
  if ("error" in to) return to;
  if (from.start > to.start) {
    return {
      error:
        `范围起点与终点顺序颠倒（起点行号 m${parseLineNumber(fromRef)} 位于终点` +
        `行号 m${parseLineNumber(toRef)} 之后）。ref 是地址而非序号——请选择位置更早的` +
        ` ref 作为起点、位置更晚的 ref 作为终点。`,
    };
  }
  return {
    start: from.start,
    end: Math.max(from.end, to.end),
  };
}
