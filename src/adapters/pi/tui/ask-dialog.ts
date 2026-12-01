import {
  Editor,
  type EditorTheme,
  Key,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type {
  AskFormQuestion,
  AskOption,
  AskResult,
} from "../../../core/ask.js";
import { toOneLine } from "../../../core/ask.js";

/** Question the dialog asks; the dialog asks each question in order. */
export type AskDialogQuestion = AskFormQuestion;

/** How the dialog ended; the closure decides unanswered result status. */
export type AskDialogClosure = "submit" | "cancel" | "timeout" | "abort";

/** Answers in question order plus the closure that ended the dialog. */
export interface AskDialogOutcome {
  results: AskResult[];
  closure: AskDialogClosure;
}

/** Terminal handle; the dialog reads `terminal` to size its panel. */
export interface AskDialogTuiLike {
  requestRender(force?: boolean): void;
  terminal: { rows: number; columns: number };
}

/** Theme subset; `fg` colors text and `bold` marks the review heading. */
export interface AskDialogThemeLike {
  fg(color: string, text: string): string;
  bold?(text: string): string;
}

/** Timer source for the countdown; tests pass a fake clock. */
export interface AskDialogTimers {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  now?(): number;
}

/** Focusable pi component; the host renders it and forwards keys. */
export interface AskDialogComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
  focused: boolean;
}

/** Open dialog; `abort` closes it as aborted and reports through `done`. */
export interface AskDialog {
  component: AskDialogComponent;
  abort(): void;
}

/** Dialog inputs; `done` receives the outcome exactly once. */
export interface AskDialogDeps {
  questions: AskDialogQuestion[];
  tui: AskDialogTuiLike;
  theme: AskDialogThemeLike;
  done: (outcome: AskDialogOutcome) => void;
  timeoutSeconds?: number;
  timers?: AskDialogTimers;
}

/** Inclusive line range of the body that one selectable row occupies. */
export interface AskRowSpan {
  from: number;
  to: number;
}

/** Page body lines and the span of each selectable row in the cursor order. */
export interface AskPageBody {
  lines: string[];
  spans: AskRowSpan[];
}

const MIN_PANEL_ROWS = 10;
const MIN_BODY_ROWS = 3;
const MAX_HEIGHT_FRACTION = 0.7;
const DEFAULT_TERM_ROWS = 24;
const RECOMMENDED_SUFFIX = " (Recommended)";
const FREEFORM_LABEL = "Type something.";
const MIN_BOX_WIDTH = 20;
const RADIO_ON = "◉";
const RADIO_OFF = "○";
const CHECK_ON = "☑";
const CHECK_OFF = "☐";

/** Real clock timers; pass `timers` to drive the dialog from another clock. */
export const REAL_TIMERS: AskDialogTimers = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
  now: () => Date.now(),
};

/** Clips one line to `width` visible columns and keeps escape sequences. */
export function fitColumns(text: string, width: number): string {
  return truncateToWidth(text, Math.max(0, width), "", true);
}

function addWrapped(lines: string[], text: string, width: number): void {
  for (const line of wrapTextWithAnsi(text, Math.max(1, width))) {
    lines.push(line);
  }
}

function addPrefixed(
  lines: string[],
  prefix: string,
  text: string,
  width: number,
): void {
  const prefixWidth = visibleWidth(prefix);
  if (prefixWidth >= width) {
    addWrapped(lines, prefix + text, width);
    return;
  }
  const filler = " ".repeat(prefixWidth);
  const wrapped = wrapTextWithAnsi(text, Math.max(1, width - prefixWidth));
  for (let i = 0; i < wrapped.length; i++) {
    lines.push(`${i === 0 ? prefix : filler}${wrapped[i]}`);
  }
}

/** One selectable body row: a listed option or the freeform entry. */
export type AskRow = { kind: "option"; option: AskOption } | { kind: "other" };

/** Selectable rows of a question; the freeform row comes last. */
export function rowsOf(q: AskDialogQuestion): AskRow[] {
  const rows: AskRow[] = q.options.map((option) => ({
    kind: "option",
    option,
  }));
  if (q.allowFreeform) rows.push({ kind: "other" });
  return rows;
}

/** Cursor index of the recommended option, clamped to the option list. */
export function initialCursor(q: AskDialogQuestion): number {
  const max = Math.max(0, q.options.length - 1);
  const rec = q.recommended;
  if (typeof rec === "number" && Number.isFinite(rec) && rec >= 0) {
    return Math.min(Math.floor(rec), max);
  }
  return 0;
}

/** Answer built from the current selection; undefined until the user picks. */
export function pendingAnswer(
  q: AskDialogQuestion,
  state: { selected: Set<string>; custom?: string },
): AskResult | undefined {
  const picked = q.options
    .filter((o) => state.selected.has(o.label))
    .map((o) => o.label);
  if (picked.length > 0) {
    return { status: "answered", answer: picked, wasCustom: false };
  }
  if (state.custom !== undefined && state.custom.length > 0) {
    return { status: "answered", answer: [state.custom], wasCustom: true };
  }
  return undefined;
}

/** Results in question order; unanswered slots take the closure status. */
export function buildResults(
  committed: (AskResult | undefined)[],
  reached: ReadonlySet<number>,
  closure: AskDialogClosure,
): AskResult[] {
  return committed.map((result, i) => {
    if (result !== undefined) return result;
    if (closure === "submit" || (closure === "cancel" && reached.has(i))) {
      return { status: "declined" };
    }
    return {
      status: "unavailable",
      reason: closure === "timeout" ? "timeout" : "aborted",
    };
  });
}

interface QuestionState {
  committed?: AskResult;
  selected: Set<string>;
  custom?: string;
  cursor: number;
  scroll: number;
  manual: boolean;
  editing: boolean;
}

/** Creates the dialog and starts its countdown; the caller mounts it. */
export function createAskDialog(deps: AskDialogDeps): AskDialog {
  const { questions, tui, theme, done } = deps;
  const timers = deps.timers ?? REAL_TIMERS;
  const multi = questions.length > 1;
  const submitTab = questions.length;
  const tabCount = multi ? questions.length + 1 : questions.length;

  const states: QuestionState[] = questions.map((q) => ({
    selected: new Set<string>(),
    cursor: initialCursor(q),
    scroll: 0,
    manual: false,
    editing: false,
  }));

  let active = 0;
  const reached = new Set<number>([0]);
  let closed = false;
  let panelRows: number | undefined;
  let cachedLines: string[] | undefined;

  function activeState(): QuestionState {
    return states[Math.min(active, questions.length - 1)];
  }

  function refresh(): void {
    cachedLines = undefined;
    tui.requestRender();
  }

  function isSubmitPage(): boolean {
    return multi && active === submitTab;
  }

  function goTab(index: number): void {
    active = index;
    if (index < questions.length) reached.add(index);
  }

  function answerOf(index: number): AskResult | undefined {
    const state = states[index];
    return state.committed ?? pendingAnswer(questions[index], state);
  }

  function unansweredCount(): number {
    let missing = 0;
    for (let i = 0; i < questions.length; i++) {
      if (answerOf(i) === undefined) missing++;
    }
    return missing;
  }

  const editorTheme: EditorTheme = {
    borderColor: (text) => theme.fg("accent", text),
    selectList: {
      selectedPrefix: (text) => theme.fg("accent", text),
      selectedText: (text) => theme.fg("accent", text),
      description: (text) => theme.fg("muted", text),
      scrollInfo: (text) => theme.fg("dim", text),
      noMatch: (text) => theme.fg("warning", text),
    },
  };
  const editor = new Editor(tui as unknown as TUI, editorTheme);
  editor.onSubmit = (value) => {
    if (closed) return;
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    const state = activeState();
    state.custom = trimmed;
    state.selected.clear();
    state.editing = false;
    editor.setText("");
    commitAndAdvance();
  };

  function exitEditor(): void {
    const state = activeState();
    if (state.editing) {
      state.editing = false;
      editor.setText("");
    }
  }

  const timeoutSeconds = deps.timeoutSeconds;
  let expireHandle: unknown;
  let tickHandle: unknown;
  let deadline = 0;
  let remaining = 0;

  function clock(): number {
    return (timers.now ?? Date.now)();
  }

  function startTimer(): void {
    if (timeoutSeconds === undefined || closed) return;
    remaining = Math.max(1, Math.floor(timeoutSeconds));
    deadline = clock() + remaining * 1000;
    expireHandle = timers.setTimeout(() => {
      finish("timeout");
    }, remaining * 1000);
    tickHandle = timers.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - clock()) / 1000));
      if (left !== remaining) {
        remaining = left;
        cachedLines = undefined;
      }
      tui.requestRender();
    }, 1000);
  }

  function stopTimer(): void {
    if (expireHandle !== undefined) timers.clearTimeout(expireHandle);
    if (tickHandle !== undefined) timers.clearInterval(tickHandle);
    expireHandle = undefined;
    tickHandle = undefined;
  }

  function resetTimer(): void {
    if (timeoutSeconds === undefined || closed) return;
    stopTimer();
    startTimer();
  }

  function titleText(): string {
    return timeoutSeconds === undefined ? "Ask" : `Ask (${remaining}s)`;
  }

  function finish(closure: AskDialogClosure): void {
    if (closed) return;
    if (closure === "submit") {
      for (let i = 0; i < questions.length; i++) {
        const pending = pendingAnswer(questions[i], states[i]);
        if (pending !== undefined) states[i].committed = pending;
      }
    }
    closed = true;
    stopTimer();
    cachedLines = undefined;
    done({
      results: buildResults(
        states.map((s) => s.committed),
        reached,
        closure,
      ),
      closure,
    });
  }

  function commitAndAdvance(): void {
    const index = Math.min(active, questions.length - 1);
    const pending = pendingAnswer(questions[index], states[index]);
    if (pending === undefined) return;
    states[index].committed = pending;
    states[index].editing = false;
    if (!multi) {
      finish("submit");
      return;
    }
    goTab(index + 1 < questions.length ? index + 1 : submitTab);
    refresh();
  }

  function moveCursor(delta: number): void {
    const state = activeState();
    const rows = rowsOf(questions[Math.min(active, questions.length - 1)]);
    if (rows.length === 0) return;
    state.cursor = Math.max(0, Math.min(rows.length - 1, state.cursor + delta));
    state.manual = false;
    refresh();
  }

  function scrollPage(delta: number): void {
    const state = activeState();
    state.scroll += delta * bodyRows();
    state.manual = true;
    refresh();
  }

  function handleTabKey(data: string): boolean {
    if (!multi) return false;
    const forward = matchesKey(data, Key.tab) || matchesKey(data, Key.right);
    const backward =
      matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left);
    if (!forward && !backward) return false;
    exitEditor();
    goTab((active + (forward ? 1 : -1) + tabCount) % tabCount);
    refresh();
    return true;
  }

  function handleInput(data: string): void {
    if (closed) return;
    resetTimer();
    const state = activeState();

    if (state.editing) {
      if (matchesKey(data, Key.escape)) {
        exitEditor();
        refresh();
        return;
      }
      editor.handleInput(data);
      refresh();
      return;
    }

    if (matchesKey(data, Key.escape)) {
      finish("cancel");
      return;
    }

    if (handleTabKey(data)) return;

    if (isSubmitPage()) {
      if (matchesKey(data, Key.enter)) finish("submit");
      else if (matchesKey(data, Key.up)) scrollPage(-1);
      else if (matchesKey(data, Key.down)) scrollPage(1);
      return;
    }

    if (matchesKey(data, Key.up)) {
      moveCursor(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      moveCursor(1);
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      scrollPage(-1);
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      scrollPage(1);
      return;
    }

    const question = questions[active];
    const rows = rowsOf(question);
    const row = rows[Math.min(state.cursor, rows.length - 1)];

    if (question.multiple && matchesKey(data, Key.space)) {
      if (row && row.kind === "option") {
        if (state.selected.has(row.option.label)) {
          state.selected.delete(row.option.label);
        } else {
          state.selected.add(row.option.label);
          state.custom = undefined;
        }
        refresh();
      }
      return;
    }

    if (!matchesKey(data, Key.enter)) return;
    if (!row) return;
    if (row.kind === "other") {
      state.editing = true;
      editor.setText("");
      refresh();
      return;
    }
    if (question.multiple) {
      commitAndAdvance();
      return;
    }
    state.selected.clear();
    state.custom = undefined;
    state.selected.add(row.option.label);
    commitAndAdvance();
  }

  function questionPage(
    index: number,
    inner: number,
    editing: boolean = states[index].editing,
  ): AskPageBody {
    const q = questions[index];
    const state = states[index];
    const rows = rowsOf(q);
    const lines: string[] = [];
    const spans: AskRowSpan[] = [];
    addWrapped(lines, theme.fg("text", q.question), inner);
    lines.push("");
    for (let i = 0; i < rows.length; i++) {
      const from = lines.length;
      const row = rows[i];
      const focused = i === state.cursor;
      const checked =
        row.kind === "option" && state.selected.has(row.option.label);
      const marker = q.multiple
        ? checked
          ? CHECK_ON
          : CHECK_OFF
        : checked
          ? RADIO_ON
          : RADIO_OFF;
      const caret = focused ? theme.fg("accent", ">") : " ";
      const label =
        row.kind === "option"
          ? row.option.label + (q.recommended === i ? RECOMMENDED_SUFFIX : "")
          : FREEFORM_LABEL + (editing ? " [edit]" : "");
      addPrefixed(
        lines,
        `${caret} ${marker} `,
        theme.fg(focused ? "accent" : checked ? "success" : "text", label),
        inner,
      );
      if (row.kind === "option" && row.option.description !== undefined) {
        addPrefixed(
          lines,
          "      ",
          theme.fg("muted", row.option.description),
          inner,
        );
      }
      spans.push({ from, to: lines.length - 1 });
    }
    if (editing) {
      lines.push("");
      addPrefixed(lines, " ", theme.fg("muted", "Your answer:"), inner);
      for (const line of editor.render(Math.max(1, inner - 2))) {
        lines.push(` ${line}`);
      }
    }
    return { lines, spans };
  }

  function submitPage(inner: number): AskPageBody {
    const lines: string[] = [];
    const heading = theme.bold
      ? theme.fg("toolTitle", theme.bold("Review"))
      : theme.fg("toolTitle", "Review");
    addWrapped(lines, heading, inner);
    lines.push("");
    for (let i = 0; i < questions.length; i++) {
      const answer = answerOf(i);
      const head = theme.fg("muted", `Q${i + 1}: `);
      let body: string;
      if (answer === undefined) {
        body = theme.fg("warning", "declined");
      } else if (answer.status === "answered") {
        body = theme.fg(
          "text",
          `${answer.wasCustom ? "(wrote) " : ""}${toOneLine(answer.answer.join(", "))}`,
        );
      } else {
        body = theme.fg("dim", answer.status);
      }
      addPrefixed(lines, " ", `${head}${body}`, inner);
    }
    lines.push("");
    const missing = unansweredCount();
    addWrapped(
      lines,
      missing > 0
        ? theme.fg(
            "warning",
            `${missing} question(s) unanswered — Enter still submits.`,
          )
        : theme.fg("success", "All answered — press Enter to submit."),
      inner,
    );
    return { lines, spans: [] };
  }

  function chipsLine(inner: number): string {
    const parts: string[] = [];
    for (let i = 0; i < questions.length; i++) {
      const answered = answerOf(i) !== undefined;
      const raw = ` Q${i + 1} ${answered ? "●" : "○"} `;
      const text = i === active ? `[${raw}]` : raw;
      if (i === active) parts.push(theme.fg("accent", text));
      else if (answered) parts.push(theme.fg("success", text));
      else parts.push(theme.fg("muted", text));
    }
    const missing = unansweredCount();
    const raw = ` Submit ${missing === 0 ? "✓" : "?"} `;
    const text = isSubmitPage() ? `[${raw}]` : raw;
    if (isSubmitPage()) parts.push(theme.fg("accent", text));
    else if (missing === 0) parts.push(theme.fg("success", text));
    else parts.push(theme.fg("warning", text));
    return fitColumns(parts.join(""), inner);
  }

  function footerLine(inner: number, clipped: string): string {
    const state = activeState();
    let hint: string;
    if (state.editing) {
      hint = "Enter submit · Esc back to the list";
    } else if (isSubmitPage()) {
      hint = "Tab/←→ switch question · Enter submit · Esc cancel";
    } else if (questions[active].multiple) {
      hint = "Space toggle · Enter confirm · Tab/←→ switch · Esc decline";
    } else {
      hint = "↑↓ move · Enter select · Tab switch · Esc decline";
    }
    return fitColumns(`${theme.fg("dim", hint)}${clipped}`, inner);
  }

  function chromeRows(): number {
    return multi ? 4 : 3;
  }

  function bodyRows(): number {
    return Math.max(
      MIN_BODY_ROWS,
      (panelRows ?? MIN_PANEL_ROWS) - chromeRows(),
    );
  }

  function topBorder(width: number): string {
    const head = `╭─ ${titleText()} `;
    const rest = Math.max(0, width - visibleWidth(head) - 1);
    return theme.fg("border", `${head}${"─".repeat(rest)}╮`);
  }

  function bottomBorder(width: number): string {
    return theme.fg("border", `╰${"─".repeat(Math.max(0, width - 2))}╯`);
  }

  function borderRow(content: string, width: number): string {
    const bar = theme.fg("border", "│");
    return `${bar} ${fitColumns(content, Math.max(0, width - 4))} ${bar}`;
  }

  function ensureHeight(width: number): void {
    if (panelRows !== undefined) return;
    const inner = Math.max(1, width - 4);
    let natural = 1;
    for (let i = 0; i < questions.length; i++) {
      const page = questionPage(i, inner, questions[i].allowFreeform);
      natural = Math.max(natural, page.lines.length);
    }
    if (multi) natural = Math.max(natural, submitPage(inner).lines.length);
    const termRows = tui.terminal?.rows ?? DEFAULT_TERM_ROWS;
    const cap = Math.max(
      MIN_PANEL_ROWS,
      Math.floor(termRows * MAX_HEIGHT_FRACTION),
    );
    panelRows = Math.max(
      chromeRows() + MIN_BODY_ROWS,
      Math.min(natural + chromeRows(), cap),
    );
  }

  function windowBody(body: AskPageBody): string[] {
    const rows = bodyRows();
    const state = activeState();
    if (body.lines.length <= rows) {
      state.scroll = 0;
      return [...body.lines];
    }
    if (state.editing) {
      state.scroll = body.lines.length - rows;
      return body.lines.slice(state.scroll, state.scroll + rows);
    }
    const span = body.spans[state.cursor];
    if (!state.manual && span !== undefined) {
      if (span.from < state.scroll) state.scroll = span.from;
      else if (span.to > state.scroll + rows - 1) {
        state.scroll = span.to - rows + 1;
      }
    }
    state.scroll = Math.max(
      0,
      Math.min(state.scroll, body.lines.length - rows),
    );
    return body.lines.slice(state.scroll, state.scroll + rows);
  }

  function clipIndicator(body: AskPageBody): string {
    const rows = bodyRows();
    if (body.lines.length <= rows) return "";
    const state = activeState();
    const top = state.scroll > 0;
    const bottom = state.scroll + rows < body.lines.length;
    if (top && bottom) return " ↕";
    if (top) return " ↑";
    return " ↓";
  }

  function render(width: number): string[] {
    if (cachedLines !== undefined) return cachedLines;
    const w = Math.max(MIN_BOX_WIDTH, Math.floor(width));
    ensureHeight(w);
    const inner = Math.max(1, w - 4);
    const body: AskPageBody = isSubmitPage()
      ? submitPage(inner)
      : questionPage(active, inner);
    const windowed = windowBody(body);
    const clipped = clipIndicator(body);
    const out: string[] = [topBorder(w)];
    if (multi) out.push(borderRow(chipsLine(inner), w));
    for (const line of windowed) out.push(borderRow(line, w));
    for (let i = windowed.length; i < bodyRows(); i++) {
      out.push(borderRow("", w));
    }
    out.push(borderRow(footerLine(inner, clipped), w));
    out.push(bottomBorder(w));
    cachedLines = out;
    return out;
  }

  startTimer();

  const component: AskDialogComponent = {
    render,
    handleInput,
    invalidate: () => {
      cachedLines = undefined;
      editor.invalidate();
    },
    dispose: () => {
      closed = true;
      stopTimer();
    },
    get focused() {
      return editor.focused;
    },
    set focused(value: boolean) {
      editor.focused = value;
    },
  };

  return {
    component,
    abort: () => finish("abort"),
  };
}
