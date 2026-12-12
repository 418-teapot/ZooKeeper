import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  countTurnToolCalls,
  hasUnansweredQuestion,
  lastAssistantAborted,
  lastIdleInterrupted,
  newInjectedMessageID,
} from "../../../../src/adapters/opencode/message-shape.js";
import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageSynthetic,
  SessionMessageUser,
} from "../../../../src/adapters/opencode/types.js";

const MODEL_REF = { providerID: "anthropic", id: "claude-sonnet-4" } as never;

function user(id = "u1"): SessionMessageUser {
  return { id, type: "user", text: "hi", time: { created: 1 } };
}

function synthetic(id = "syn1"): SessionMessageSynthetic {
  return { id, type: "synthetic", text: "wake", time: { created: 1 } };
}

function toolPart(
  name: string,
  status: SessionMessageAssistantTool["state"]["status"],
  id = "t1",
): SessionMessageAssistantTool {
  if (status === "streaming") {
    return {
      type: "tool",
      id,
      name,
      state: { status: "streaming", input: "{}" },
      time: { created: 1 },
    };
  }
  if (status === "running") {
    return {
      type: "tool",
      id,
      name,
      state: { status: "running", input: {}, metadata: {} },
      time: { created: 1, ran: 2 },
    };
  }
  if (status === "completed") {
    return {
      type: "tool",
      id,
      name,
      state: {
        status: "completed",
        input: {},
        content: [{ type: "text", text: "ok" }],
      },
      time: { created: 1, ran: 2, completed: 3 },
    };
  }
  return {
    type: "tool",
    id,
    name,
    state: {
      status: "error",
      input: {},
      error: { type: "tool.execution", message: "failed" },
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

describe("newInjectedMessageID", () => {
  it("generates msg_-prefixed unique IDs", () => {
    const a = newInjectedMessageID();
    const b = newInjectedMessageID();
    assert.match(a, /^msg_[0-9a-f]{12}[0-9A-Za-z]{12}$/);
    assert.notEqual(a, b);
  });
});

describe("hasUnansweredQuestion", () => {
  it("detects streaming or running question/ask tool calls after the last user", () => {
    assert.equal(
      hasUnansweredQuestion([
        user(),
        assistant([toolPart("question", "running")]),
      ]),
      true,
    );
    assert.equal(
      hasUnansweredQuestion([
        user(),
        assistant([toolPart("ask", "streaming")]),
      ]),
      true,
    );
  });

  it("returns false for completed or errored question tool calls", () => {
    assert.equal(
      hasUnansweredQuestion([
        user(),
        assistant([toolPart("question", "completed")]),
      ]),
      false,
    );
    assert.equal(
      hasUnansweredQuestion([user(), assistant([toolPart("ask", "error")])]),
      false,
    );
  });

  it("returns false once a real user message follows", () => {
    assert.equal(
      hasUnansweredQuestion([
        assistant([toolPart("question", "running")]),
        user(),
      ]),
      false,
    );
  });

  it("skips synthetic messages when scanning backward", () => {
    const msgs: SessionMessageInfo[] = [
      assistant([]),
      synthetic(),
      assistant([toolPart("question", "running")]),
    ];
    assert.equal(hasUnansweredQuestion(msgs), true);
  });
});

describe("lastAssistantAborted and lastIdleInterrupted", () => {
  it("detects V2 aborted structured error on the last assistant message", () => {
    assert.equal(
      lastAssistantAborted([
        assistant([], { type: "aborted", message: "Stopped" }),
      ]),
      true,
    );
    assert.equal(
      lastAssistantAborted([
        assistant([], { type: "MessageAbortedError", message: "Legacy" }),
      ]),
      false,
    );
    assert.equal(
      lastAssistantAborted([
        assistant([], { type: "AbortError", message: "Legacy" }),
      ]),
      false,
    );
    assert.equal(
      lastAssistantAborted([
        assistant([], { type: "provider.auth", message: "Bad key" }),
      ]),
      false,
    );
    assert.equal(
      lastAssistantAborted([
        assistant([], { type: "aborted", message: "Old abort" }),
        user(),
      ]),
      false,
    );
    assert.equal(lastAssistantAborted([]), false);
  });

  it("detects interrupted idle outcome on trailing SessionMessageIdle", () => {
    assert.equal(
      lastIdleInterrupted([user(), assistant([]), idle("interrupted")]),
      true,
    );
    assert.equal(
      lastIdleInterrupted([user(), assistant([]), idle("succeeded")]),
      false,
    );
    assert.equal(
      lastIdleInterrupted([
        user("u1"),
        idle("interrupted"),
        user("u2"),
        assistant([]),
      ]),
      false,
    );
  });
});

describe("countTurnToolCalls", () => {
  it("counts tool parts in assistant messages after the last user message", () => {
    const msgs: SessionMessageInfo[] = [
      user("u1"),
      assistant([toolPart("bash", "completed", "t1")]),
      user("u2"),
      assistant([
        { type: "text", text: "checking" },
        toolPart("bash", "completed", "t2"),
        toolPart("read", "error", "t3"),
      ]),
      idle("succeeded"),
    ];
    assert.equal(countTurnToolCalls(msgs), 2);
    assert.equal(countTurnToolCalls([user("u1"), assistant([])]), 0);
  });
});
