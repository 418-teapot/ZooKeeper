import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PiHistoryEntry } from "../../../../src/adapters/pi/subagent-scan.js";
import { scanTodoSnapshots } from "../../../../src/adapters/pi/todo-scan.js";

function todoResult(details: unknown, callId = "t1"): PiHistoryEntry {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName: "todo",
      content: [],
      isError: false,
      ...(details === undefined ? {} : { details }),
    },
  };
}

function otherResult(toolName: string, details: unknown): PiHistoryEntry {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "o1",
      toolName,
      content: [],
      isError: false,
      details,
    },
  };
}

describe("scanTodoSnapshots", () => {
  it("returns todo snapshot details newest first", () => {
    const entries: PiHistoryEntry[] = [
      todoResult({ v: 1 }, "tA"),
      todoResult({ v: 2 }, "tB"),
      todoResult({ v: 3 }, "tC"),
    ];
    const result = scanTodoSnapshots(entries);
    assert.equal(result.length, 3);
    assert.deepEqual(result[0], { v: 3 });
    assert.deepEqual(result[1], { v: 2 });
    assert.deepEqual(result[2], { v: 1 });
  });

  it("ignores non-todo toolResults and assistant messages", () => {
    const entries: PiHistoryEntry[] = [
      otherResult("compress", { v: 99 }),
      todoResult({ v: 1 }, "tA"),
      otherResult("bash", { v: 100 }),
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tB", name: "todo", arguments: {} },
          ],
        },
      },
    ];
    const result = scanTodoSnapshots(entries);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0], { v: 1 });
  });

  it("skips todo toolResults with missing or non-object details", () => {
    const entries: PiHistoryEntry[] = [
      todoResult({ v: 1 }, "tA"),
      todoResult(undefined, "tMissing"),
      todoResult("not-an-object", "tString"),
      todoResult(42, "tNumber"),
      todoResult(null, "tNull"),
      todoResult([{ v: 2 }], "tArray"),
    ];
    const result = scanTodoSnapshots(entries);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0], { v: 1 });
  });

  it("returns an empty array for an empty history", () => {
    assert.deepEqual(scanTodoSnapshots([]), []);
  });

  it("tolerates non-message and malformed entries", () => {
    const entries: PiHistoryEntry[] = [
      { type: "session" },
      { type: "message" },
      { type: "message", message: null },
      { type: "message", message: "not-an-object" },
      { type: "message", message: { role: "toolResult" } },
      todoResult({ v: 1 }, "tA"),
    ];
    const result = scanTodoSnapshots(entries);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0], { v: 1 });
  });
});
