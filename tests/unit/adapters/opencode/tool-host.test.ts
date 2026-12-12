import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type {
  ZooRpcEmitter,
  ZooRpcToastEvent,
} from "../../../../src/adapters/opencode/rpc.js";
import {
  createOpenCodeHistoryFetcher,
  createOpenCodeToolHost,
  type OpenCodeToolHostSession,
  resolveSessionAgent,
} from "../../../../src/adapters/opencode/tool-host.js";
import type { SessionMessageInfo } from "../../../../src/adapters/opencode/types.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

const NO_AGENT = () => undefined;

function mapResolver(map: Map<string, string>) {
  return (sessionID: string): string | undefined => map.get(sessionID);
}

function v2UserMessage(text: string): SessionMessageInfo {
  return {
    type: "user",
    id: "m1",
    agent: "beaver",
    model: { providerID: "openai", id: "gpt-5" },
    time: { created: 1 },
    text,
  } as unknown as SessionMessageInfo;
}

function v2AssistantMessage(text: string): SessionMessageInfo {
  return {
    type: "assistant",
    id: "m2",
    agent: "beaver",
    model: { providerID: "openai", id: "gpt-5" },
    time: { created: 2 },
    finish: "stop",
    content: [{ type: "text", text }],
  } as unknown as SessionMessageInfo;
}

function fakeSession(options: {
  context?: (input: { sessionID: string }) => unknown;
  get?: (input: { sessionID: string }) => Promise<unknown>;
}): OpenCodeToolHostSession {
  const session: OpenCodeToolHostSession = {};
  if (options.context !== undefined) {
    session.context = async (input) =>
      options.context?.(input) as SessionMessageInfo[];
  }
  if (options.get !== undefined) {
    session.get = options.get as OpenCodeToolHostSession["get"];
  }
  return session;
}

function fakeEmitter(): {
  emitter: ZooRpcEmitter;
  toasts: ZooRpcToastEvent[];
} {
  const toasts: ZooRpcToastEvent[] = [];
  return {
    toasts,
    emitter: {
      async emitStateChanged() {},
      async emitToast(data) {
        toasts.push(data);
      },
      async emitSelectSession() {},
    },
  };
}

describe("createOpenCodeHistoryFetcher", () => {
  it("unwraps { data: [...] } from session.context and projects to lens", async () => {
    const calls: Array<{ sessionID: string }> = [];
    const fetchHistory = createOpenCodeHistoryFetcher(
      fakeSession({
        context: (input) => {
          calls.push(input);
          return { data: [v2UserMessage("Hello")] };
        },
      }),
    );

    const snapshot = await fetchHistory("sess-1");
    assert.deepEqual(calls, [{ sessionID: "sess-1" }]);
    assert.equal(snapshot.messages.length, 1);
    assert.equal(snapshot.messages[0].role, "user");
    assert.equal(snapshot.messages[0].hidden, false);
    assert.equal(snapshot.messages[0].regions[0].get(), "Hello");
  });

  it("accepts a bare array response from session.context", async () => {
    const fetchHistory = createOpenCodeHistoryFetcher(
      fakeSession({ context: () => [v2AssistantMessage("Hi")] }),
    );
    const snapshot = await fetchHistory("sess-1");
    assert.equal(snapshot.messages.length, 1);
    assert.equal(snapshot.messages[0].role, "assistant");
    assert.equal(snapshot.messages[0].regions[0].get(), "Hi");
  });

  it("maps an empty array to an empty transcript", async () => {
    const fetchHistory = createOpenCodeHistoryFetcher(
      fakeSession({ context: () => ({ data: [] }) }),
    );
    const snapshot = await fetchHistory("sess-1");
    assert.deepEqual(snapshot.messages, []);
    assert.deepEqual(snapshot.invocations, []);
  });

  it("rejects on envelope error, rejection, missing API, empty, or non-array", async () => {
    await assert.rejects(
      createOpenCodeHistoryFetcher(
        fakeSession({ context: () => ({ error: { message: "boom" } }) }),
      )("sess-1"),
      /获取会话消息失败：boom/,
    );

    await assert.rejects(
      createOpenCodeHistoryFetcher(
        fakeSession({ context: () => ({ error: "raw error" }) }),
      )("sess-1"),
      /获取会话消息失败：raw error/,
    );

    await assert.rejects(
      createOpenCodeHistoryFetcher(
        fakeSession({
          context: () => {
            throw new Error("network down");
          },
        }),
      )("sess-1"),
      /无法获取会话消息：network down/,
    );
    const errorLogs = _getBufferForTesting().filter(
      (entry) =>
        entry.level === "error" && entry.event === "fetch_messages_failed",
    );
    assert.equal(errorLogs.length, 1);

    await assert.rejects(
      createOpenCodeHistoryFetcher(fakeSession({}))("sess-1"),
      /无法获取会话消息：会话消息 API 不可用/,
    );

    await assert.rejects(
      createOpenCodeHistoryFetcher(fakeSession({ context: () => null }))(
        "sess-1",
      ),
      /会话消息 API 返回空结果/,
    );

    await assert.rejects(
      createOpenCodeHistoryFetcher(
        fakeSession({ context: () => ({ data: "nope" }) }),
      )("sess-1"),
      /会话消息格式异常：期望数组/,
    );
  });
});

describe("createOpenCodeToolHost", () => {
  it("exposes only notify and toast (no fetchHistory)", () => {
    const host = createOpenCodeToolHost(fakeSession({}), NO_AGENT);
    assert.equal("fetchHistory" in host, false);
  });

  it("emits an info toast via rpcEmitter.emitToast for notify without calling session.synthetic", async () => {
    let syntheticCalled = false;
    const { emitter, toasts } = fakeEmitter();
    const sessionWithSynthetic = {
      ...fakeSession({}),
      synthetic: async () => {
        syntheticCalled = true;
      },
    };
    const host = createOpenCodeToolHost(
      sessionWithSynthetic,
      NO_AGENT,
      emitter,
    );

    await host.notify("sess-1", "上下文压缩：完成");
    assert.equal(syntheticCalled, false);
    assert.deepEqual(toasts, [
      {
        message: "上下文压缩：完成",
        variant: "info",
        sessionID: "sess-1",
      },
    ]);
  });

  it("swallows rpcEmitter.emitToast failures and logs a warn entry", async () => {
    const host = createOpenCodeToolHost(fakeSession({}), NO_AGENT, {
      async emitStateChanged() {},
      async emitToast() {
        throw new Error("net down");
      },
      async emitSelectSession() {},
    });

    await assert.doesNotReject(host.notify("sess-1", "hi"));
    const warn = _getBufferForTesting().find(
      (entry) => entry.level === "warn" && entry.event === "notify_failed",
    );
    assert.ok(warn);
    assert.equal(warn.sessionId, "sess-1");
  });

  it("no-ops when rpcEmitter is unavailable for notify", async () => {
    const host = createOpenCodeToolHost(fakeSession({}), NO_AGENT);
    await assert.doesNotReject(host.notify("sess-1", "hi"));
  });

  it("broadcasts toast via rpcEmitter.emitToast with formatted message and sessionID", () => {
    const { emitter, toasts } = fakeEmitter();
    const host = createOpenCodeToolHost(fakeSession({}), NO_AGENT, emitter);

    host.toast?.("sess-1", {
      source: "context-pruning",
      level: "warning",
      text: "上下文吃紧：已用 90%",
    });
    host.toast?.("", {
      source: "x",
      level: "info",
      text: "hi",
    });

    assert.deepEqual(toasts, [
      {
        message: "[zoo][context-pruning] 上下文吃紧：已用 90%",
        variant: "warning",
        sessionID: "sess-1",
      },
      {
        message: "[zoo][x] hi",
        variant: "info",
      },
    ]);
  });

  it("no-ops safely when rpcEmitter is absent", () => {
    const host = createOpenCodeToolHost(fakeSession({}), NO_AGENT);
    assert.doesNotThrow(() =>
      host.toast?.("sess-1", { source: "x", level: "warning", text: "hi" }),
    );
  });
});

describe("resolveSessionAgent", () => {
  it("returns cached agent without calling session.get", async () => {
    const map = new Map([["ses_test", "beaver"]]);
    const result = await resolveSessionAgent(
      "ses_test",
      fakeSession({
        get: async () => {
          throw new Error("should not be called");
        },
      }),
      mapResolver(map),
    );
    assert.equal(result, "beaver");
  });

  it("falls back to V2 session.get({ sessionID }) for direct or { data } results", async () => {
    const calls: Array<{ sessionID: string }> = [];
    const direct = await resolveSessionAgent(
      "ses_direct",
      fakeSession({
        get: async (input) => {
          calls.push(input);
          return { agent: "lynx" };
        },
      }),
      NO_AGENT,
    );
    assert.equal(direct, "lynx");
    assert.deepEqual(calls, [{ sessionID: "ses_direct" }]);

    const wrapped = await resolveSessionAgent(
      "ses_wrapped",
      fakeSession({
        get: async () => ({ data: { agent: "mola" } }),
      }),
      NO_AGENT,
    );
    assert.equal(wrapped, "mola");
  });

  it("does not write back to the cache and returns undefined on missing/error", async () => {
    const map = new Map<string, string>();
    const agent = await resolveSessionAgent(
      "ses_1",
      fakeSession({ get: async () => ({ agent: "mola" }) }),
      mapResolver(map),
    );
    assert.equal(agent, "mola");
    assert.equal(map.has("ses_1"), false);

    assert.equal(
      await resolveSessionAgent(
        "ses_empty",
        fakeSession({ get: async () => ({}) }),
        NO_AGENT,
      ),
      undefined,
    );
    assert.equal(
      await resolveSessionAgent(
        "ses_err",
        fakeSession({
          get: async () => {
            throw new Error("not found");
          },
        }),
        NO_AGENT,
      ),
      undefined,
    );
    assert.equal(
      await resolveSessionAgent("ses_none", undefined, NO_AGENT),
      undefined,
    );
  });
});
