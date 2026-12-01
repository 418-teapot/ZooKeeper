import type {
  HostMessage,
  Projection,
  RenderEntry,
  TextRegion,
  ViewItem,
} from "./lens.js";
import { invocationForRegion } from "./lens.js";
import { estimateMessageHeuristic, estimateTokenCount } from "./measure.js";
import type { RoundPreview } from "./pipeline.js";
import { planEntryCount } from "./render-plan.js";
import type { NumberedItem } from "./view-refs.js";
import { itemInterval, refPrefix } from "./view-refs.js";
import { pickInjectableRegion } from "./writable-regions.js";

const EMPTY_PREVIEW = "（无内容）";

const NO_MESSAGES_HINT = "当前会话还没有可显示的消息。";

const EMPTY_VIEW_HINT = "当轮上下文视图没有可显示的行。";

interface PageRow {
  ref: string;
  tokens: number;
  role: string;
  preview: string;
}

interface RowText {
  role: string;
  body: string[];
  thinking: string[];
}

function singleLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function injectedRegion(
  message: HostMessage,
  prefix: string,
): TextRegion | undefined {
  const region = pickInjectableRegion(message);
  return region?.get().startsWith(prefix) === true ? region : undefined;
}

function collectPrefixes(
  plan: readonly RenderEntry[],
  start: number,
  end: number,
  line: number,
  prefixes: Map<number, string>,
): void {
  for (let index = start; index < end; index++) {
    const entry = plan[index];
    if (entry === undefined) continue;
    const injected = entry.kind === "source" ? entry.line : line;
    if (injected === undefined) continue;
    prefixes.set(index, refPrefix(injected));
  }
}

function rowText(
  rendered: Projection,
  prefixes: ReadonlyMap<number, string>,
  start: number,
  end: number,
): RowText {
  let role = "";
  const body: string[] = [];
  const thinking: string[] = [];
  for (let index = start; index < end; index++) {
    const message = rendered.messages[index];
    if (message === undefined || message.hidden) continue;
    if (role === "") role = message.role;
    const prefix = prefixes.get(index);
    const injected =
      prefix === undefined ? undefined : injectedRegion(message, prefix);
    for (
      let regionIndex = 0;
      regionIndex < message.regions.length;
      regionIndex++
    ) {
      const region = message.regions[regionIndex];
      if (region === undefined) continue;
      const raw = region.get();
      const text =
        prefix !== undefined && region === injected
          ? raw.slice(prefix.length)
          : raw;
      if (text.trim() === "") continue;
      if (region.kind === "thinking") {
        thinking.push(text);
        continue;
      }
      if (region.kind === "tool-input") {
        const name = invocationForRegion(rendered, index, regionIndex)?.name;
        body.push(
          name === undefined ? `[tool] ${text}` : `[tool ${name}] ${text}`,
        );
        continue;
      }
      if (region.kind === "tool-output") {
        body.push(`[result] ${text}`);
        continue;
      }
      body.push(text);
    }
  }
  return { role, body, thinking };
}

function previewSegments(text: RowText): string[] {
  return text.body.length > 0 ? text.body : text.thinking;
}

function itemRow(
  round: RoundPreview,
  view: NumberedItem,
  start: number,
  prefixes: ReadonlyMap<number, string>,
): PageRow {
  const { item } = view;
  const interval = itemInterval(item);
  const text = rowText(
    round.rendered,
    prefixes,
    start,
    start + planEntryCount(item),
  );
  const segments = previewSegments(text);
  return {
    ref: refPrefix(view.n),
    tokens:
      item.type === "summary"
        ? estimateTokenCount(segments.join("\n"))
        : sumTokens(round.lens, interval.start, interval.end),
    role: item.type === "summary" ? "summary:" : `${text.role}:`,
    preview: singleLine(segments.join(" ")),
  };
}

function sumTokens(
  lens: readonly HostMessage[],
  start: number,
  end: number,
): number {
  let tokens = 0;
  for (let ordinal = start; ordinal < end; ordinal++) {
    const message = lens[ordinal];
    if (message === undefined) continue;
    tokens += estimateMessageHeuristic(message);
  }
  return tokens;
}

function appendedRow(
  rendered: Projection,
  prefixes: ReadonlyMap<number, string>,
  index: number,
): PageRow {
  const text = rowText(rendered, prefixes, index, index + 1);
  const message = rendered.messages[index];
  return {
    ref: "",
    tokens: message === undefined ? 0 : estimateMessageHeuristic(message),
    role: `${text.role}:`,
    preview: singleLine(previewSegments(text).join(" ")),
  };
}

function buildRows(round: RoundPreview): PageRow[] {
  const lineByItem = new Map<ViewItem, number>();
  for (const { n, item } of round.numbered) lineByItem.set(item, n);

  const prefixes = new Map<number, string>();
  const rows: PageRow[] = [];
  let cursor = 0;
  for (const item of round.items) {
    const start = cursor;
    cursor += planEntryCount(item);
    const n = lineByItem.get(item);
    if (n === undefined) continue;
    collectPrefixes(round.plan, start, cursor, n, prefixes);
    rows.push(itemRow(round, { n, item }, start, prefixes));
  }
  while (cursor < round.rendered.messages.length) {
    rows.push(appendedRow(round.rendered, prefixes, cursor));
    cursor += 1;
  }
  return rows;
}

/** Formats a prepared round as aligned preview lines, one per item. */
export function formatViewPage(round: RoundPreview | undefined): string[] {
  if (round === undefined) return [NO_MESSAGES_HINT];
  const rows = buildRows(round);
  if (rows.length === 0) return [EMPTY_VIEW_HINT];

  const tokenWidth = Math.max(...rows.map((row) => String(row.tokens).length));
  const roleWidth = Math.max(...rows.map((row) => row.role.length));
  const refWidth = Math.max(...rows.map((row) => row.ref.length));

  return rows.map(
    (row) =>
      `${String(row.tokens).padStart(tokenWidth)} tokens  ` +
      `${row.role.padEnd(roleWidth)} │ ` +
      `${row.ref.padEnd(refWidth)}` +
      `${row.preview === "" ? EMPTY_PREVIEW : row.preview}`,
  );
}
