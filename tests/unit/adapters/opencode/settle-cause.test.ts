import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyStopCause } from "../../../../src/adapters/opencode/settle-cause.js";
import type {
  OpenCodeSessionClient,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageUser,
} from "../../../../src/adapters/opencode/types.js";

const MODEL_REF = { providerID: "anthropic", id: "claude-sonnet-4" } as never;

function user(id = "u1"): SessionMessageUser {
  return { id, type: "user", text: "go", time: { created: 1 } };
}

function tool(
  name: string,
  status: SessionMessageAssistantTool["state"]["status"],
): SessionMessageAssistantTool {
  if (status === "running") {
    return {
      type: "tool",
      id: "t1",
      name,
      state: { status: "running", input: {}, metadata: {} },
      time: { created: 1, ran: 2 },
    };
  }
  if (status === "error") {
    return {
      type: "tool",
      id: "t1",
      name,
      state: {
        status: "error",
        input: {},
        error: { type: "tool.execution", message: "boom" },
      },
      time: { created: 1, ran: 2, completed: 3 },
    };
  }
  return {
    type: "tool",
    id: "t1",
    name,
    state: {
      status: "completed",
      input: {},
      content: [{ type: "text", text: "done" }],
    },
    time: { created: 1, ran: 2, completed: 3 },
  };
}

function assistant(
  content: SessionMessageAssistant["content"],
  error?: SessionMessageAssistant["error"],
): SessionMessageAssistant {
  return {
    id: "a1",
    type: "assistant",
    agent: "build" as never,
    model: MODEL_REF,
    time: { created: 1 },
    content,
    ...(error ? { error } : {}),
  };
}

function idle(
  outcome: SessionMessageIdle["outcome"],
  error?: SessionMessageIdle["error"],
): SessionMessageIdle {
  return {
    id: "idle1",
    type: "idle",
    outcome,
    time: { created: 10 },
    ...(error ? { error } : {}),
  };
}

function makeClient(
  handler: (input: { sessionID: string }) => Promise<unknown>,
): OpenCodeSessionClient {
  return {
    session: {
      context: handler as NonNullable<
        NonNullable<OpenCodeSessionClient["session"]>["context"]
      >,
    },
  };
}

describe("classifyStopCause (OpenCode V2)", () => {
  it("short-circuits to aborted when abortRecord.takeAborted() is true", async () => {
    let called = false;
    const client = makeClient(async () => {
      called = true;
      return [];
    });
    const result = await classifyStopCause(
      client,
      { takeAborted: () => true },
      "sess-1",
    );
    assert.deepEqual(result, { cause: "aborted", hadActivity: false });
    assert.equal(called, false);
  });

  it("calls ctx.session.context({ sessionID }) and handles direct array response", async () => {
    let capturedInput: unknown;
    const messages: SessionMessageInfo[] = [
      user(),
      assistant([tool("bash", "completed")]),
      idle("succeeded"),
    ];
    const client = makeClient(async (input) => {
      capturedInput = input;
      return messages;
    });

    const result = await classifyStopCause(
      client,
      { takeAborted: () => false },
      "sess-42",
    );
    assert.deepEqual(capturedInput, { sessionID: "sess-42" });
    assert.deepEqual(result, { cause: "settled", hadActivity: true });
  });

  it("supports { data } wrapper responses", async () => {
    const client = makeClient(async () => ({
      data: [user(), assistant([{ type: "text", text: "ok" }])],
    }));
    const result = await classifyStopCause(
      client,
      { takeAborted: () => false },
      "sess-1",
    );
    assert.deepEqual(result, { cause: "settled", hadActivity: false });
  });

  it("classifies interrupted idle outcome as aborted while preserving hadActivity", async () => {
    const client = makeClient(async () => [
      user(),
      assistant([tool("bash", "completed")]),
      idle("interrupted", { type: "aborted", message: "Interrupted" }),
    ]);
    const result = await classifyStopCause(
      client,
      { takeAborted: () => false },
      "sess-1",
    );
    assert.deepEqual(result, { cause: "aborted", hadActivity: true });
  });

  it("classifies last assistant aborted error as aborted", async () => {
    const client = makeClient(async () => [
      user(),
      assistant([tool("bash", "error")], {
        type: "aborted",
        message: "Aborted",
      }),
    ]);
    const result = await classifyStopCause(
      client,
      { takeAborted: () => false },
      "sess-1",
    );
    assert.deepEqual(result, { cause: "aborted", hadActivity: true });
  });

  it("classifies unfinished question/ask tool calls as awaiting-input", async () => {
    const client = makeClient(async () => [
      user(),
      assistant([tool("ask", "running")]),
    ]);
    const result = await classifyStopCause(
      client,
      { takeAborted: () => false },
      "sess-1",
    );
    assert.deepEqual(result, { cause: "awaiting-input", hadActivity: true });
  });

  it("returns null when session.context is unavailable, throws, or returns non-array", async () => {
    const noApi = await classifyStopCause(
      undefined,
      { takeAborted: () => false },
      "sess-1",
    );
    assert.equal(noApi, null);

    const throwing = await classifyStopCause(
      makeClient(async () => {
        throw new Error("network");
      }),
      { takeAborted: () => false },
      "sess-1",
    );
    assert.equal(throwing, null);

    const malformed = await classifyStopCause(
      makeClient(async () => ({ bad: true })),
      { takeAborted: () => false },
      "sess-1",
    );
    assert.equal(malformed, null);
  });
});
