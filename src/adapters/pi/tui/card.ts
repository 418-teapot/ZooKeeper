import {
  type Component,
  Container,
  Markdown,
  type MarkdownTheme,
  stripTerminalSequences,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { DisplayHue } from "../../../core/display.js";
import {
  type RunRegistry,
  type RunSnapshot,
  type RunStatus,
  TERMINAL_STATUSES,
} from "../../../core/subagent/registry.js";
import type { RunLog } from "../../../core/subagent/run-log.js";
import {
  type CardLine,
  type CardMeta,
  projectCard,
  renderProgressTitle,
} from "../../../core/subagent/view.js";
import { beginHydration, hydrationState } from "../hydrate.js";
import {
  fullMarkdownTheme,
  hueToPiColor,
  type MarkdownThemeSource,
} from "./theme.js";

/** Theme primitives the subagent card paints with. */
export type PiThemeLike = MarkdownThemeSource;

/** Pi render flags; `expanded` shows the whole card body. */
export interface PiRenderOptionsLike {
  expanded?: boolean;
  isPartial?: boolean;
}

/** Pi render context; `toolCallId` links the card to its live run. */
export interface PiRenderContextLike {
  args?: SubagentToolArgs;
  toolCallId?: string;
  state?: RendererState;
  invalidate?: () => void;
  isPartial?: boolean;
  isError?: boolean;
}

interface RendererState {
  frame?: number;
  model?: string;
}

interface SubagentToolArgs {
  agent?: string;
  description?: string;
  prompt?: string;
}

interface SubagentToolResult {
  content?: Array<{ type?: string; text?: string }>;
  details?: { sessionPath?: string; outcome?: string };
}

interface CardProjection {
  log: RunLog;
  meta: CardMeta;
  rootId: string;
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>;
}

function cardTree(
  run: RunSnapshot | undefined,
  runs: RunRegistry,
): {
  rootId: string;
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>;
} {
  if (run === undefined) {
    return { rootId: "", childrenByParent: new Map() };
  }
  return { rootId: run.id, childrenByParent: runs.childrenIndex([run]) };
}

class ProjectedCard implements Component {
  private readonly cache = new Map<number, string[]>();

  constructor(
    private readonly projection: () => CardProjection,
    private readonly markdownTheme: MarkdownTheme,
    private readonly expanded: boolean,
    private readonly frame: number,
    private readonly colorize?: (hue: DisplayHue, text: string) => string,
  ) {}

  invalidate(): void {
    this.cache.clear();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const hit = this.cache.get(safeWidth);
    if (hit !== undefined) return hit;
    const { log, meta, rootId, childrenByParent } = this.projection();
    const lines = projectCard(log, meta, {
      width: safeWidth,
      expanded: this.expanded,
      now: Date.now(),
      frame: this.frame,
      rootId,
      childrenByParent,
    });
    const container = new Container();
    for (const line of lines) {
      addLine(container, line, this.markdownTheme, this.colorize);
    }
    const rendered = container.render(safeWidth);
    this.cache.set(safeWidth, rendered);
    return rendered;
  }
}

function metaFromRun(run: RunSnapshot): CardMeta {
  return {
    agent: run.agent,
    model: run.model,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    currentTool: run.currentTool,
    error: run.error,
  };
}

function metaFromRestore(
  args: SubagentToolArgs,
  isError: boolean,
  outcome: string | undefined,
  log: RunLog,
): CardMeta {
  const facts = log.facts();
  const restored =
    outcome !== undefined && TERMINAL_STATUSES.has(outcome as RunStatus)
      ? (outcome as RunStatus)
      : isError
        ? "error"
        : "done";
  return {
    agent: args.agent,
    status: restored,
    startedAt: facts.length > 0 ? facts[0].at : 0,
    endedAt: facts.length > 0 ? facts[facts.length - 1].at : undefined,
  };
}

function deliveredText(result: SubagentToolResult): string {
  return result.content?.[0]?.type === "text"
    ? (result.content[0].text ?? "")
    : "";
}

/** Appends one card line as markdown, clipped preview, or text. */
export function addLine(
  container: Container,
  line: CardLine,
  markdownTheme: MarkdownTheme,
  colorize?: (hue: DisplayHue, text: string) => string,
): void {
  if (line.markdown === true) {
    container.addChild(new Markdown(line.text, 0, 0, markdownTheme));
    return;
  }
  if (line.truncateToWidth === true) {
    container.addChild(new CollapsedPreview(line.text));
    return;
  }
  if (line.segments !== undefined && line.segments.length > 0) {
    const text = line.segments
      .map((segment) =>
        segment.hue === undefined || colorize === undefined
          ? segment.text
          : colorize(segment.hue, segment.text),
      )
      .join("");
    container.addChild(new Text(text, 0, 0));
    return;
  }
  container.addChild(new Text(line.text, 0, 0));
}

class CollapsedPreview implements Component {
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

/** Renders the subagent call row; a finished call renders empty. */
export function renderCall(
  args: SubagentToolArgs,
  context: PiRenderContextLike | undefined,
  runs: RunRegistry,
): Component {
  const container = new Container();
  if (context?.isPartial === false) return container;

  const state = context?.state ?? {};
  const run = runs.get(context?.toolCallId ?? "");
  const frame = state.frame ?? 0;
  const line = renderProgressTitle(
    args.agent,
    args.description,
    frame,
    run?.model ?? state.model,
  );
  container.addChild(new Text(line.text, 0, 0));
  return container;
}

/** Renders the result card; an empty run restores its transcript first. */
export function renderResult(
  result: SubagentToolResult,
  options: PiRenderOptionsLike,
  theme: MarkdownThemeSource,
  context: PiRenderContextLike | undefined,
  runs: RunRegistry,
): Component {
  const isPartial = options.isPartial === true;
  const state = context?.state ?? {};
  const toolCallId = context?.toolCallId ?? "";
  const run = runs.get(toolCallId);
  const active = isPartial && (run === undefined || run.status === "running");
  if (active) state.frame = (state.frame ?? 0) + 1;
  manageSpinnerTimer(state, active, context?.invalidate);
  const frame = state.frame ?? 0;
  const expanded = options.expanded === true;
  const markdownTheme = fullMarkdownTheme(theme);
  const colorize =
    typeof theme.fg === "function"
      ? (hue: DisplayHue, text: string): string =>
          theme.fg(hueToPiColor(hue), text)
      : undefined;

  if (run?.model !== undefined) state.model = run.model;

  if (run !== undefined) {
    const sessionPath = run.sessionPath ?? result.details?.sessionPath;
    const emptyTerminal = !active && run.log.facts().length === 0;
    const canHydrate =
      toolCallId.length > 0 &&
      run.status !== "running" &&
      typeof sessionPath === "string" &&
      sessionPath.length > 0;
    if (emptyTerminal && canHydrate) {
      const hydration = hydrationState(toolCallId);
      if (hydration.kind === "ready") {
        return new ProjectedCard(
          () => ({
            log: hydration.log,
            meta: metaFromRun(run),
            ...cardTree(run, runs),
          }),
          markdownTheme,
          expanded,
          frame,
          colorize,
        );
      }
      if (hydration.kind !== "failed") {
        beginHydration(toolCallId, sessionPath, context?.invalidate);
        return new Text("(restoring subagent transcript…)", 0, 0);
      }
    }
    return new ProjectedCard(
      () => ({
        log: run.log,
        meta: metaFromRun(run),
        ...cardTree(run, runs),
      }),
      markdownTheme,
      expanded,
      frame,
      colorize,
    );
  }

  const sessionPath = result.details?.sessionPath;
  const canHydrate =
    toolCallId.length > 0 &&
    !isPartial &&
    typeof sessionPath === "string" &&
    sessionPath.length > 0;
  if (canHydrate) {
    const hydration = hydrationState(toolCallId);
    if (hydration.kind === "ready") {
      const meta = metaFromRestore(
        context?.args ?? {},
        context?.isError === true,
        result.details?.outcome,
        hydration.log,
      );
      return new ProjectedCard(
        () => {
          const live = runs.get(toolCallId);
          return {
            log: hydration.log,
            meta,
            ...cardTree(live, runs),
          };
        },
        markdownTheme,
        expanded,
        frame,
        colorize,
      );
    }
    if (hydration.kind !== "failed") {
      beginHydration(toolCallId, sessionPath, context?.invalidate);
      return new Text("(restoring subagent transcript…)", 0, 0);
    }
  }

  const container = new Container();
  const text = deliveredText(result);
  if (text.length > 0) {
    container.addChild(new Text(text, 0, 0));
  }
  return container;
}

interface SpinnerTimerState {
  spinnerTimer?: ReturnType<typeof setInterval>;
}

function manageSpinnerTimer(
  state: RendererState,
  active: boolean,
  invalidate: (() => void) | undefined,
): void {
  const timerState = state as RendererState & SpinnerTimerState;
  if (active) {
    if (
      timerState.spinnerTimer === undefined &&
      typeof invalidate === "function"
    ) {
      timerState.spinnerTimer = setInterval(() => invalidate(), 100);
      timerState.spinnerTimer.unref();
    }
    return;
  }
  if (timerState.spinnerTimer !== undefined) {
    clearInterval(timerState.spinnerTimer);
    timerState.spinnerTimer = undefined;
  }
}

/** Pi tool renderer pair bound to the run registry. */
export function buildSubagentCardRenderer(runs: RunRegistry): {
  renderCall: (args: unknown, theme: unknown, context?: unknown) => unknown;
  renderResult: (
    result: unknown,
    options: unknown,
    theme: unknown,
    context?: unknown,
  ) => unknown;
} {
  return {
    renderCall: (args, _theme, context) =>
      renderCall(
        args as SubagentToolArgs,
        context as PiRenderContextLike | undefined,
        runs,
      ),
    renderResult: (result, options, theme, context) =>
      renderResult(
        result as SubagentToolResult,
        (options ?? {}) as PiRenderOptionsLike,
        (theme ?? {}) as MarkdownThemeSource,
        context as PiRenderContextLike | undefined,
        runs,
      ),
  };
}
