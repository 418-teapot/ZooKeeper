import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { parseContextConfig } from "../../../src/core/config-parse.js";
import type { ModeProfile } from "../../../src/core/config-types.js";
import { fold } from "../../../src/core/context/fold.js";
import type {
  HostMessage,
  Projection,
} from "../../../src/core/context/lens.js";
import { project } from "../../../src/core/context/lens.js";
import { buildProtectionMap } from "../../../src/core/context/protection-map.js";
import {
  type ContextRuntime,
  createContextRuntime,
  type RuntimeFlaggedState,
} from "../../../src/core/context/runtime.js";
import type { Block } from "../../../src/core/context/state.js";
import { createStateStore } from "../../../src/core/context/store.js";
import { numberView } from "../../../src/core/context/view-refs.js";
import type { HistoryFetcher } from "../../../src/core/ports/history.js";
import type { ToolHost } from "../../../src/core/ports/tool-host.js";
import type { ToolCallContext } from "../../../src/core/unit.js";
import {
  unit as compressUnit,
  createCompressTool,
} from "../../../src/tools/compress.js";
import { _resetForTesting } from "../../../src/utils/logger.js";
import { composeForTest } from "../../testkits/compose.js";
import {
  composeToolHooks,
  makePlugin,
  POLY_RUNTIME,
} from "../../testkits/config.js";
import { callFor, permitFor } from "../../testkits/context-runtime.js";
import { makeTmpDir } from "../../testkits/tmp.js";

interface CompressArgsSchema {
  ranges: {
    type: string;
    description: string;
    items: {
      type: string;
      description: string;
      required: string[];
      properties: Record<string, { type: string; description: string }>;
    };
  };
}

const TEST_SESSION_ID = "sess-compress-tool";

const storeDir = makeTmpDir("zoo-compress-tool");
const store = createStateStore(storeDir);
let runtime: ContextRuntime = createContextRuntime(store);
let permit = permitFor(TEST_SESSION_ID);

beforeEach(() => {
  runtime = createContextRuntime(store);
  permit = permitFor(TEST_SESSION_ID);
});

afterEach(() => {
  store.delete(TEST_SESSION_ID);
  _resetForTesting();
});

after(() => {
  rmSync(storeDir, { recursive: true, force: true });
});

function stateOf(): RuntimeFlaggedState {
  const state = runtime.read(permitFor(TEST_SESSION_ID), (draft) => draft);
  if (state === undefined) throw new Error("no committed state");
  return state;
}

function refFor(index: number): string {
  return `m${index + 1}`;
}

const LONG_OUTPUT = "x".repeat(8000);

const PARSED_CONFIG = parseContextConfig(POLY_RUNTIME);

function makeUserLensMsg(text: string): HostMessage {
  return {
    role: "user",
    hidden: false,
    regions: [{ kind: "content", get: () => text }],
  };
}

function makeAssistantLensMsg(text: string): HostMessage {
  return {
    role: "assistant",
    hidden: false,
    regions: [{ kind: "content", get: () => text }],
  };
}

function makeToolLensMsg(): HostMessage {
  return {
    role: "assistant",
    hidden: false,
    regions: [
      { kind: "tool-input", get: () => "x" },
      { kind: "tool-output", get: () => LONG_OUTPUT },
    ],
  };
}

function makeMessages(): HostMessage[] {
  const msgs: HostMessage[] = [makeUserLensMsg("开场问题")];
  for (let i = 1; i <= 28; i++) {
    msgs.push(makeToolLensMsg());
  }
  msgs.push(makeUserLensMsg("最后一个问题"));
  msgs.push(makeAssistantLensMsg("回答完毕"));
  return msgs;
}

function makeRange(
  fromIndex: number,
  toIndex: number,
  title = "执行命令主题",
  summary = "用户请求执行命令，助手完成了操作。",
): { fromRef: string; toRef: string; title: string; summary: string } {
  return {
    fromRef: refFor(fromIndex),
    toRef: refFor(toIndex),
    title,
    summary,
  };
}

function fakeHost(messages: HostMessage[]): {
  host: ToolHost;
  fetchHistory: HistoryFetcher;
  notifyCalls: Array<{ sessionID: string; text: string }>;
} {
  const notifyCalls: Array<{ sessionID: string; text: string }> = [];
  const host: ToolHost = {
    async notify(sessionID: string, text: string): Promise<void> {
      notifyCalls.push({ sessionID, text });
    },
  };
  const fetchHistory: HistoryFetcher = async (_sessionId: string) =>
    project(messages, []);
  return { host, fetchHistory, notifyCalls };
}

function mockClient(messages: any[]): {
  client: any;
  promptCalls: Array<{
    sessionID: string;
    text: string;
    noReply?: boolean;
    ignored?: boolean;
  }>;
} {
  const promptCalls: Array<{
    sessionID: string;
    text: string;
    noReply?: boolean;
    ignored?: boolean;
  }> = [];
  const client = {
    session: {
      messages: async () => ({ data: messages }),
      prompt: async (input: {
        path: { id: string };
        body: {
          noReply?: boolean;
          parts: Array<{ type: "text"; text: string; ignored?: boolean }>;
        };
      }) => {
        promptCalls.push({
          sessionID: input.path.id,
          text: input.body.parts[0]?.text ?? "",
          noReply: input.body.noReply,
          ignored: input.body.parts[0]?.ignored,
        });
      },
    },
  };
  return { client, promptCalls };
}

function call(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return callFor(TEST_SESSION_ID, { permit, ...overrides });
}

function sessionState(): RuntimeFlaggedState {
  return stateOf();
}

function firstBlock(): Block {
  const state = sessionState();
  assert.equal(state.blocks.size, 1, "exactly one block expected");
  const block = state.blocks.get(1);
  assert.ok(block !== undefined);
  return block;
}

describe("compress tool execute — one commit for state and view change", () => {
  it("commits neither the blocks nor the view change when the write fails", async () => {
    const messages = makeMessages();
    const { host, fetchHistory, notifyCalls } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);
    const blocked = join(storeDir, `.${TEST_SESSION_ID}.json.tmp`);
    mkdirSync(blocked);

    try {
      await assert.rejects(
        () => tool.execute({ ranges: [makeRange(1, 9)] }, call()),
        "an unwritten compression is never reported as applied",
      );
    } finally {
      rmSync(blocked, { recursive: true, force: true });
    }

    const state = sessionState();
    assert.equal(state.blocks.size, 0, "no block reached the session state");
    assert.equal(
      state.pendingViewChange,
      undefined,
      "the view change did not outlive the failed commit",
    );
    assert.deepEqual(notifyCalls, [], "no notification for a failed commit");
  });
});

function publishViewOf(messages: HostMessage[]): void {
  const snapshot = project(messages, []);
  const { items } = fold(snapshot, stateOf());
  const numbered = numberView(
    items,
    (ordinal) => snapshot.messages[ordinal].hidden,
  );
  const activeMessages = PARSED_CONFIG.activeMessages;
  const activeTokens = PARSED_CONFIG.activeTokens;
  assert.ok(activeMessages !== undefined && activeTokens !== undefined);
  runtime.publishRoundView(TEST_SESSION_ID, {
    projection: snapshot,
    numbered,
    protection: buildProtectionMap(
      snapshot.messages,
      activeMessages,
      activeTokens,
    ),
  });
}

function sourceHost(options: { history?: HostMessage[]; calls?: number[] }): {
  host: ToolHost;
  fetchHistory?: HistoryFetcher;
  notifyCalls: string[];
} {
  const notifyCalls: string[] = [];
  const host: ToolHost = {
    async notify(): Promise<void> {
      notifyCalls.push("notify");
    },
  };
  const fetchHistory: HistoryFetcher | undefined =
    options.history === undefined
      ? undefined
      : async (): Promise<Projection> => {
          options.calls?.push(1);
          return project(options.history ?? [], []);
        };
  return {
    host,
    ...(fetchHistory === undefined ? {} : { fetchHistory }),
    notifyCalls,
  };
}

describe("compress tool execute — permit lapses after the commit", () => {
  it("keeps the committed block and its view change", async () => {
    publishViewOf(makeMessages());
    const { host, notifyCalls } = sourceHost({});
    const controller = new AbortController();
    const stopping: ContextRuntime = {
      ...runtime,
      commit: async (p, change) => {
        const value = await runtime.commit(p, change);
        controller.abort();
        return value;
      },
    };
    const tool = createCompressTool(host, PARSED_CONFIG, stopping);

    const { text: result } = await tool.execute(
      { ranges: [makeRange(1, 9)] },
      call({ permit: permitFor(TEST_SESSION_ID, controller.signal) }),
    );

    assert.equal(stateOf().blocks.size, 1);
    assert.ok(result.includes("已压缩"));
    assert.equal(notifyCalls.length, 1);
    assert.equal(
      sessionState().pendingViewChange,
      true,
      "the committed call keeps its view change",
    );
  });
});

describe("compress tool execute — history source", () => {
  it("uses the published round view and never reads the host history", async () => {
    publishViewOf(makeMessages());
    const calls: number[] = [];
    const { host, fetchHistory, notifyCalls } = sourceHost({
      history: [],
      calls,
    });

    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);
    const { text: result } = await tool.execute(
      { ranges: [makeRange(1, 9)] },
      call(),
    );

    assert.equal(
      calls.length,
      0,
      "the cached round view must not re-read the host",
    );
    assert.equal(stateOf().blocks.size, 1);
    assert.equal(sessionState().pendingViewChange, true);
    assert.equal(notifyCalls.length, 1);
    assert.ok(result.includes("已压缩"));
  });

  it("falls back to the host history read when no round view exists", async () => {
    assert.equal(runtime.roundView(TEST_SESSION_ID), undefined);
    const calls: number[] = [];
    const { host, fetchHistory } = sourceHost({
      history: makeMessages(),
      calls,
    });

    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);
    const { text: result } = await tool.execute(
      { ranges: [makeRange(1, 9)] },
      call(),
    );

    assert.equal(calls.length, 1, "the fallback read runs once");
    assert.equal(stateOf().blocks.size, 1);
    assert.ok(result.includes("已压缩"));
  });

  it("fails closed with guidance when the cached view carries no protection map", async () => {
    const snapshot = project(makeMessages(), []);
    const { items } = fold(snapshot, stateOf());
    runtime.publishRoundView(TEST_SESSION_ID, {
      projection: snapshot,
      numbered: numberView(
        items,
        (ordinal) => snapshot.messages[ordinal].hidden,
      ),
    });
    const { host, notifyCalls } = sourceHost({});

    const tool = createCompressTool(host, PARSED_CONFIG, runtime);
    await assert.rejects(
      () => tool.execute({ ranges: [makeRange(1, 9)] }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /无法压缩/.test(err.message) &&
        /没有保护范围/.test(err.message),
    );
    assert.equal(
      stateOf().blocks.size,
      0,
      "state untouched — nothing was compressed",
    );
    assert.deepEqual(notifyCalls, [], "no notification for a refused call");
  });

  it("fails closed with guidance when neither a view nor a fallback exists", async () => {
    const { host, notifyCalls } = sourceHost({});

    const tool = createCompressTool(host, PARSED_CONFIG, runtime);
    await assert.rejects(
      () => tool.execute({ ranges: [makeRange(1, 9)] }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /无法压缩/.test(err.message) &&
        /当轮上下文视图/.test(err.message) &&
        /本轮内重试结果相同/.test(err.message),
    );
    assert.equal(
      stateOf().blocks.size,
      0,
      "state untouched — nothing was compressed",
    );
    assert.equal(
      sessionState().pendingViewChange,
      undefined,
      "no view change armed by a refused call",
    );
    assert.deepEqual(notifyCalls, [], "no notification for a refused call");
    assert.equal(
      sessionState().nudges?.pendingReclaimTokens,
      undefined,
      "a refused call books no reclaim credit",
    );
  });
});

describe("compress tool execute — happy path", () => {
  it("creates a block for a single range, flags the view change, persists, and notifies", async () => {
    const messages = makeMessages();
    const { host, fetchHistory, notifyCalls } = fakeHost(messages);

    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const { text: result } = await tool.execute(
      { ranges: [makeRange(1, 9)] },
      call(),
    );

    const block = firstBlock();
    assert.equal(block.status, "active");
    assert.equal(block.title, "执行命令主题");
    assert.equal(block.end - block.start, 9, "range [1, 10) covers 9 ordinals");

    assert.equal(sessionState().pendingViewChange, true);
    assert.equal(
      sessionState().pendingViewChange,
      true,
      "the flag is committed state, not a one-shot read",
    );

    assert.equal(
      sessionState().nudges?.pendingReclaimTokens,
      block.compressedTokens - block.summaryTokens,
      "booked reclaim equals what the block frees",
    );
    assert.ok(
      (sessionState().nudges?.pendingReclaimTokens ?? 0) > 0,
      "a landed compression books something",
    );

    const persisted = store.load(TEST_SESSION_ID);
    assert.equal(persisted.blocks.size, 1);
    assert.equal(persisted.blocks.get(1)?.status, "active");
    assert.equal(persisted.blocks.get(1)?.title, "执行命令主题");

    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0].sessionID, TEST_SESSION_ID);
    assert.ok(
      notifyCalls[0].text.includes("上下文压缩："),
      `expected "上下文压缩：" prefix in prompt, got: ${notifyCalls[0].text}`,
    );
    assert.ok(
      notifyCalls[0].text.includes("已压缩"),
      `expected "已压缩" in prompt, got: ${notifyCalls[0].text}`,
    );
    assert.ok(
      notifyCalls[0].text.includes("b1"),
      `expected block id in prompt, got: ${notifyCalls[0].text}`,
    );
    assert.ok(
      notifyCalls[0].text.includes("执行命令主题"),
      `expected title in prompt, got: ${notifyCalls[0].text}`,
    );

    assert.equal(typeof result, "string");
    assert.ok(!result.includes("\n"), "ToolResult must be a single line");
    assert.ok(
      !result.includes("用户请求执行命令"),
      "ToolResult must not include the summary body",
    );
    assert.ok(result.includes("已压缩"), "ToolResult should mention 已压缩");
    assert.ok(
      result.includes("上下文压缩："),
      "ToolResult should carry the 上下文压缩 prefix",
    );
    assert.ok(result.includes("b1"), "ToolResult should include the block id");
    assert.ok(
      result.includes("执行命令主题"),
      "ToolResult should include the title",
    );
  });

  it("creates N blocks for N ranges in one call — single persist, single notify", async () => {
    const messages = makeMessages();
    const { host, fetchHistory, notifyCalls } = fakeHost(messages);

    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const { text: result } = await tool.execute(
      {
        ranges: [makeRange(1, 5, "主题一"), makeRange(6, 9, "主题二")],
      },
      call(),
    );

    const state = sessionState();
    assert.equal(state.blocks.size, 2);
    assert.equal(state.blocks.get(1)?.title, "主题一");
    assert.equal(
      (state.blocks.get(1)?.end ?? 0) - (state.blocks.get(1)?.start ?? 0),
      5,
    );
    assert.equal(state.blocks.get(2)?.title, "主题二");
    assert.equal(
      (state.blocks.get(2)?.end ?? 0) - (state.blocks.get(2)?.start ?? 0),
      4,
    );
    assert.equal(state.pendingViewChange, true);

    const persisted = store.load(TEST_SESSION_ID);
    assert.equal(persisted.blocks.size, 2);
    assert.equal(persisted.blocks.get(2)?.status, "active");

    assert.equal(notifyCalls.length, 1, "single notification for the batch");
    assert.ok(notifyCalls[0].text.includes("已压缩 2 个范围"));
    assert.ok(notifyCalls[0].text.includes("b1、b2"));

    assert.equal(typeof result, "string");
    assert.ok(!result.includes("\n"));
    assert.ok(result.includes("已压缩 2 个范围"));
    assert.ok(result.includes("b1、b2"));
    assert.ok(!result.includes("用户请求执行命令"));
  });

  it("accepts a title of exactly 80 characters", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const title = "超".repeat(80);
    const { text: result } = await tool.execute(
      { ranges: [makeRange(1, 9, title)] },
      call(),
    );

    const state = sessionState();
    assert.equal(state.blocks.size, 1, "exactly one block expected");
    assert.equal(state.blocks.get(1)?.title, title);
    assert.equal(typeof result, "string");
    assert.ok(result.includes(title), "ToolResult should include the title");
  });
});

describe("compress tool execute — protection gates", () => {
  it("rejects a range containing a user instruction", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () => tool.execute({ ranges: [makeRange(0, 5)] }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /用户指令/.test(err.message) &&
        /所有非隐藏用户指令都受保护/.test(err.message),
    );
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });
});

describe("compress tool execute — error paths", () => {
  it("rejects more ranges than max_ranges with a loud batch-guidance error", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const ranges = Array.from({ length: 9 }, () => makeRange(1, 2));
    await assert.rejects(
      () => tool.execute({ ranges }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /9/.test(err.message) &&
        /8/.test(err.message) &&
        /分批/.test(err.message),
    );

    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("rejects an empty ranges array", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () => tool.execute({ ranges: [] }, call()),
      /不能为空/,
    );
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("rejects a missing or non-array ranges argument", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(() => tool.execute({}, call()), /ranges/);
    await assert.rejects(
      () => tool.execute({ ranges: "m1" }, call()),
      /ranges/,
    );
    await assert.rejects(() => tool.execute(null, call()), /ranges/);
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("propagates the unknown-ref guidance error naming the range index", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () =>
        tool.execute(
          {
            ranges: [makeRange(1, 6), { ...makeRange(6, 9), fromRef: "m9999" }],
          },
          call(),
        ),
      (err: unknown) =>
        err instanceof Error &&
        /第 2 个范围/.test(err.message) &&
        /不存在/.test(err.message),
    );
  });

  it("propagates the reversed-order guidance error naming the range index", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () =>
        tool.execute(
          {
            ranges: [
              makeRange(1, 6),
              {
                fromRef: refFor(9),
                toRef: refFor(1),
                title: "主题",
                summary: "摘要",
              },
            ],
          },
          call(),
        ),
      (err: unknown) =>
        err instanceof Error &&
        /第 2 个范围/.test(err.message) &&
        /顺序颠倒/.test(err.message),
    );
  });

  it("rejects overlapping ranges naming both indices", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () =>
        tool.execute({ ranges: [makeRange(1, 6), makeRange(4, 9)] }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /第 2 个范围/.test(err.message) &&
        /第 1 个范围/.test(err.message) &&
        /重叠/.test(err.message),
    );
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("rejects an empty title in a specific range naming that range", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () =>
        tool.execute(
          {
            ranges: [makeRange(1, 6), makeRange(6, 9, "   ")],
          },
          call(),
        ),
      (err: unknown) =>
        err instanceof Error &&
        /第 2 个范围/.test(err.message) &&
        /不能为空/.test(err.message) &&
        /80/.test(err.message),
    );
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("rejects a title longer than 80 characters with a loud Chinese guidance error", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const longTitle = "超".repeat(81);
    await assert.rejects(
      () => tool.execute({ ranges: [makeRange(1, 9, longTitle)] }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /过长/.test(err.message) &&
        /80/.test(err.message),
    );
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("rejects titles containing newlines or control characters with a loud single-line guidance error", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const badTitles = [
      "foo\nbar",
      "foo\rbar",
      "foo\x07bar",
      "foo\x85bar",
      "foo\x9fbar",
    ];
    for (const title of badTitles) {
      await assert.rejects(
        () => tool.execute({ ranges: [makeRange(1, 9, title)] }, call()),
        (err: unknown) =>
          err instanceof Error &&
          /单行/.test(err.message) &&
          /控制字符/.test(err.message),
      );
      const state = sessionState();
      assert.equal(state.blocks.size, 0);
    }
  });

  it("rejects titles containing three or more consecutive hyphens with a loud Chinese guidance error", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    const badTitles = ["foo---bar", "----", "a--b---c--d"];
    for (const title of badTitles) {
      await assert.rejects(
        () => tool.execute({ ranges: [makeRange(1, 9, title)] }, call()),
        (err: unknown) =>
          err instanceof Error &&
          /连字符/.test(err.message) &&
          /---/.test(err.message),
      );
      const state = sessionState();
      assert.equal(state.blocks.size, 0);
    }
  });

  it("rejects non-string fields inside a range item before core validation", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);
    const cases: Array<{ name: string; item: Record<string, unknown> }> = [
      {
        name: "fromRef",
        item: { fromRef: 1, toRef: refFor(9), title: "主题", summary: "摘要" },
      },
      {
        name: "toRef",
        item: {
          fromRef: refFor(1),
          toRef: null,
          title: "主题",
          summary: "摘要",
        },
      },
      {
        name: "title",
        item: {
          fromRef: refFor(1),
          toRef: refFor(9),
          title: { text: "主题" },
          summary: "摘要",
        },
      },
      {
        name: "summary",
        item: {
          fromRef: refFor(1),
          toRef: refFor(9),
          title: "主题",
          summary: false,
        },
      },
    ];

    for (const item of cases) {
      await assert.rejects(
        () => tool.execute({ ranges: [item.item] }, call()),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes(item.name) &&
          /字符串/.test(err.message),
      );
      const state = sessionState();
      assert.equal(state.blocks.size, 0);
    }
  });

  it("rejects a non-object range item naming the range index", async () => {
    const messages = makeMessages();
    const { host, fetchHistory } = fakeHost(messages);
    const tool = createCompressTool(host, PARSED_CONFIG, runtime, fetchHistory);

    await assert.rejects(
      () => tool.execute({ ranges: ["m1"] }, call()),
      (err: unknown) =>
        err instanceof Error &&
        /第 1 个范围/.test(err.message) &&
        /格式错误/.test(err.message),
    );
    const state = sessionState();
    assert.equal(state.blocks.size, 0);
  });

  it("throws a loud config error when active_messages is missing (defensive)", async () => {
    const hooks = composeToolHooks(
      {},
      {
        dedup: {},
        purgeErrors: {},
        activeTokens: 20000,
        compress: {
          thresholdTokens: 2000,
          maxRanges: 8,
        },
      },
      ["compress"],
    );
    assert.ok(hooks?.compress);

    await assert.rejects(
      () => hooks.compress.execute({ ranges: [makeRange(1, 9)] }, call()),
      /active_messages/,
    );
  });

  it("throws a loud config error when active_tokens is missing (defensive)", async () => {
    const hooks = composeToolHooks(
      {},
      {
        dedup: {},
        purgeErrors: {},
        activeMessages: 20,
        compress: {
          thresholdTokens: 2000,
          maxRanges: 8,
        },
      },
      ["compress"],
    );
    assert.ok(hooks?.compress);

    await assert.rejects(
      () => hooks.compress.execute({ ranges: [makeRange(1, 9)] }, call()),
      /active_tokens/,
    );
  });

  it("still returns the result when the ignored notification fails (best-effort)", async () => {
    const messages = makeMessages();
    const { host: baseHost, fetchHistory } = fakeHost(messages);
    const notifyErrorHost: ToolHost = {
      ...baseHost,
      notify: async () => {
        throw new Error("notify rejected");
      },
    };
    const tool = createCompressTool(
      notifyErrorHost,
      PARSED_CONFIG,
      runtime,
      fetchHistory,
    );

    const { text: result } = await tool.execute(
      { ranges: [makeRange(1, 9)] },
      call(),
    );

    const state = sessionState();
    assert.equal(state.blocks.size, 1);
    assert.ok(result.includes("已压缩"));
  });
});

describe("compress tool registration gate", () => {
  it("compress absent from the profile tools list -> not in ToolEditor", () => {
    const { client } = mockClient([]);
    const hooks = composeToolHooks(client, { dedup: {}, purgeErrors: {} }, []);
    assert.equal(hooks, undefined);
  });

  it("decompress only in the list -> compress stays unregistered", () => {
    const { client } = mockClient([]);
    const hooks = composeToolHooks(client, { dedup: {}, purgeErrors: {} }, [
      "decompress",
    ]);
    assert.ok(hooks !== undefined, "decompress tool registers");
    assert.equal(hooks.compress, undefined);
  });

  it("compress in the profile tools list → registered with an executable", () => {
    const { client } = mockClient([]);
    const hooks = composeToolHooks(client, { dedup: {}, purgeErrors: {} }, [
      "compress",
    ]);
    assert.ok(hooks !== undefined);
    assert.ok(hooks.compress);
    assert.equal(typeof hooks.compress.execute, "function");
  });

  it("registers the ranges-array JSON Schema for OpenCode native tool loading", () => {
    const { client } = mockClient([]);
    const hooks = composeToolHooks(client, { dedup: {}, purgeErrors: {} }, [
      "compress",
    ]);

    assert.ok(hooks?.compress);
    const compressArgs = (
      hooks.compress as unknown as { args: CompressArgsSchema }
    ).args;
    assert.ok(compressArgs.ranges, "ranges arg must be present");
    assert.equal(compressArgs.ranges.type, "array");
    assert.equal(compressArgs.ranges.items.type, "object");
    assert.deepEqual(compressArgs.ranges.items.required, [
      "fromRef",
      "toRef",
      "title",
      "summary",
    ]);
    for (const field of ["fromRef", "toRef", "title", "summary"] as const) {
      assert.equal(compressArgs.ranges.items.properties[field].type, "string");
    }
  });

  it("carries the batch compress contract across description and args", () => {
    const { client } = mockClient([]);
    const hooks = composeToolHooks(client, { dedup: {}, purgeErrors: {} }, [
      "compress",
    ]);

    assert.ok(hooks?.compress);
    const tool = hooks.compress;
    const args = (tool as unknown as { args: CompressArgsSchema }).args;
    assert.ok(
      tool.description.includes("不再需要逐字保留"),
      "description must state that verbatim retention is unnecessary for the compressed ranges",
    );
    assert.ok(
      tool.description.includes("独立的主题"),
      "description must require each range to be an independent topic",
    );
    assert.ok(
      tool.description.includes("压缩范围不能有重叠"),
      "description must forbid overlapping ranges",
    );
    assert.ok(
      tool.description.includes("端点使用当轮视图的行号") &&
        tool.description.includes("两端都包含"),
      "description must state the ref address space and that both endpoints are inclusive",
    );
    assert.ok(
      tool.description.includes("行号仅对当轮有效"),
      "description must state that line refs are round-scoped",
    );
    assert.ok(
      tool.description.includes("引用压缩块摘要行会把整个块纳入范围"),
      "description must state that a summary-line ref pulls in the whole block",
    );
    assert.ok(
      args.ranges.description.includes("{fromRef, toRef, title, summary}"),
      "ranges arg must state the per-item fields",
    );
    assert.ok(
      args.ranges.description.includes("整批不生效") &&
        args.ranges.description.includes("全部失败范围"),
      "ranges arg must state batch atomicity and that all failures are listed",
    );
    assert.ok(
      args.ranges.items.description.includes("一段连续的历史消息"),
      "items arg must describe a contiguous run of history",
    );
    assert.ok(
      args.ranges.items.properties.fromRef.description.includes("起点行号"),
      "fromRef arg must point at the starting line number",
    );
    assert.ok(
      args.ranges.items.properties.fromRef.description.includes(
        "该消息及其之后的内容会被压缩",
      ),
      "fromRef arg must state that the message and everything after it gets compressed",
    );
    assert.ok(
      args.ranges.items.properties.toRef.description.includes("终点行号"),
      "toRef arg must point at the ending line number",
    );
    assert.ok(
      args.ranges.items.properties.toRef.description.includes(
        "该消息及其之前的内容会被压缩",
      ),
      "toRef arg must state that the message and everything before it gets compressed",
    );
    assert.ok(
      args.ranges.items.properties.title.description.includes(
        "不超过 80 字符的单行",
      ),
      "title arg must state the single-line 80-character limit",
    );
    assert.ok(
      args.ranges.items.properties.summary.description.includes(
        "替换压缩范围内的原文",
      ),
      "summary arg must state the original-text replacement role",
    );
  });
});

describe("V2 tool registration & primary-only context gate", () => {
  it("registers compress + decompress in ToolEditor and filters them for non-primary agents", async () => {
    const { publication, fake } = await makePlugin();
    try {
      assert.ok(fake.tools.has("compress"));
      assert.ok(fake.tools.has("decompress"));

      const contextHook = fake.getContextHook();
      assert.ok(contextHook);

      const primaryEvent = {
        sessionID: "s-primary" as any,
        agent: "dolphin" as any,
        model: {
          providerID: "anthropic" as any,
          id: "claude-sonnet-4-5" as any,
        },
        system: [],
        options: {},
        tools: {
          bash: { description: "bash", input: {} },
          edit: { description: "edit", input: {} },
          compress: { description: "compress", input: {} },
          decompress: { description: "decompress", input: {} },
        },
        messages: [],
      };
      await contextHook(primaryEvent);
      assert.deepEqual(Object.keys(primaryEvent.tools).sort(), [
        "bash",
        "compress",
        "decompress",
        "edit",
      ]);

      const subagentEvent = {
        ...primaryEvent,
        sessionID: "s-sub" as any,
        agent: "beaver" as any,
        tools: { ...primaryEvent.tools },
      };
      await contextHook(subagentEvent);
      assert.deepEqual(Object.keys(subagentEvent.tools).sort(), [
        "bash",
        "edit",
      ]);
    } finally {
      await publication.cleanup();
    }
  });
});

describe("compress tool unsupported host", () => {
  it("is skipped by the composition when the host has no tool services", () => {
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: [],
      tools: ["compress"],
      commands: [],
    };

    const result = composeForTest(profile, [compressUnit], {
      limits: {},
      contextConfig: PARSED_CONFIG,
      directory: "",
      resolveAgent: () => undefined,
      contextRuntime: runtime,
      toolHost: undefined,
    });

    assert.deepEqual(result.tools, {});
    assert.deepEqual(result.report.skipped, [
      { name: "compress", missing: ["toolHost"] },
    ]);
  });

  it("wires optional fetchHistory capability into cold-session compression", async () => {
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: [],
      tools: ["compress"],
      commands: [],
    };
    const { host, fetchHistory } = fakeHost(makeMessages());
    const result = composeForTest(profile, [compressUnit], {
      limits: {},
      contextConfig: PARSED_CONFIG,
      directory: "",
      resolveAgent: () => undefined,
      contextRuntime: runtime,
      toolHost: host,
      fetchHistory,
    });

    assert.ok(result.tools.compress);
    const { text } = await result.tools.compress.execute(
      { ranges: [makeRange(1, 9)] },
      call(),
    );
    assert.ok(text.includes("已压缩"));
  });
});
