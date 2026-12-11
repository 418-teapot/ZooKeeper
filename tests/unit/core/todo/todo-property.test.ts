import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEntries } from "../../../../src/core/todo/apply.js";
import type {
  TodoEntry,
  TodoInitPhase,
  TodoPhase,
} from "../../../../src/core/todo/types.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POOL = Array.from({ length: 16 }, (_, i) => `t${i}`);

const PHASES = ["P1", "P2"];

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function shuffle<T>(rand: () => number, items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function stateContents(state: readonly TodoPhase[]): string[] {
  return state.flatMap((phase) => phase.tasks.map((task) => task.content));
}

function hasTasks(state: readonly TodoPhase[]): boolean {
  return state.some((phase) => phase.tasks.length > 0);
}

const OPS: ReadonlyArray<[TodoEntry["op"], number]> = [
  ["done", 0.22],
  ["start", 0.18],
  ["block", 0.16],
  ["drop", 0.12],
  ["rm", 0.1],
  ["unblock", 0.08],
  ["append", 0.08],
  ["view", 0.06],
];

function opEntry(
  rand: () => number,
  state: TodoPhase[],
  retired: ReadonlySet<string>,
): TodoEntry {
  let roll = rand();
  let op: TodoEntry["op"] = "done";
  for (const [candidate, weight] of OPS) {
    if (roll < weight) {
      op = candidate;
      break;
    }
    roll -= weight;
  }

  if (op === "append") return appendEntry(rand, state, retired);
  if (op === "view") return { op: "view" };
  if (op === "rm" && rand() < 0.15) return { op: "rm" };

  const content = targetContent(rand, state);

  if (op === "block") {
    const reason =
      rand() < 0.2
        ? undefined
        : pick(rand, ["waiting", "review", "  gate\n hold  "]);
    return { op, task: content, reason };
  }
  if (
    (op === "done" || op === "rm" || op === "drop") &&
    rand() < 0.25 &&
    state.length > 0
  ) {
    return { op, phase: pick(rand, state).name };
  }
  return { op, task: content };
}

function targetContent(rand: () => number, state: TodoPhase[]): string {
  const existing = state.flatMap((phase) => phase.tasks);
  const open = existing.filter(
    (task) =>
      task.status === "pending" ||
      task.status === "in_progress" ||
      task.status === "blocked",
  );
  const roll = rand();
  if (open.length > 0 && roll < 0.45) return pick(rand, open).content;
  if (existing.length > 0 && roll < 0.65) return pick(rand, existing).content;
  if (roll < 0.85) return pick(rand, POOL);
  return `task-${1 + Math.floor(rand() * 5)}`;
}

function appendEntry(
  rand: () => number,
  state: TodoPhase[],
  retired: ReadonlySet<string>,
): TodoEntry {
  const used = new Set(stateContents(state));
  const candidates = POOL.filter(
    (content) => !used.has(content) && !retired.has(content),
  );
  if (candidates.length === 0) return initEntry(rand);
  if (rand() < 0.1) {
    const variant = rand();
    if (variant < 0.5) {
      return {
        op: "append",
        phase: pick(rand, PHASES),
        tasks: 42 as unknown as string[],
      };
    }
    return {
      op: "append",
      phase: pick(rand, PHASES),
      tasks: ["x", 7] as unknown as string[],
    };
  }
  const tasks = shuffle(rand, candidates).slice(0, 1 + Math.floor(rand() * 3));
  return { op: "append", phase: pick(rand, PHASES), tasks };
}

function initEntry(rand: () => number): TodoEntry {
  const roll = rand();
  if (roll < 0.7) {
    const used = new Set<string>();
    const phaseNames = shuffle(rand, PHASES).slice(
      0,
      1 + Math.floor(rand() * 2),
    );
    const phases = phaseNames.map((name) => {
      const tasks = shuffle(rand, POOL)
        .filter((content) => !used.has(content))
        .slice(0, 2 + Math.floor(rand() * 3));
      for (const content of tasks) used.add(content);
      return { phase: name, tasks };
    });
    if (roll < 0.45) return { op: "init", list: phases };
    const flat = phases.flatMap((entry) => entry.tasks);
    return { op: "init", tasks: flat, phase: phases[0]?.phase };
  }
  const variant = rand();
  if (variant < 0.2) return { op: "init", tasks: ["x", "x"] };
  if (variant < 0.35) {
    return {
      op: "init",
      list: [
        { phase: "S", tasks: ["a"] },
        { phase: "S", tasks: ["b"] },
      ],
    };
  }
  if (variant < 0.5) return { op: "init" };
  if (variant < 0.6) {
    return { op: "init", list: [{ phase: "M" } as unknown as TodoInitPhase] };
  }
  if (variant < 0.7) {
    return {
      op: "init",
      list: [{ phase: 7, tasks: [] } as unknown as TodoInitPhase],
    };
  }
  if (variant < 0.8) {
    return {
      op: "init",
      list: [{ phase: "M", tasks: 42 } as unknown as TodoInitPhase],
    };
  }
  if (variant < 0.9) {
    return {
      op: "init",
      list: [{ phase: "M", tasks: ["x", 7] } as unknown as TodoInitPhase],
    };
  }
  return { op: "init", list: [{ phase: "M", tasks: ["x", "x"] }] };
}

function generateBatch(
  rand: () => number,
  state: TodoPhase[],
  retired: ReadonlySet<string>,
): TodoEntry[] {
  if (!hasTasks(state)) {
    return [rand() < 0.5 ? initEntry(rand) : appendEntry(rand, state, retired)];
  }
  const count = rand() < 0.5 ? 1 : 1 + Math.floor(rand() * 3);
  return Array.from({ length: count }, () => opEntry(rand, state, retired));
}

function assertInvariants(
  state: readonly TodoPhase[],
  retired: ReadonlySet<string>,
  step: number,
): void {
  const tasks = state.flatMap((phase) => phase.tasks);
  const seen = new Set<string>();
  let inProgress = 0;
  let pending = 0;

  for (const task of tasks) {
    assert.ok(
      !seen.has(task.content),
      `duplicate content "${task.content}" at step ${step}`,
    );
    seen.add(task.content);

    if (retired.has(task.content)) {
      assert.ok(
        task.status === "completed" || task.status === "abandoned",
        `closed task "${task.content}" resurrected at step ${step}`,
      );
    }
    if (task.status === "blocked") {
      assert.ok(
        typeof task.blocker === "string" && task.blocker.length > 0,
        `blocked task "${task.content}" without a reason at step ${step}`,
      );
      assert.ok(
        !/\s{2,}/.test(task.blocker) && task.blocker === task.blocker.trim(),
        `blocker of "${task.content}" not whitespace-collapsed at step ${step}`,
      );
    }
    if (task.status === "in_progress") inProgress += 1;
    if (task.status === "pending") pending += 1;
  }

  assert.ok(inProgress <= 1, `multiple in_progress at step ${step}`);
  if (pending > 0) {
    assert.equal(
      inProgress,
      1,
      `pending tasks without an in_progress at step ${step}`,
    );
  }
}

describe("todo property-based invariants", () => {
  it("hold across 400 random batches (fixed seed 0xc0ffee)", () => {
    const rand = mulberry32(0xc0ffee);
    let state: TodoPhase[] = [];
    const retired = new Set<string>();

    for (let step = 0; step < 400; step++) {
      const batch = generateBatch(rand, state, retired);
      const preJson = JSON.stringify(state);
      const hadInit = batch.some((entry) => entry.op === "init");
      const result = applyEntries(state, batch);

      if (result.errors.length > 0) {
        assert.equal(
          JSON.stringify(result.phases),
          preJson,
          `state changed despite batch errors at step ${step}`,
        );
      } else {
        if (hadInit) {
          retired.clear();
        }
        for (const task of result.phases.flatMap((phase) => phase.tasks)) {
          if (task.status === "completed" || task.status === "abandoned") {
            retired.add(task.content);
          }
        }
        state = result.phases;
      }

      assertInvariants(state, retired, step);
    }
  });
});
