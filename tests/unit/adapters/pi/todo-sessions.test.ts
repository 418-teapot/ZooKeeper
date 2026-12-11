import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPiTodoSessions } from "../../../../src/adapters/pi/todo-sessions.js";
import type { TodoPhase } from "../../../../src/core/todo/types.js";

function phase(name: string, contents: string[]): TodoPhase {
  return {
    name,
    tasks: contents.map((content) => ({ content, status: "pending" })),
  };
}

function recordingSource() {
  const scans: string[] = [];
  return {
    scans,
    fetch: async (sessionID: string) => {
      scans.push(sessionID);
      return [];
    },
  };
}

describe("pi todo sessions", () => {
  it("keeps each session's state separate", async () => {
    const source = recordingSource();
    const todo = createPiTodoSessions(source.fetch);
    todo.own("s1");
    todo.own("s2");

    todo.set("s1", [phase("First", ["a"])]);
    todo.set("s2", [phase("Second", ["b"])]);

    assert.deepEqual(await todo.get("s1"), [phase("First", ["a"])]);
    assert.deepEqual(await todo.get("s2"), [phase("Second", ["b"])]);
    assert.deepEqual(source.scans, [], "a cached session never re-scans");
  });

  it("drops only the invalidated session's cache", async () => {
    const source = recordingSource();
    const todo = createPiTodoSessions(source.fetch);
    todo.own("s1");
    todo.own("s2");
    todo.set("s1", [phase("First", ["a"])]);
    todo.set("s2", [phase("Second", ["b"])]);

    todo.invalidate("s1");

    assert.deepEqual(await todo.get("s1"), []);
    assert.deepEqual(source.scans, ["s1"]);
    assert.deepEqual(await todo.get("s2"), [phase("Second", ["b"])]);
  });

  it("keeps no state for a session its catalog never bound", async () => {
    const source = recordingSource();
    const todo = createPiTodoSessions(source.fetch);

    assert.deepEqual(await todo.get("ghost"), []);
    todo.set("ghost", [phase("Ghost", ["x"])]);
    todo.invalidate("ghost");

    assert.deepEqual(await todo.get("ghost"), []);
    assert.deepEqual(source.scans, ["ghost", "ghost"]);
  });

  it("releases a session's state when its scope stops", async () => {
    const source = recordingSource();
    const todo = createPiTodoSessions(source.fetch);
    const handle = todo.own("s1");
    todo.set("s1", [phase("First", ["a"])]);
    assert.deepEqual(await todo.get("s1"), [phase("First", ["a"])]);

    handle.dispose();

    assert.deepEqual(await todo.get("s1"), [], "the cached state is gone");
    todo.set("s1", [phase("Ghost", ["x"])]);
    assert.deepEqual(await todo.get("s1"), []);
  });

  it("serialises changes across sessions through one gate", async () => {
    const source = recordingSource();
    const todo = createPiTodoSessions(source.fetch);
    todo.own("s1");
    todo.own("s2");
    todo.set("s1", [phase("First", ["a"])]);
    todo.set("s2", [phase("Second", ["b"])]);
    const order: string[] = [];

    const slow = todo.serialize(async () => {
      const before = await todo.get("s1");
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`slow:${before.length}`);
      todo.set("s1", [...before, phase("Added", ["x"])]);
    });
    const fast = todo.serialize(async () => {
      const before = await todo.get("s1");
      order.push(`fast:${before.length}`);
    });

    await Promise.all([slow, fast]);

    assert.deepEqual(order, ["slow:1", "fast:2"]);
  });

  it("reports a failed change to its own caller only", async () => {
    const source = recordingSource();
    const todo = createPiTodoSessions(source.fetch);
    todo.own("s1");

    await assert.rejects(
      todo.serialize(async () => {
        throw new Error("write failed");
      }),
      /write failed/,
    );

    assert.equal(await todo.serialize(async () => "ok"), "ok");
  });
});
