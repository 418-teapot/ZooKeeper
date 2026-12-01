import { normalizePhases } from "./normalize.js";
import type { TodoEntry, TodoInitPhase, TodoItem, TodoPhase } from "./types.js";
import { clonePhases } from "./types.js";

/** Resulting phases plus the errors that blocked the change. */
export interface ApplyResult {
  phases: TodoPhase[];
  errors: string[];
}

const DEFAULT_INIT_PHASE = "Todos";

const TASK_ID_PATTERN = /^task-\d+$/i;

/** All-or-nothing: on any error it returns the input state unchanged. */
export function applyEntries(
  state: readonly TodoPhase[],
  entries: readonly TodoEntry[],
): ApplyResult {
  const work = clonePhases(state);
  const errors: string[] = [];

  for (const entry of entries) {
    applyEntry(work, entry, errors);
  }

  if (errors.length > 0) {
    return { phases: clonePhases(state), errors };
  }

  normalizePhases(work);
  return { phases: work, errors: [] };
}

function applyEntry(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  switch (entry.op) {
    case "init":
      applyInit(phases, entry, errors);
      break;
    case "start":
      applyStart(phases, entry, errors);
      break;
    case "done":
      applyDoneDrop(phases, entry, errors, "completed");
      break;
    case "drop":
      applyDoneDrop(phases, entry, errors, "abandoned");
      break;
    case "rm":
      applyRm(phases, entry, errors);
      break;
    case "block":
      applyBlock(phases, entry, errors);
      break;
    case "unblock":
      applyUnblock(phases, entry, errors);
      break;
    case "append":
      applyAppend(phases, entry, errors);
      break;
    case "view":
      break;
    default:
      errors.push(`Unknown operation "${entry.op}"`);
      break;
  }
}

function findTaskByContent(
  phases: readonly TodoPhase[],
  content: string,
): { task: TodoItem; phase: TodoPhase } | undefined {
  for (const phase of phases) {
    const task = phase.tasks.find((candidate) => candidate.content === content);
    if (task) return { task, phase };
  }
  return undefined;
}

function taskNotFoundError(
  phases: readonly TodoPhase[],
  content: string,
): string {
  if (TASK_ID_PATTERN.test(content)) {
    return `Task "${content}" not found. Tasks are addressed by their exact content text, not by IDs — pass the task's full content from the previous result.`;
  }
  const total = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
  const hint =
    total === 0
      ? " (todo list is empty — was it replaced or not yet created?)"
      : "";
  return `Task "${content}" not found${hint}`;
}

function hasTargetField(entry: TodoEntry): boolean {
  return entry.task !== undefined || entry.phase !== undefined;
}

function resolveTargets(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
  allowDefault: boolean,
): TodoItem[] | null {
  const { task, phase } = entry;
  const provided = [task !== undefined, phase !== undefined].filter(
    Boolean,
  ).length;

  if (provided > 1) {
    errors.push('Ambiguous target: provide only one of "task" or "phase"');
    return null;
  }

  if (task !== undefined) {
    const hit = findTaskByContent(phases, task);
    if (!hit) {
      errors.push(taskNotFoundError(phases, task));
      return null;
    }
    return [hit.task];
  }

  if (phase !== undefined) {
    const named = phases.find((candidate) => candidate.name === phase);
    if (!named) {
      errors.push(`Phase "${phase}" not found`);
      return null;
    }
    return [...named.tasks];
  }

  if (allowDefault) return phases.flatMap((candidate) => candidate.tasks);
  return null;
}

function resolveInitList(entry: TodoEntry): TodoInitPhase[] | undefined {
  if (entry.list !== undefined) return entry.list;
  if (Array.isArray(entry.tasks) && entry.tasks.length > 0) {
    return [{ phase: entry.phase ?? DEFAULT_INIT_PHASE, tasks: entry.tasks }];
  }
  return undefined;
}

function applyInit(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  const list = resolveInitList(entry);
  if (!list) {
    errors.push("Missing list for init operation");
    return;
  }

  const seenPhases = new Set<string>();
  const seenTasks = new Set<string>();
  let invalid = false;
  for (const listEntry of list) {
    const phaseName =
      typeof listEntry.phase === "string" ? listEntry.phase : undefined;
    const tasks = Array.isArray(listEntry.tasks) ? listEntry.tasks : undefined;
    if (phaseName === undefined || tasks === undefined) {
      errors.push(
        "Malformed init list entry: expected { phase: string, tasks: string[] }",
      );
      invalid = true;
      continue;
    }
    if (tasks.some((content) => typeof content !== "string")) {
      errors.push(`Phase "${phaseName}" contains non-string tasks`);
      invalid = true;
      continue;
    }
    if (tasks.length === 0) {
      errors.push(`Phase "${phaseName}" contains no tasks`);
      invalid = true;
    }
    if (seenPhases.has(phaseName)) {
      errors.push(`Duplicate phase "${phaseName}" in init list`);
      invalid = true;
    }
    seenPhases.add(phaseName);
    for (const content of tasks) {
      if (seenTasks.has(content)) {
        errors.push(`Duplicate task "${content}" in init list`);
        invalid = true;
      }
      seenTasks.add(content);
    }
  }
  if (invalid) return;

  const replacement = list.map((listEntry) => ({
    name: listEntry.phase,
    tasks: listEntry.tasks.map<TodoItem>((content) => ({
      content,
      status: "pending",
    })),
  }));
  phases.splice(0, phases.length, ...replacement);
}

function applyStart(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  if (entry.task === undefined) {
    errors.push("Missing task content");
    return;
  }
  const hit = findTaskByContent(phases, entry.task);
  if (!hit) {
    errors.push(taskNotFoundError(phases, entry.task));
    return;
  }
  if (hit.task.status === "completed" || hit.task.status === "abandoned") {
    errors.push(
      `Cannot start "${hit.task.content}": the task is completed or abandoned`,
    );
    return;
  }
  if (hit.task.status === "blocked") {
    errors.push(
      `Cannot start "${hit.task.content}": the task is blocked — unblock it first`,
    );
    return;
  }

  for (const phase of phases) {
    for (const candidate of phase.tasks) {
      if (candidate.status === "in_progress" && candidate !== hit.task) {
        candidate.status = "pending";
      }
    }
  }
  hit.task.status = "in_progress";
}

function applyDoneDrop(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
  status: "completed" | "abandoned",
): void {
  const targets = resolveTargets(phases, entry, errors, true);
  if (!targets) return;
  for (const task of targets) {
    task.status = status;
  }
}

function applyRm(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  const targets = resolveTargets(phases, entry, errors, true);
  if (!targets) return;
  const doomed = new Set(targets);
  for (const phase of phases) {
    phase.tasks = phase.tasks.filter((task) => !doomed.has(task));
  }
}

function applyBlock(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  if (!hasTargetField(entry)) {
    errors.push("block requires a task or phase target");
    return;
  }
  const targets = resolveTargets(phases, entry, errors, false);
  if (!targets) return;

  const reason =
    entry.reason === undefined ? "" : entry.reason.replace(/\s+/g, " ").trim();
  if (reason === "") {
    errors.push("Missing reason for block operation");
    return;
  }

  for (const task of targets) {
    if (
      task.status === "pending" ||
      task.status === "in_progress" ||
      task.status === "blocked"
    ) {
      task.status = "blocked";
      task.blocker = reason;
    }
  }
}

function applyUnblock(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  if (!hasTargetField(entry)) {
    errors.push("unblock requires a task or phase target");
    return;
  }
  const targets = resolveTargets(phases, entry, errors, false);
  if (!targets) return;
  for (const task of targets) {
    if (task.status === "blocked") {
      task.status = "pending";
      task.blocker = undefined;
    }
  }
}

function applyAppend(
  phases: TodoPhase[],
  entry: TodoEntry,
  errors: string[],
): void {
  if (!entry.phase) {
    errors.push("Missing phase name for append operation");
    return;
  }
  if (!Array.isArray(entry.tasks) || entry.tasks.length === 0) {
    errors.push("Missing tasks for append operation");
    return;
  }
  if (entry.tasks.some((content) => typeof content !== "string")) {
    errors.push(
      "Malformed tasks for append operation: expected an array of strings",
    );
    return;
  }

  const seen = new Set<string>();
  let hasDuplicate = false;
  for (const content of entry.tasks) {
    if (seen.has(content) || findTaskByContent(phases, content)) {
      errors.push(`Task "${content}" already exists`);
      hasDuplicate = true;
    }
    seen.add(content);
  }
  if (hasDuplicate) return;

  let phase = phases.find((candidate) => candidate.name === entry.phase);
  if (!phase) {
    phase = { name: entry.phase, tasks: [] };
    phases.push(phase);
  }
  for (const content of entry.tasks) {
    phase.tasks.push({ content, status: "pending" });
  }
}
