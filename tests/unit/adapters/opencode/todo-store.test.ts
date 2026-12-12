import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  createOpenCodeTodoSource,
  createOpenCodeTodoStore,
  type OpenCodeStorage,
} from "../../../../src/adapters/opencode/todo-store.js";
import type { TodoPhase } from "../../../../src/core/todo/types.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

function memoryStorage(
  initial: Record<string, unknown> = {},
): OpenCodeStorage & { data: Map<string, unknown>; gets: string[] } {
  const data = new Map<string, unknown>(Object.entries(initial));
  const gets: string[] = [];
  return {
    data,
    gets,
    async get(key: string) {
      gets.push(key);
      return data.get(key);
    },
    async set(key: string, value: unknown) {
      data.set(key, structuredClone(value));
    },
    async remove(key: string) {
      data.delete(key);
    },
  };
}

const SAMPLE_PHASES: TodoPhase[] = [
  {
    name: "Phase 1",
    tasks: [
      { content: "Task A", status: "in_progress" },
      { content: "Task B", status: "blocked", blocker: "waiting on API" },
    ],
  },
];

describe("createOpenCodeTodoStore", () => {
  it("persists set() snapshots under todo/<sessionId> and restores on a cold store", async () => {
    const storage = memoryStorage();
    const store1 = createOpenCodeTodoStore(storage);

    store1.set("ses-1", SAMPLE_PHASES);
    assert.deepEqual(await store1.get("ses-1"), SAMPLE_PHASES);
    await store1.flush();

    assert.equal(storage.data.has("todo/ses-1"), true);

    const store2 = createOpenCodeTodoStore(storage);
    assert.deepEqual(await store2.get("ses-1"), SAMPLE_PHASES);
    assert.deepEqual(storage.gets, ["todo/ses-1"]);
  });

  it("caches restored state until invalidate() is called", async () => {
    const storage = memoryStorage({
      "todo/ses-1": { op: "init", phases: SAMPLE_PHASES },
    });
    const store = createOpenCodeTodoStore(storage);

    const first = await store.get("ses-1");
    first[0].tasks[0].content = "mutated-copy";
    const second = await store.get("ses-1");

    assert.equal(second[0].tasks[0].content, "Task A");
    assert.equal(storage.gets.length, 1);

    storage.data.set("todo/ses-1", {
      op: "init",
      phases: [
        { name: "Phase 2", tasks: [{ content: "Fresh", status: "pending" }] },
      ],
    });
    store.invalidate("ses-1");
    const afterInvalidate = await store.get("ses-1");
    assert.equal(afterInvalidate[0].name, "Phase 2");
    assert.equal(storage.gets.length, 2);
  });

  it("returns [] when storage has no entry, corrupt data, or get() rejects", async () => {
    const emptyStore = createOpenCodeTodoStore(memoryStorage());
    assert.deepEqual(await emptyStore.get("missing"), []);

    const corruptStore = createOpenCodeTodoStore(
      memoryStorage({ "todo/bad": { invalid: true } }),
    );
    assert.deepEqual(await corruptStore.get("bad"), []);

    const failingStore = createOpenCodeTodoStore({
      async get() {
        throw new Error("storage read failed");
      },
      async set() {},
      async remove() {},
    });
    assert.deepEqual(await failingStore.get("ses-err"), []);
    const warns = _getBufferForTesting().filter(
      (entry) => entry.level === "warn" && entry.event === "todo_load_failed",
    );
    assert.equal(warns.length, 1);
  });

  it("keeps in-memory state and logs warn when storage.set() rejects", async () => {
    const store = createOpenCodeTodoStore({
      async get() {
        return undefined;
      },
      async set() {
        throw new Error("disk full");
      },
      async remove() {},
    });

    assert.doesNotThrow(() => store.set("ses-1", SAMPLE_PHASES));
    await assert.doesNotReject(store.flush());

    assert.deepEqual(await store.get("ses-1"), SAMPLE_PHASES);
    const warns = _getBufferForTesting().filter(
      (entry) =>
        entry.level === "warn" && entry.event === "todo_persist_failed",
    );
    assert.equal(warns.length, 1);
    assert.equal(warns[0]?.sessionId, "ses-1");
  });

  it("preserves write order across rapid set() calls and serialize() gates concurrent work", async () => {
    const written: unknown[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstWrite = true;
    const storage: OpenCodeStorage = {
      async get() {
        return undefined;
      },
      async set(_key, value) {
        if (firstWrite) {
          firstWrite = false;
          await firstGate;
        }
        written.push(value);
      },
      async remove() {},
    };
    const store = createOpenCodeTodoStore(storage);

    const p1: TodoPhase[] = [
      { name: "P", tasks: [{ content: "One", status: "pending" }] },
    ];
    const p2: TodoPhase[] = [
      { name: "P", tasks: [{ content: "Two", status: "completed" }] },
    ];
    store.set("ses-1", p1);
    store.set("ses-1", p2);
    releaseFirst();
    await store.flush();

    assert.equal(written.length, 2);
    assert.deepEqual((written[1] as { phases: TodoPhase[] }).phases, p2);

    const order: string[] = [];
    await Promise.all([
      store.serialize(async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 15));
        order.push("end-1");
      }),
      store.serialize(async () => {
        order.push("start-2");
        order.push("end-2");
      }),
    ]);
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
  });

  it("serializes remove() after in-flight set(), invalidates memory immediately, and deletes storage key", async () => {
    const ops: string[] = [];
    const data = new Map<string, unknown>();
    let releaseSet!: () => void;
    const setGate = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });

    const store = createOpenCodeTodoStore({
      async get(key) {
        return data.get(key);
      },
      async set(key, value) {
        await setGate;
        ops.push(`set:${key}`);
        data.set(key, structuredClone(value));
      },
      async remove(key) {
        ops.push(`remove:${key}`);
        data.delete(key);
      },
    });

    store.set("ses-1", SAMPLE_PHASES);
    const removing = store.remove("ses-1");
    assert.deepEqual(await store.get("ses-1"), []);

    releaseSet();
    await removing;

    assert.deepEqual(ops, ["set:todo/ses-1", "remove:todo/ses-1"]);
    assert.equal(data.has("todo/ses-1"), false);
  });

  it("logs warn when storage.remove() rejects", async () => {
    const failingStore = createOpenCodeTodoStore({
      async get() {
        return undefined;
      },
      async set() {},
      async remove() {
        throw new Error("remove denied");
      },
    });

    await assert.doesNotReject(failingStore.remove("ses-1"));
    const warns = _getBufferForTesting().filter(
      (entry) => entry.level === "warn" && entry.event === "todo_remove_failed",
    );
    assert.equal(warns.length, 1);
    assert.equal(warns[0]?.sessionId, "ses-1");

    const missingRemoveStore = createOpenCodeTodoStore({
      async get() {
        return undefined;
      },
      async set() {},
    } as never);
    await missingRemoveStore.remove("ses-2");
    const warns2 = _getBufferForTesting().filter(
      (entry) => entry.level === "warn" && entry.event === "todo_remove_failed",
    );
    assert.equal(warns2.length, 2);
  });

  it("invokes onChange on set() and after remove(), not on get() or invalidate()", async () => {
    const changed: string[] = [];
    const storage = memoryStorage({
      "todo/ses-cold": { op: "init", phases: SAMPLE_PHASES },
    });
    const store = createOpenCodeTodoStore(storage, {
      onChange: (sessionId) => {
        changed.push(sessionId);
      },
    });

    await store.get("ses-cold");
    store.invalidate("ses-cold");
    assert.deepEqual(changed, []);

    store.set("ses-1", SAMPLE_PHASES);
    assert.deepEqual(changed, ["ses-1"]);

    await store.remove("ses-1");
    assert.deepEqual(changed, ["ses-1", "ses-1"]);
  });

  it("peek() reads memory or persisted storage without caching cold unknown sessions", async () => {
    const storage = memoryStorage({
      "todo/ses-cold": { op: "init", phases: SAMPLE_PHASES },
    });
    const store = createOpenCodeTodoStore(storage);

    // Cold unknown session returns [] and does not cache in memory
    assert.deepEqual(await store.peek("ses-unknown"), []);
    assert.equal(storage.gets.length, 1);
    storage.data.set("todo/ses-unknown", {
      op: "init",
      phases: SAMPLE_PHASES,
    });
    assert.deepEqual(await store.peek("ses-unknown"), SAMPLE_PHASES);
    assert.equal(storage.gets.length, 2);

    // Cold persisted session restores without mutating storage or cache
    assert.deepEqual(await store.peek("ses-cold"), SAMPLE_PHASES);
    assert.equal(storage.gets.length, 3);

    // After set(), peek() returns the live in-memory snapshot without reading storage
    const updated: TodoPhase[] = [
      { name: "Phase 2", tasks: [{ content: "New", status: "pending" }] },
    ];
    store.set("ses-live", updated);
    const getsBeforeLive = storage.gets.length;
    assert.deepEqual(await store.peek("ses-live"), updated);
    assert.equal(storage.gets.length, getsBeforeLive);
  });
});

describe("createOpenCodeTodoSource", () => {
  it("projects phases into flat TodoItemView entries including blockers", async () => {
    const storage = memoryStorage({
      "todo/ses-1": { op: "init", phases: SAMPLE_PHASES },
    });
    const store = createOpenCodeTodoStore(storage);
    const source = createOpenCodeTodoSource(store);

    assert.deepEqual(await source("ses-1"), [
      { content: "Task A", status: "in_progress" },
      { content: "Task B", status: "blocked", blocker: "waiting on API" },
    ]);
  });
});
