import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  isKeyRelease,
  Markdown,
  matchesKey,
  ScrollView,
  stripTerminalSequences,
  Text,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type {
  LogEvent,
  MessageEndFact,
  MessagePart,
  RunFact,
  RunLog,
  TextPart,
  ToolEndFact,
  ToolStartFact,
  UserMessageFact,
} from "../../../core/subagent/run-log.js";
import type { MarkdownThemeSource } from "./theme.js";

/** Viewport rows used when the terminal height is unknown. */
export const TRANSCRIPT_VIEWPORT_FALLBACK = 12;

const MIN_VIEWPORT_ROWS = 3;

/** Notice shown when the transcript file cannot be read. */
export const TRANSCRIPT_UNAVAILABLE_NOTICE =
  "(transcript unavailable — session file unreadable)";

/** Notice shown when the run has no session file to read. */
export const TRANSCRIPT_NOT_RECORDED_NOTICE =
  "(no transcript was recorded for this run)";

const FIXED_OVERLAY_ROWS = 2;

const BORDER_COLOR = "border";
const DIM_COLOR = "dim";
const PAGE_SCROLL_OVERLAP = 4;

/** Body rows the overlay fits into `rows` terminal rows. */
export function computeViewportRows(rows: number | undefined): number {
  if (rows === undefined || rows <= 0) return TRANSCRIPT_VIEWPORT_FALLBACK;
  return Math.max(MIN_VIEWPORT_ROWS, rows - FIXED_OVERLAY_ROWS);
}

function tailScrollTop(bodyLines: number, viewportRows: number): number {
  return Math.max(0, bodyLines - viewportRows);
}

type ViewportAnchor = { kind: "tail" } | { kind: "line"; lineIndex: number };

const TAIL_ANCHOR: ViewportAnchor = { kind: "tail" };

function resolveAnchor(
  anchor: ViewportAnchor,
  bodyLines: number,
  viewportRows: number,
): number {
  const tail = tailScrollTop(bodyLines, viewportRows);
  if (anchor.kind === "tail") return tail;
  return Math.min(tail, Math.max(0, anchor.lineIndex));
}

function anchorAtRow(
  row: number,
  bodyLines: number,
  viewportRows: number,
): ViewportAnchor {
  if (row >= tailScrollTop(bodyLines, viewportRows)) return TAIL_ANCHOR;
  return { kind: "line", lineIndex: Math.max(0, row) };
}

/** Terminal handle the overlay reads to size its viewport. */
export interface TranscriptTuiLike {
  requestRender?(): void;
  terminal?: { rows?: number };
}

/** Theme primitives the overlay paints markdown with. */
export type TranscriptThemeLike = MarkdownThemeSource;

/** Builds one call's tool component; undefined falls back to text. */
export type BuildToolComponent = (
  callId: string,
  name: string,
  args: unknown,
  tui: TranscriptTuiLike,
  cwd: string,
) => ToolExecutionComponent | undefined;

/** Overlay inputs; `done` closes the overlay. */
export interface TranscriptOverlayDeps {
  title: string;
  log: RunLog;
  emptyNotice?: string;
  borderColorize?: (text: string) => string;
  cwd?: string;
  buildToolComponent?: BuildToolComponent;
  tui: TranscriptTuiLike;
  theme: TranscriptThemeLike;
  done(result: undefined): void;
}

function resultText(parts: readonly TextPart[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part.text === "string") texts.push(part.text);
  }
  return texts.join("");
}

const TAB = 0x09;
const LF = 0x0a;

/** Removes control sequences but keeps tabs and line feeds. */
export function stripControlSequences(text: string): string {
  const stripped = stripTerminalSequences(text);
  let out = "";
  for (const char of stripped) {
    const code = char.codePointAt(0) ?? 0;
    if (code === TAB || code === LF) {
      out += char;
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
    } else {
      out += char;
    }
  }
  return out;
}

function buildNativeToolComponent(
  callId: string,
  name: string,
  args: unknown,
  tui: TranscriptTuiLike,
  cwd: string,
): ToolExecutionComponent | undefined {
  try {
    return new ToolExecutionComponent(
      name,
      callId,
      args,
      { showImages: false },
      {},
      tui as unknown as TUI,
      cwd,
    );
  } catch {
    return undefined;
  }
}

function fallbackToolCallComponents(name: string, args: unknown): Component[] {
  const out: Component[] = [new Text(`→ ${name}`, 0, 0)];
  if (args !== undefined) {
    const json = JSON.stringify(args, null, 2);
    if (json !== undefined && json.length > 0) {
      out.push(
        new Markdown(`\`\`\`json\n${json}\n\`\`\``, 0, 0, getMarkdownTheme()),
      );
    }
  }
  return out;
}

function streamingMessage(parts: readonly MessagePart[]): AssistantMessage {
  return {
    role: "assistant",
    content: [...parts],
  } as unknown as AssistantMessage;
}

function assistantComponents(fact: MessageEndFact): Component[] {
  const message = {
    role: "assistant",
    content: fact.content,
  } as unknown as AssistantMessage;
  return [new AssistantMessageComponent(message, false)];
}

function userComponents(fact: UserMessageFact): Component[] {
  if (fact.text.trim().length === 0) return [];
  return [new UserMessageComponent(fact.text)];
}

/**
 * Scrollable transcript; it follows the tail until the user scrolls away.
 */
export function createTranscriptOverlay(
  deps: TranscriptOverlayDeps,
): Component & { scrollView: ScrollView; dispose(): void } {
  const { theme, tui, done } = deps;

  const cwd = deps.cwd ?? "";
  const buildToolComponent =
    deps.buildToolComponent ?? buildNativeToolComponent;
  let toolsExpanded = false;
  let lastWidth = 80;
  let anchor: ViewportAnchor = TAIL_ANCHOR;
  const pendingTools = new Map<string, ToolExecutionComponent | undefined>();
  const anonymousPending = new Map<string, string[]>();
  let anonymousSeq = 0;
  let unsubscribe: (() => void) | undefined;
  let streamingComponent: AssistantMessageComponent | undefined;

  const body = new Container();

  const addAll = (components: readonly Component[]): void => {
    for (const component of components) body.addChild(component);
  };

  const pairToolEnd = (fact: {
    toolCallId?: string;
    toolName: string;
  }): string | undefined => {
    if (fact.toolCallId !== undefined) return fact.toolCallId;
    const queue = anonymousPending.get(fact.toolName);
    if (queue === undefined || queue.length === 0) return undefined;
    const key = queue.shift() as string;
    if (queue.length === 0) anonymousPending.delete(fact.toolName);
    return key;
  };

  const enqueueAnonymous = (toolName: string, key: string): void => {
    const queue = anonymousPending.get(toolName);
    if (queue === undefined) anonymousPending.set(toolName, [key]);
    else queue.push(key);
  };

  const projectToolStart = (fact: ToolStartFact): void => {
    const key = fact.toolCallId ?? `tool-${anonymousSeq++}`;
    if (pendingTools.has(key)) return;
    if (fact.toolCallId === undefined) enqueueAnonymous(fact.toolName, key);
    const native = buildToolComponent(key, fact.toolName, fact.args, tui, cwd);
    pendingTools.set(key, native);
    if (native !== undefined) {
      native.setExpanded(toolsExpanded);
      addAll([native]);
      return;
    }
    addAll(fallbackToolCallComponents(fact.toolName, fact.args));
  };

  const projectToolEnd = (fact: ToolEndFact): void => {
    const key = pairToolEnd(fact);
    const native = key === undefined ? undefined : pendingTools.get(key);
    if (key !== undefined) pendingTools.delete(key);
    if (native !== undefined) {
      try {
        native.updateResult(
          { content: [...fact.content], isError: fact.isError },
          false,
        );
      } catch {}
      return;
    }
    const text = stripControlSequences(resultText(fact.content));
    if (text.trim().length === 0) return;
    addAll([new Text(text, 0, 0)]);
  };

  const projectFact = (fact: RunFact): void => {
    if (fact.type === "user_message") addAll(userComponents(fact));
    else if (fact.type === "message_end") addAll(assistantComponents(fact));
    else if (fact.type === "tool_start") projectToolStart(fact);
    else projectToolEnd(fact);
  };

  for (const fact of deps.log.facts()) projectFact(fact);

  const renderPartial = (parts: readonly MessagePart[]): void => {
    if (streamingComponent === undefined) {
      const component = new AssistantMessageComponent(undefined, false);
      streamingComponent = component;
      body.addChild(component);
      component.updateContent(streamingMessage(parts), true);
      return;
    }
    streamingComponent.updateContent(streamingMessage(parts), true);
  };

  const dropStreaming = (): void => {
    if (streamingComponent === undefined) return;
    const component = streamingComponent;
    streamingComponent = undefined;
    body.removeChild(component);
  };

  const initialPartial = deps.log.partial();
  if (initialPartial.length > 0) renderPartial(initialPartial);

  const scrollView = new ScrollView(body, {
    overscroll: "contain",
    scrollbar: "hidden",
  });

  const refresh = (): void => {
    tui.requestRender?.();
  };

  const bodyLines = (width: number): number =>
    body.children.reduce((sum, child) => {
      return sum + child.render(width).length;
    }, 0);

  const viewportBudget = (): number => computeViewportRows(tui.terminal?.rows);

  const commitAnchor = (lines: number): void => {
    const rows = viewportBudget();
    scrollView.updateLayout(lines, rows, refresh);
    scrollView.scrollTo(resolveAnchor(anchor, lines, rows));
  };

  const reanchor = (next: ViewportAnchor, lines: number): void => {
    anchor = next;
    commitAnchor(lines);
    refresh();
  };

  const stepAnchorBy = (delta: number): void => {
    const rows = viewportBudget();
    const lines = bodyLines(lastWidth);
    reanchor(
      anchorAtRow(resolveAnchor(anchor, lines, rows) + delta, lines, rows),
      lines,
    );
  };

  const stepAnchorToRow = (row: number): void => {
    const lines = bodyLines(lastWidth);
    reanchor(anchorAtRow(row, lines, viewportBudget()), lines);
  };

  const pageStep = (): number =>
    Math.max(1, viewportBudget() - PAGE_SCROLL_OVERLAP);

  const mutateBody = (mutate: () => void): void => {
    mutate();
    commitAnchor(bodyLines(lastWidth));
    refresh();
  };

  const applyEvent = (event: LogEvent): void => {
    if (event.kind === "fact") {
      projectFact(event.fact);
      return;
    }
    if (event.parts.length === 0) {
      dropStreaming();
      return;
    }
    renderPartial(event.parts);
  };

  unsubscribe = deps.log.subscribe((event) => {
    mutateBody(() => applyEvent(event));
  });

  const fit = (text: string, cellWidth: number): string => {
    const clipped = truncateToWidth(text, Math.max(0, cellWidth));
    return clipped + " ".repeat(Math.max(0, cellWidth - visibleWidth(clipped)));
  };

  return {
    invalidate(): void {
      scrollView.invalidate();
    },

    dispose(): void {
      unsubscribe?.();
      unsubscribe = undefined;
    },

    handleInput(data: string): void {
      if (isKeyRelease(data)) return;
      if (matchesKey(data, "escape") || matchesKey(data, "q")) {
        unsubscribe?.();
        unsubscribe = undefined;
        done(undefined);
        return;
      }
      if (matchesKey(data, "down") || matchesKey(data, "j")) {
        stepAnchorBy(1);
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "k")) {
        stepAnchorBy(-1);
        return;
      }
      if (matchesKey(data, "pageDown")) {
        stepAnchorBy(pageStep());
        return;
      }
      if (matchesKey(data, "pageUp")) {
        stepAnchorBy(-pageStep());
        return;
      }
      if (matchesKey(data, "home")) {
        stepAnchorToRow(0);
        return;
      }
      if (matchesKey(data, "end")) {
        reanchor(TAIL_ANCHOR, bodyLines(lastWidth));
        return;
      }
      if (matchesKey(data, "ctrl+o")) {
        const toolComponents: ToolExecutionComponent[] = [];
        for (const child of body.children) {
          if (child instanceof ToolExecutionComponent) {
            toolComponents.push(child);
          }
        }
        if (toolComponents.length > 0) {
          mutateBody(() => {
            toolsExpanded = !toolsExpanded;
            for (const component of toolComponents) {
              component.setExpanded(toolsExpanded);
            }
          });
        }
        return;
      }
    },

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type !== "wheel") return undefined;
      const delta = event.wheelDelta ?? 0;
      if (delta === 0) return undefined;
      stepAnchorBy(delta);
      return { handled: true };
    },

    render(width: number): string[] {
      const safeWidth = Math.max(1, width);
      lastWidth = safeWidth;
      const titleColor =
        deps.borderColorize ??
        ((text: string): string => theme.fg(BORDER_COLOR, text));
      const dim = (text: string): string => theme.fg(DIM_COLOR, text);
      const hint = dim("↑↓/jk scroll · esc/q close");
      const rows = viewportBudget();

      const contentWidth = Math.max(1, safeWidth);
      const fullBody = scrollView.render(contentWidth);
      const top = resolveAnchor(anchor, fullBody.length, rows);
      scrollView.updateLayout(fullBody.length, rows, refresh);
      scrollView.scrollTo(top);

      const empty =
        fullBody.length === 0
          ? dim(deps.emptyNotice ?? "(empty transcript)")
          : undefined;

      const out: string[] = [fit(titleColor(deps.title), safeWidth)];
      for (let i = 0; i < rows; i++) {
        const content =
          empty !== undefined
            ? i === 0
              ? empty
              : ""
            : top + i < fullBody.length
              ? fullBody[top + i]
              : "";
        out.push(fit(content, safeWidth));
      }
      out.push(fit(hint, safeWidth));
      return out;
    },

    scrollView,
  };
}

const OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: {
    width: "100%",
    maxHeight: "100%",
    row: 0,
    col: 0,
    margin: 0,
  },
};

/** Opens the overlay; false when the log or the opener is missing. */
export function openTranscriptOverlay(opts: {
  log: RunLog | undefined;
  emptyNotice?: string;
  title: string;
  borderColorize?: (text: string) => string;
  cwd?: string;
  openOverlay?: (factory: unknown, options: unknown) => unknown;
}): boolean {
  const { log, title, openOverlay } = opts;
  if (log === undefined) return false;
  if (typeof openOverlay !== "function") return false;

  openOverlay(
    (tui: unknown, theme: unknown, _keybindings: unknown, done: unknown) =>
      createTranscriptOverlay({
        title,
        log,
        ...(opts.emptyNotice !== undefined
          ? { emptyNotice: opts.emptyNotice }
          : {}),
        ...(opts.borderColorize !== undefined
          ? { borderColorize: opts.borderColorize }
          : {}),
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        tui: tui as TranscriptTuiLike,
        theme: theme as TranscriptThemeLike,
        done: (result: undefined) => {
          if (typeof done === "function") {
            (done as (result: undefined) => void)(result);
          }
        },
      }),
    OVERLAY_OPTIONS,
  );
  return true;
}
