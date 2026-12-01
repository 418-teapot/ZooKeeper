import { createRunLog, type RunLog } from "./run-log.js";

/** Lifecycle state of a tracked run; all but `running` are terminal. */
export type RunStatus = "running" | "done" | "error" | "aborted";

/** Frozen view of one run at read time. */
export interface RunSnapshot {
  readonly id: string;
  readonly agent: string;
  readonly parentSession: string;
  readonly status: RunStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly label?: string;
  readonly childSession?: string;
  readonly currentTool?: string;
  readonly tokens?: number;
  readonly model?: string;
  readonly error?: string;
  readonly sessionPath?: string;
  readonly log: RunLog;
}

/** Identity and log of a run created by `start`. */
export interface RunHandle {
  readonly id: string;
  readonly log: RunLog;
}

type MutableRun = { -readonly [K in keyof RunSnapshot]: RunSnapshot[K] };

interface RunTable {
  readonly runs: Map<string, MutableRun>;
  readonly listeners: Set<RunChangeListener>;
  readonly owners: Map<string, RunScope>;
}

/** Fields needed to register a run; a known id keeps the existing run. */
export interface StartRunInput {
  id: string;
  agent: string;
  parentSession: string;
  label?: string;
  startedAt?: number;
  childSession?: string;
  sessionPath?: string;
}

/** Progress fields to merge; `null` clears the current tool. */
export interface UpdateRunPatch {
  label?: string;
  currentTool?: string | null;
  tokens?: number;
  model?: string;
  childSession?: string;
  sessionPath?: string;
}

/** Final progress fields plus a terminal status. */
export interface FinishRunInput extends UpdateRunPatch {
  status: "done" | "error" | "aborted";
  endedAt?: number;
  error?: string;
}

/** Borrowed record that repopulates a run from history. */
export interface RestoreRunInput extends UpdateRunPatch {
  id: string;
  agent: string;
  parentSession: string;
  status: "done" | "error" | "aborted";
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

/** Run counts per status, including nested child sessions. */
export interface RunSummary {
  running: number;
  done: number;
  failed: number;
  aborted: number;
}

/** Visible rows plus the counts hidden on each side. */
export interface WindowSlice {
  rows: RunSnapshot[];
  hiddenAbove: number;
  hiddenBelow: number;
  selectedIndex: number;
}

function snapshot(run: MutableRun): RunSnapshot {
  return Object.freeze({ ...run });
}

/** Notification sent after any run field changes. */
export interface RunChange {
  runId: string;
  parentSession: string;
}

type RunChangeListener = (change: RunChange) => void;

/** Statuses that accept no further updates. */
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set([
  "done",
  "error",
  "aborted",
]);

/** In-memory run table shared by session scopes. */
export class RunRegistry {
  protected readonly table: RunTable;

  constructor(table: RunTable) {
    this.table = table;
  }

  createScope(): RunScope {
    return new RunScope(this.table);
  }

  subscribe(listener: RunChangeListener): () => void {
    this.table.listeners.add(listener);
    return () => {
      this.table.listeners.delete(listener);
    };
  }

  private notify(run: MutableRun): void {
    const change: RunChange = {
      runId: run.id,
      parentSession: run.parentSession,
    };
    for (const listener of this.table.listeners) listener(change);
  }

  start(input: StartRunInput): RunHandle {
    return this.register(input);
  }

  protected register(input: StartRunInput, owner?: RunScope): RunHandle {
    const existing = this.table.runs.get(input.id);
    if (existing !== undefined) {
      return { id: existing.id, log: existing.log };
    }
    const run: MutableRun = {
      id: input.id,
      agent: input.agent,
      parentSession: input.parentSession,
      status: "running",
      startedAt: input.startedAt ?? Date.now(),
      log: createRunLog(),
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.childSession !== undefined
        ? { childSession: input.childSession }
        : {}),
      ...(input.sessionPath !== undefined
        ? { sessionPath: input.sessionPath }
        : {}),
    };
    run.log.onFact(() => {
      this.notify(run);
    });
    this.table.runs.set(input.id, run);
    if (owner !== undefined) this.table.owners.set(input.id, owner);
    this.notify(run);
    return { id: run.id, log: run.log };
  }

  update(id: string, patch: UpdateRunPatch): void {
    const run = this.table.runs.get(id);
    if (run === undefined || TERMINAL_STATUSES.has(run.status)) return;
    if (!applyProgress(run, patch)) return;
    this.notify(run);
  }

  finish(id: string, input: FinishRunInput): void {
    const run = this.table.runs.get(id);
    if (run === undefined || TERMINAL_STATUSES.has(run.status)) return;
    applyProgress(run, input);
    run.status = input.status;
    run.endedAt = input.endedAt ?? Date.now();
    if (input.error !== undefined) run.error = input.error;
    this.table.owners.delete(id);
    run.log = createRunLog();
    this.notify(run);
  }

  restore(input: RestoreRunInput): boolean {
    if (this.table.runs.has(input.id)) return false;
    const run: MutableRun = {
      id: input.id,
      agent: input.agent,
      parentSession: input.parentSession,
      status: input.status,
      startedAt: input.startedAt ?? Date.now(),
      endedAt: input.endedAt ?? Date.now(),
      log: createRunLog(),
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.currentTool !== undefined && input.currentTool !== null
        ? { currentTool: input.currentTool }
        : {}),
      ...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.childSession !== undefined
        ? { childSession: input.childSession }
        : {}),
      ...(input.sessionPath !== undefined
        ? { sessionPath: input.sessionPath }
        : {}),
    };
    this.table.runs.set(input.id, run);
    this.notify(run);
    return true;
  }

  get(id: string): RunSnapshot | undefined {
    const run = this.table.runs.get(id);
    return run === undefined ? undefined : snapshot(run);
  }

  topLevel(parentSession: string): RunSnapshot[] {
    return [...this.table.runs.values()]
      .filter((run) => run.parentSession === parentSession)
      .sort(byStartedAt)
      .map(snapshot);
  }

  childrenOf(runId: string): RunSnapshot[] {
    const parent = this.table.runs.get(runId);
    if (parent === undefined || parent.childSession === undefined) return [];
    return [...this.table.runs.values()]
      .filter((run) => run.parentSession === parent.childSession)
      .sort(byStartedAt)
      .map(snapshot);
  }

  childrenIndex(roots: readonly RunSnapshot[]): Map<string, RunSnapshot[]> {
    const index = new Map<string, RunSnapshot[]>();
    const placed = new Set<string>(roots.map((root) => root.id));
    const walk = (run: RunSnapshot): void => {
      const children = this.childrenOf(run.id).filter(
        (child) => !placed.has(child.id),
      );
      if (children.length === 0) return;
      index.set(run.id, children);
      for (const child of children) {
        placed.add(child.id);
        walk(child);
      }
    };
    for (const root of roots) walk(root);
    return index;
  }

  findByChildSession(childSession: string): RunSnapshot | undefined {
    for (const run of this.table.runs.values()) {
      if (run.childSession === childSession) return snapshot(run);
    }
    return undefined;
  }

  summary(parentSession: string): RunSummary {
    let running = 0;
    let done = 0;
    let failed = 0;
    let aborted = 0;
    const tally = (run: MutableRun): void => {
      if (run.status === "running") running += 1;
      else if (run.status === "done") done += 1;
      else if (run.status === "aborted") aborted += 1;
      else failed += 1;
    };
    const runsByParent = new Map<string, MutableRun[]>();
    for (const run of this.table.runs.values()) {
      const siblings = runsByParent.get(run.parentSession);
      if (siblings === undefined) runsByParent.set(run.parentSession, [run]);
      else siblings.push(run);
    }
    const counted = new Set<string>();
    const stack: string[] = [parentSession];
    while (stack.length > 0) {
      const session = stack.pop();
      if (session === undefined) break;
      for (const run of runsByParent.get(session) ?? []) {
        if (counted.has(run.id)) continue;
        counted.add(run.id);
        tally(run);
        if (run.childSession !== undefined) stack.push(run.childSession);
      }
    }
    return { running, done, failed, aborted };
  }
}

/** Registry whose `dispose` aborts every run it started. */
export class RunScope extends RunRegistry {
  private disposed = false;

  override start(input: StartRunInput): RunHandle {
    if (this.disposed) {
      throw new Error(`运行作用域已停止，无法启动运行 "${input.id}"。`);
    }
    return this.register(input, this);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const failures: unknown[] = [];
    for (const [id, owner] of [...this.table.owners]) {
      if (owner !== this) continue;
      try {
        this.finish(id, { status: "aborted" });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 0) return;
    if (failures.length === 1) throw failures[0];
    throw new AggregateError(
      failures,
      `运行作用域释放失败，共 ${failures.length} 项失败。`,
    );
  }
}

/** Create an empty run table that no scope owns. */
export function createRunRegistry(): RunRegistry {
  return new RunRegistry({
    runs: new Map(),
    listeners: new Set(),
    owners: new Map(),
  });
}

function applyProgress(run: MutableRun, patch: UpdateRunPatch): boolean {
  let changed = false;
  if (patch.currentTool !== undefined) {
    if (patch.currentTool === null) {
      if (run.currentTool !== undefined) {
        delete run.currentTool;
        changed = true;
      }
    } else if (run.currentTool !== patch.currentTool) {
      run.currentTool = patch.currentTool;
      changed = true;
    }
  }
  if (patch.tokens !== undefined && run.tokens !== patch.tokens) {
    run.tokens = patch.tokens;
    changed = true;
  }
  if (patch.label !== undefined && run.label !== patch.label) {
    run.label = patch.label;
    changed = true;
  }
  if (patch.model !== undefined && run.model !== patch.model) {
    run.model = patch.model;
    changed = true;
  }
  if (
    patch.childSession !== undefined &&
    run.childSession !== patch.childSession
  ) {
    run.childSession = patch.childSession;
    changed = true;
  }
  if (
    patch.sessionPath !== undefined &&
    run.sessionPath !== patch.sessionPath
  ) {
    run.sessionPath = patch.sessionPath;
    changed = true;
  }
  return changed;
}

function byStartedAt(a: RunSnapshot, b: RunSnapshot): number {
  if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Select rows that fit `maxRows`, keeping the selected run visible. */
export function windowRuns(
  entries: RunSnapshot[],
  selectedId: string | undefined,
  maxRows: number,
  rowsOf?: (run: RunSnapshot) => number,
): WindowSlice {
  const n = entries.length;
  if (n === 0) {
    return { rows: [], hiddenAbove: 0, hiddenBelow: 0, selectedIndex: -1 };
  }
  const cap = Math.max(1, Math.floor(maxRows));
  const cost = (run: RunSnapshot): number => {
    if (rowsOf === undefined) return 1;
    const rows = Math.floor(rowsOf(run));
    return Number.isFinite(rows) && rows >= 1 ? rows : 1;
  };
  let bottomStart = n;
  let bottomRows = 0;
  while (bottomStart > 0) {
    const next = cost(entries[bottomStart - 1]);
    if (bottomRows + next > cap) break;
    bottomStart -= 1;
    bottomRows += next;
  }
  if (bottomStart === n) bottomStart = n - 1;
  if (selectedId === undefined) {
    return {
      rows: entries.slice(bottomStart),
      hiddenAbove: bottomStart,
      hiddenBelow: 0,
      selectedIndex: -1,
    };
  }
  const sel = entries.findIndex((run) => run.id === selectedId);
  if (sel === -1) {
    return {
      rows: entries.slice(bottomStart),
      hiddenAbove: bottomStart,
      hiddenBelow: 0,
      selectedIndex: -1,
    };
  }
  const start = Math.min(sel, bottomStart);
  let end = start;
  let rows = 0;
  while (end < n) {
    const next = cost(entries[end]);
    if (end > start && rows + next > cap) break;
    rows += next;
    end += 1;
  }
  if (end <= sel) end = sel + 1;
  return {
    rows: entries.slice(start, end),
    hiddenAbove: start,
    hiddenBelow: n - end,
    selectedIndex: sel - start,
  };
}
