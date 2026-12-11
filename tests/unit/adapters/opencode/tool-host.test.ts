import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  createV1HistoryFetcher,
  createV1ToolHost,
  resolveSessionAgent,
  type V1ToolHostClient,
} from "../../../../src/adapters/opencode/tool-host.js";
import type { ContextMessageEntry } from "../../../../src/adapters/opencode/types.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

function mapResolver(map: Map<string, string>) {
  return (sessionID: string): string | undefined => map.get(sessionID);
}

const NO_AGENT = () => undefined;

type PromptInput = {
  path: { id: string };
  body: {
    noReply?: boolean;
    parts: Array<{ type: "text"; text: string; ignored?: boolean }>;
    agent?: string;
  };
};

type ToastInput = {
  body: {
    title?: string;
    message: string;
    variant: "info" | "success" | "warning" | "error";
    duration?: number;
  };
};

function fakeClient(options: {
  messages?: () => unknown;
  prompt?: (input: PromptInput) => Promise<unknown>;
  get?: (input: {
    path: { id: string };
  }) => Promise<{ agent?: string } | undefined>;
  showToast?: (input: ToastInput) => Promise<unknown>;
}): V1ToolHostClient {
  const session: Record<string, unknown> = {};
  if (options.messages !== undefined) {
    session.messages = async () => options.messages?.();
  }
  if (options.prompt !== undefined) {
    session.prompt = options.prompt;
  }
  if (options.get !== undefined) {
    session.get = options.get;
  }
  const client: Record<string, unknown> = { session };
  if (options.showToast !== undefined) {
    client.tui = { showToast: options.showToast };
  }
  return client as unknown as V1ToolHostClient;
}

function v1Message(role: string, text: string): ContextMessageEntry {
  return {
    info: { role, id: "m1" } as ContextMessageEntry["info"],
    parts: [{ type: "text", text }] as ContextMessageEntry["parts"],
  };
}

describe("fetchHistory", () => {
  it("unwraps the { data: [...] } wrapper and projects to lens messages", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => ({ data: [v1Message("user", "Hello")] }) }),
    );
    const snapshot = await fetchHistory("sess-1");
    const msgs = snapshot.messages;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].role, "user");
    assert.equal(msgs[0].hidden, false);
    assert.equal(msgs[0].regions[0].get(), "Hello");
  });

  it("accepts a bare array response", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => [v1Message("assistant", "Hi")] }),
    );
    const snapshot = await fetchHistory("sess-1");
    assert.equal(snapshot.messages.length, 1);
    assert.equal(snapshot.messages[0].role, "assistant");
  });

  it("maps an empty data array to an empty transcript", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => ({ data: [] }) }),
    );
    const snapshot = await fetchHistory("sess-1");
    assert.deepEqual(snapshot.messages, []);
    assert.deepEqual(snapshot.invocations, []);
  });

  it("rejects on res.error with its message", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => ({ error: { message: "boom" } }) }),
    );
    await assert.rejects(fetchHistory("sess-1"), /获取会话消息失败：boom/);
  });

  it("rejects on res.error without a message field", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => ({ error: "raw error" }) }),
    );
    await assert.rejects(fetchHistory("sess-1"), /获取会话消息失败：raw error/);
  });

  it("rejects with the API error when the messages call rejects", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({
        messages: () => {
          throw new Error("network down");
        },
      }),
    );
    await assert.rejects(
      fetchHistory("sess-1"),
      /无法获取会话消息：network down/,
    );
    const entries = _getBufferForTesting().filter(
      (entry) => entry.event === "fetch_messages_failed",
    );
    assert.ok(entries.length > 0, "expected a fetch_messages_failed entry");
    assert.equal(entries[0]?.level, "error");
  });

  it("rejects when the messages API is unavailable", async () => {
    const fetchHistory = createV1HistoryFetcher(fakeClient({}));
    await assert.rejects(
      fetchHistory("sess-1"),
      /无法获取会话消息：会话消息 API 不可用/,
    );
  });

  it("rejects on an empty response", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => null }),
    );
    await assert.rejects(fetchHistory("sess-1"), /会话消息 API 返回空结果/);
  });

  it("rejects on a non-array payload", async () => {
    const fetchHistory = createV1HistoryFetcher(
      fakeClient({ messages: () => ({ data: "nope" }) }),
    );
    await assert.rejects(fetchHistory("sess-1"), /会话消息格式异常：期望数组/);
    const bareObjectFetch = createV1HistoryFetcher(
      fakeClient({ messages: () => ({}) }),
    );
    await assert.rejects(
      bareObjectFetch("sess-1"),
      /会话消息格式异常：期望数组/,
    );
  });
});

describe("notify", () => {
  it("exposes only notify and toast (no fetchHistory)", () => {
    const host = createV1ToolHost(fakeClient({}), NO_AGENT);
    assert.equal("fetchHistory" in host, false);
  });
  it("posts an ignored prompt carrying the agent from the map", async () => {
    const promptCalls: PromptInput[] = [];
    const host = createV1ToolHost(
      fakeClient({
        prompt: async (input) => {
          promptCalls.push(input);
        },
      }),
      mapResolver(new Map([["sess-1", "beaver"]])),
    );
    await host.notify("sess-1", "上下文压缩：完成");
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].path.id, "sess-1");
    assert.equal(promptCalls[0].body.noReply, true);
    assert.equal(promptCalls[0].body.agent, "beaver");
    assert.deepEqual(promptCalls[0].body.parts, [
      { type: "text", text: "上下文压缩：完成", ignored: true },
    ]);
  });

  it("resolves the agent via session.get when the map has no entry", async () => {
    const promptCalls: PromptInput[] = [];
    const host = createV1ToolHost(
      fakeClient({
        get: async () => ({ agent: "lynx" }),
        prompt: async (input) => {
          promptCalls.push(input);
        },
      }),
      NO_AGENT,
    );
    await host.notify("sess-1", "上下文清理：完成");
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].body.agent, "lynx");
  });

  it("suppresses the notification when the agent cannot be resolved", async () => {
    let promptCalled = false;
    const host = createV1ToolHost(
      fakeClient({
        prompt: async () => {
          promptCalled = true;
        },
      }),
      NO_AGENT,
    );
    await host.notify("sess-1", "上下文清理：完成");
    assert.equal(promptCalled, false, "prompt must not be called");
    const suppress = _getBufferForTesting().find(
      (entry) => entry.level === "warn" && entry.event === "notify_suppressed",
    );
    assert.ok(suppress, "expected a notify_suppressed warn entry");
    assert.equal(suppress.sessionId, "sess-1");
  });

  it("suppresses the notification when session.get throws", async () => {
    let promptCalled = false;
    const host = createV1ToolHost(
      fakeClient({
        get: async () => {
          throw new Error("session not found");
        },
        prompt: async () => {
          promptCalled = true;
        },
      }),
      NO_AGENT,
    );
    await host.notify("sess-1", "hi");
    assert.equal(promptCalled, false, "prompt must not be called");
    const suppress = _getBufferForTesting().find(
      (entry) => entry.event === "notify_suppressed",
    );
    assert.ok(suppress, "expected a notify_suppressed warn entry");
  });

  it("swallows prompt failures and logs a warn entry", async () => {
    const host = createV1ToolHost(
      fakeClient({
        prompt: async () => {
          throw new Error("net down");
        },
      }),
      mapResolver(new Map([["sess-1", "beaver"]])),
    );
    await assert.doesNotReject(host.notify("sess-1", "hi"));
    const warn = _getBufferForTesting().find(
      (entry) => entry.level === "warn" && entry.event === "notify_failed",
    );
    assert.ok(warn, "expected a notify_failed warn entry");
    assert.equal(warn.sessionId, "sess-1");
  });

  it("no-ops when the prompt API is missing", async () => {
    const host = createV1ToolHost(
      fakeClient({}),
      mapResolver(new Map([["sess-1", "beaver"]])),
    );
    await assert.doesNotReject(host.notify("sess-1", "hi"));
  });
});

describe("toast", () => {
  it("renders source and level through tui.showToast when available", () => {
    const shown: ToastInput[] = [];
    const host = createV1ToolHost(
      fakeClient({
        showToast: async (input) => {
          shown.push(input);
        },
      }),
      NO_AGENT,
    );

    assert.doesNotThrow(() =>
      host.toast?.("sess-1", {
        source: "context-pruning",
        level: "warning",
        text: "上下文吃紧：已用 90%",
      }),
    );
    assert.equal(shown.length, 1, "showToast called exactly once");
    assert.equal(
      shown[0].body.message,
      "[zoo][context-pruning] 上下文吃紧：已用 90%",
    );
    assert.equal(shown[0].body.variant, "warning");
  });

  it("maps the info level onto the info variant", () => {
    const shown: ToastInput[] = [];
    const host = createV1ToolHost(
      fakeClient({
        showToast: async (input) => {
          shown.push(input);
        },
      }),
      NO_AGENT,
    );
    host.toast?.("sess-1", { source: "x", level: "info", text: "hi" });
    assert.equal(shown.length, 1);
    assert.equal(shown[0].body.variant, "info");
    assert.equal(shown[0].body.message, "[zoo][x] hi");
  });

  it("silently drops when the client has no tui surface", () => {
    const host = createV1ToolHost(fakeClient({}), NO_AGENT);
    assert.doesNotThrow(() =>
      host.toast?.("s", { source: "x", level: "warning", text: "hi" }),
    );
    assert.equal(
      _getBufferForTesting().some((entry) => entry.event === "toast_failed"),
      false,
      "silent drop must not log a failure",
    );
  });

  it("swallows a synchronous showToast throw and logs a warn", () => {
    const host = createV1ToolHost(
      fakeClient({
        showToast: () => {
          throw new Error("tui gone");
        },
      }),
      NO_AGENT,
    );
    assert.doesNotThrow(() =>
      host.toast?.("s", { source: "x", level: "info", text: "boom" }),
    );
    const warn = _getBufferForTesting().find(
      (entry) => entry.level === "warn" && entry.event === "toast_failed",
    );
    assert.ok(warn, "expected a toast_failed warn entry");
  });

  it("swallows a rejected showToast promise and logs a warn", async () => {
    const host = createV1ToolHost(
      fakeClient({
        showToast: async () => {
          throw new Error("net down");
        },
      }),
      NO_AGENT,
    );
    assert.doesNotThrow(() =>
      host.toast?.("s", { source: "x", level: "info", text: "boom" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const warn = _getBufferForTesting().find(
      (entry) => entry.level === "warn" && entry.event === "toast_failed",
    );
    assert.ok(warn, "expected a toast_failed warn entry");
  });
});

describe("resolveSessionAgent", () => {
  it("(a) returns agent from the resolver when present", async () => {
    const map = new Map<string, string>([["ses_test", "beaver"]]);
    const client = {
      session: {
        get: () => {
          throw new Error("should not be called");
        },
      },
    };

    const result = await resolveSessionAgent(
      "ses_test",
      client,
      mapResolver(map),
    );
    assert.equal(result, "beaver");
  });

  it("(b) falls back to client.session.get when the resolver has no entry", async () => {
    const map = new Map<string, string>();
    let getCalled = false;
    const client = {
      session: {
        get: async (_opts: { path: { id: string } }) => {
          getCalled = true;
          return { agent: "lynx" };
        },
      },
    };

    const result = await resolveSessionAgent(
      "ses_unknown",
      client,
      mapResolver(map),
    );
    assert.equal(result, "lynx");
    assert.equal(getCalled, true);
  });

  it("(b) does NOT write back through the resolver after session.get fallback", async () => {
    const map = new Map<string, string>();
    const client = {
      session: {
        get: async (_opts: { path: { id: string } }) => {
          return { agent: "mola" };
        },
      },
    };

    await resolveSessionAgent("ses_cache", client, mapResolver(map));
    assert.equal(
      map.has("ses_cache"),
      false,
      "resolver backing map must NOT be written by resolveSessionAgent — single writer is message.updated handler",
    );
  });

  it("reflects mid-session agent change when the resolver source is later updated", async () => {
    const map = new Map<string, string>();
    let getCount = 0;
    const client = {
      session: {
        get: async (_opts: { path: { id: string } }) => {
          getCount++;
          return { agent: "lynx" };
        },
      },
    };

    const result1 = await resolveSessionAgent(
      "ses_change",
      client,
      mapResolver(map),
    );
    assert.equal(result1, "lynx");
    assert.equal(getCount, 1);
    assert.equal(
      map.has("ses_change"),
      false,
      "resolver backing map must NOT be written by resolveSessionAgent",
    );

    map.set("ses_change", "beaver");

    const result2 = await resolveSessionAgent(
      "ses_change",
      client,
      mapResolver(map),
    );
    assert.equal(result2, "beaver");
    assert.equal(getCount, 1, "session.get must not be called again");
  });

  it("(b) returns undefined when session.get returns no agent field", async () => {
    const map = new Map<string, string>();
    const client = {
      session: {
        get: async (_opts: { path: { id: string } }) => ({}),
      },
    };

    const result = await resolveSessionAgent(
      "ses_noagent",
      client,
      mapResolver(map),
    );
    assert.equal(result, undefined);
  });

  it("(b) returns undefined when session.get throws", async () => {
    const map = new Map<string, string>();
    const client = {
      session: {
        get: async (_opts: { path: { id: string } }) => {
          throw new Error("session not found");
        },
      },
    };

    const result = await resolveSessionAgent(
      "ses_err",
      client,
      mapResolver(map),
    );
    assert.equal(result, undefined);
  });

  it("(c) returns undefined when no source has the agent", async () => {
    const map = new Map<string, string>();
    const client = {};

    const result = await resolveSessionAgent(
      "ses_none",
      client,
      mapResolver(map),
    );
    assert.equal(result, undefined);
  });

  it("(c) returns undefined when client has no session.get method", async () => {
    const map = new Map<string, string>();
    const client = { session: {} };

    const result = await resolveSessionAgent(
      "ses_noget",
      client,
      mapResolver(map),
    );
    assert.equal(result, undefined);
  });

  it("(a) takes priority over client.session.get", async () => {
    const map = new Map<string, string>([["ses_priority", "kiwi"]]);
    let getCalled = false;
    const client = {
      session: {
        get: async (_opts: { path: { id: string } }) => {
          getCalled = true;
          return { agent: "eagle" };
        },
      },
    };

    const result = await resolveSessionAgent(
      "ses_priority",
      client,
      mapResolver(map),
    );
    assert.equal(result, "kiwi");
    assert.equal(
      getCalled,
      false,
      "session.get must not be called when the resolver has an entry",
    );
  });
});
