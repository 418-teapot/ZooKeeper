import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createV1Adapter } from "../../adapters/opencode/adapter.js";
import type {
  ContextPruningConfig,
  ModeProfile,
} from "../../core/config-types.js";
import type { HostAdapter, HostMessage } from "../../core/context/lens.js";
import { project } from "../../core/context/lens.js";
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../../core/context/message-parts.js";
import { creditReclaim } from "../../core/context/nudge.js";
import {
  contextPruningTransformHandler,
  handleContextPruning,
} from "../../core/context/pipeline.js";
import {
  type ContextRuntime,
  createContextRuntime,
  type RuntimeFlaggedState,
} from "../../core/context/runtime.js";
import {
  computeSpanHash,
  contentFingerprint,
} from "../../core/context/spanhash.js";
import { allocateBlockId, markKey } from "../../core/context/state.js";
import { createStateStore } from "../../core/context/store.js";
import type { Capabilities } from "../../core/ports/index.js";
import type { ToastPayload, ToolHost } from "../../core/ports/tool-host.js";
import {
  createSessionAgentResource,
  SessionAgentRegistry,
} from "../../core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
} from "../../core/session/resources.js";
import { REGISTRY } from "../../registry.js";
import {
  assembleForTest,
  composeForTest,
  facts,
} from "../../testkits/compose.js";
import { permitFor } from "../../testkits/context-runtime.js";
import { makeTmpDir } from "../../testkits/tmp.js";
import { _getBufferForTesting, _resetForTesting } from "../../utils/logger.js";
import { unit } from "./index.js";

interface TestMessageEntry {
  info: {
    role: string;
    id: string;
    sessionID?: string;
    tokens?: TestTokenInfo;
    synthetic?: boolean;
    ignored?: boolean;
  };
  parts: unknown[];
}

interface TestTokenInfo {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

const adapter = createV1Adapter();

const storeDir = makeTmpDir("zoo-context-hook");
const store = createStateStore(storeDir);
let runtime: ContextRuntime = createContextRuntime(store);

beforeEach(() => {
  runtime = createContextRuntime(store);
});

after(() => {
  rmSync(storeDir, { recursive: true, force: true });
});

function stateOf(sessionID: string): RuntimeFlaggedState {
  const state = runtime.read(permitFor(sessionID), (draft) => draft);
  if (state === undefined) throw new Error(`no committed state: ${sessionID}`);
  return state;
}

function setLimit(sessionID: string, context: number, modelId: string): void {
  runtime.setModelLimit(permitFor(sessionID), context, modelId);
}

async function armViewChange(sessionID: string): Promise<void> {
  await runtime.commit(permitFor(sessionID), (state) => {
    state.pendingViewChange = true;
  });
}

function viewChangePending(sessionID: string): boolean {
  return (
    runtime.read(permitFor(sessionID), (state) => state.pendingViewChange) ===
    true
  );
}

function deleteSession(sessionID: string) {
  return createSessionResourceCatalog([
    ...contextSessionResources(runtime),
    createSessionAgentResource(new SessionAgentRegistry()),
  ]).delete(sessionID);
}

function fixtureSessionID(messages: unknown): string {
  const first = Array.isArray(messages) ? (messages[0] as any) : undefined;
  const id = first?.info?.sessionID;
  return typeof id === "string" && id !== "" ? id : "sess-unattributed";
}

async function transform(
  handlerAdapter: HostAdapter<unknown>,
  messages: unknown,
  config: ContextPruningConfig,
  notify?: (text: string) => void,
  hasCompressTool?: boolean,
  toast?: (payload: ToastPayload) => void,
  sessionID?: string,
): Promise<unknown> {
  const result = await contextPruningTransformHandler(
    runtime,
    permitFor(sessionID ?? fixtureSessionID(messages)),
    handlerAdapter,
    messages,
    config,
    notify,
    hasCompressTool,
    toast,
  );
  if (Array.isArray(messages) && Array.isArray(result) && result !== messages) {
    messages.splice(0, messages.length, ...result);
  }
  return result;
}

function transformOutput(
  output: { messages: unknown },
  config: ContextPruningConfig,
  toolHost: ToolHost | undefined,
  hasCompressTool: boolean | undefined,
  handlerAdapter: HostAdapter<unknown>,
): Promise<void> {
  return handleContextPruning(
    runtime,
    permitFor(fixtureSessionID(output.messages)),
    output,
    config,
    toolHost,
    hasCompressTool,
    handlerAdapter,
  );
}

const TEST_SESSION_IDS = [
  "sess-persist-roundtrip",
  "sess-release-notify",
  "sess-release-editless",
  "sess-release-placeholder-replay",
  "sess-release-below",
  "sess-protection-tail",
  "sess-protection-release",
  "sess-log-effective",
  "sess-release-forced",
  "sess-nudge-basic",
  "sess-nudge-window-plain",
  "sess-nudge-window-folded",
  "sess-nudge-reclaim-credit",
  "sess-nudge-no-section",
  "sess-nudge-no-tool",
  "sess-nudge-toast",
  "sess-nudge-toast-urgent",
  "sess-toast-wire",
  "sess-toast-wire-noui",
  "sess-dedup-marked",
  "sess-dedup-gated",
  "sess-dedup-pending",
  "sess-dedup-model-control",
  "sess-dedup-no-model-limit",
  "sess-purge-control",
  "sess-purge-no-min-messages",
  "sess-pure-mock",
  "sess-round-view",
  "sess-stale-expiry",
  "sess-terminal-view-change",
  "sess-cleanup-bypass",
  "sess-cleanup-control",
];

afterEach(() => {
  for (const sid of TEST_SESSION_IDS) {
    store.delete(sid);
  }
  _resetForTesting();
});

function textPart(
  text: string,
  ignored = false,
): { type: string; text: string; ignored?: boolean } {
  return { type: "text", text, ...(ignored ? { ignored: true } : {}) };
}

function toolPart(
  output: string,
  input?: unknown,
  status?: string,
): {
  type: string;
  callID: string;
  tool: string;
  state: { input: unknown; output: string; status?: string };
} {
  return {
    type: "tool",
    callID: `call-${Math.random().toString(36).slice(2, 8)}`,
    tool: "bash",
    state: {
      input: input ?? "",
      output,
      ...(status ? { status } : {}),
    },
  };
}

function msg(
  role: string,
  id: string,
  parts: unknown[],
  sessionID?: string,
  tokens?: TestTokenInfo,
): TestMessageEntry {
  return {
    info: {
      role,
      id,
      ...(sessionID ? { sessionID } : {}),
      ...(tokens ? { tokens } : {}),
    },
    parts: parts as TestMessageEntry["parts"],
  };
}

const LONG_OUTPUT = "x".repeat(2000);

const FAILED_INPUT = "very long command ".repeat(50);

const MODEL_LIMIT = 1_000_000;

const NO_PROTECTION = {
  activeMessages: 0,
  activeTokens: 0,
  compress: {},
};

describe("block staleness (span-hash invalidation)", () => {
  const turn = (sessionID: string, firstText: string): TestMessageEntry[] => [
    msg("user", "u1", [textPart(firstText)], sessionID),
    msg("assistant", "a1", [toolPart("first call output")]),
    msg("user", "u2", [textPart("again")], sessionID),
  ];

  function seedBlock(sessionID: string, hashing: TestMessageEntry[]): void {
    const state = stateOf(sessionID);
    state.blocks.set(1, {
      start: 0,
      end: 2,
      title: "会话开场",
      summary: "packed summary",
      spanHash: computeSpanHash(adapter.history(hashing), 0, 2),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
  }

  const NO_PRODUCERS = { dedup: {}, purgeErrors: {} };

  it("folds while the span validates, then expands once it does not", async () => {
    const sessionID = "sess-stale-expiry";
    seedBlock(sessionID, turn(sessionID, "hello"));

    const roundOne = turn(sessionID, "hello");
    await transform(adapter, roundOne, NO_PRODUCERS);
    assert.equal(roundOne[0].info.synthetic, true, "block folds while valid");
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "active");

    const roundTwo = turn(sessionID, "rewritten opening");
    await transform(adapter, roundTwo, NO_PRODUCERS);

    assert.equal(
      roundTwo[0].info.synthetic,
      undefined,
      "the invalidated interval expands back into originals",
    );
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
  });

  it("keeps the record addressable — retained in the map with its text", async () => {
    const sessionID = "sess-stale-expiry";
    seedBlock(sessionID, turn(sessionID, "hello"));
    await transform(adapter, turn(sessionID, "hello"), NO_PRODUCERS);

    await transform(
      adapter,
      turn(sessionID, "rewritten opening"),
      NO_PRODUCERS,
    );

    const state = stateOf(sessionID);
    const block = state.blocks.get(1);
    assert.ok(block !== undefined, "the record is not deleted");
    assert.equal(block.title, "会话开场");
    assert.equal(block.summary, "packed summary");
    assert.deepEqual([block.start, block.end], [0, 2]);
    assert.equal(state.blocks.size, 1);
  });

  it("logs the transition with the interval and both hashes", async () => {
    const sessionID = "sess-stale-expiry";
    seedBlock(sessionID, turn(sessionID, "hello"));
    await transform(adapter, turn(sessionID, "hello"), NO_PRODUCERS);
    const before = _getBufferForTesting().length;

    await transform(
      adapter,
      turn(sessionID, "rewritten opening"),
      NO_PRODUCERS,
    );

    const entry = _getBufferForTesting()
      .slice(before)
      .find((e) => e.event === "compress_block_stale") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "compress_block_stale logged for the invalidated block");
    assert.equal(entry.blockId, 1);
    assert.equal(entry.start, 0);
    assert.equal(entry.end, 2);
    assert.equal(entry.reason, "hash-mismatch");
    assert.equal(entry.title, "会话开场");
    assert.equal(entry.historyLength, 3);
    assert.equal(typeof entry.storedHash, "string");
    assert.equal(typeof entry.currentHash, "string");
    assert.notEqual(entry.storedHash, entry.currentHash);
  });

  it("reports a reason instead of a hash when the span is out of bounds", async () => {
    const sessionID = "sess-stale-expiry";
    seedBlock(sessionID, turn(sessionID, "hello"));
    const before = _getBufferForTesting().length;

    const truncated = [msg("user", "u1", [textPart("hello")], sessionID)];
    await transform(adapter, truncated, NO_PRODUCERS);

    const entry = _getBufferForTesting()
      .slice(before)
      .find((e) => e.event === "compress_block_stale") as
      | Record<string, unknown>
      | undefined;
    assert.ok(entry, "the out-of-bounds block is reported stale");
    assert.equal(entry.reason, "out-of-bounds");
    assert.equal(typeof entry.storedHash, "string");
    assert.equal(entry.currentHash, null, "no hash is defined for the span");
    assert.equal(entry.historyLength, 1);
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
  });

  it("never re-ages a stale block in later rounds", async () => {
    const sessionID = "sess-stale-expiry";
    seedBlock(sessionID, turn(sessionID, "hello"));
    await transform(
      adapter,
      turn(sessionID, "rewritten opening"),
      NO_PRODUCERS,
    );
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
    const before = _getBufferForTesting().length;

    await transform(
      adapter,
      turn(sessionID, "rewritten opening"),
      NO_PRODUCERS,
    );

    assert.equal(
      _getBufferForTesting()
        .slice(before)
        .filter((e) => e.event === "compress_block_stale").length,
      0,
      "a terminal block is never re-validated or re-reported",
    );
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
  });

  it("allocates a fresh id for the next block instead of reusing b1", async () => {
    const sessionID = "sess-stale-expiry";
    seedBlock(sessionID, turn(sessionID, "hello"));
    await transform(
      adapter,
      turn(sessionID, "rewritten opening"),
      NO_PRODUCERS,
    );

    const state = stateOf(sessionID);
    assert.equal(allocateBlockId(state), 2);
    assert.equal(state.blocks.get(1)?.status, "stale");
  });
});

describe("retained terminal blocks do not force every release", () => {
  const sessionID = "sess-terminal-view-change";

  const turn = (firstText: string): TestMessageEntry[] => [
    msg("user", "u1", [textPart(firstText)], sessionID),
    msg("assistant", "a1", [toolPart("first call output")]),
    msg("user", "u2", [textPart("again")], sessionID),
  ];

  function seedPendingMark(): void {
    stateOf(sessionID).marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: "first call output",
      contentHash: contentFingerprint("first call output"),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });
  }

  function releasedLog(since: number): Record<string, unknown>[] {
    return _getBufferForTesting()
      .slice(since)
      .filter((e) => e.event === "marks_released") as Record<string, unknown>[];
  }

  it("arms the bypass for the expiry round only", async () => {
    const config = { ...NO_PROTECTION, dedup: {}, purgeErrors: {} };
    const state = stateOf(sessionID);
    state.blocks.set(1, {
      start: 0,
      end: 2,
      summary: "packed summary",
      spanHash: computeSpanHash(adapter.history(turn("hello")), 0, 2),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });

    seedPendingMark();
    let watermark = _getBufferForTesting().length;
    await transform(adapter, turn("hello"), config);
    assert.equal(releasedLog(watermark).length, 0, "gate closed, no bypass");

    watermark = _getBufferForTesting().length;
    await transform(adapter, turn("rewritten opening"), config);
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
    assert.equal(releasedLog(watermark).length, 0, "the flag lands next turn");

    watermark = _getBufferForTesting().length;
    await transform(adapter, turn("rewritten opening"), config);
    const forced = releasedLog(watermark);
    assert.equal(forced.length, 1, "the armed bypass flushed the mark");
    assert.equal(forced[0].forced, "view_change");

    seedPendingMark();
    watermark = _getBufferForTesting().length;
    await transform(adapter, turn("rewritten opening"), config);
    assert.equal(stateOf(sessionID).blocks.size, 1, "the record is retained");
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
    assert.equal(
      releasedLog(watermark).length,
      0,
      "a retained terminal block is not a view change",
    );
  });

  it("treats a terminal record in the map as steady state every round", async () => {
    const config = { ...NO_PROTECTION, dedup: {}, purgeErrors: {} };
    const state = stateOf(sessionID);
    state.blocks.set(1, {
      start: 0,
      end: 2,
      summary: "packed summary",
      spanHash: computeSpanHash(adapter.history(turn("hello")), 0, 2),
      status: "consumed",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });

    for (const round of ["first", "second"]) {
      seedPendingMark();
      const watermark = _getBufferForTesting().length;
      await transform(adapter, turn("hello"), config);
      assert.equal(
        releasedLog(watermark).length,
        0,
        `${round} round over a retained block must not force a flush`,
      );
      assert.equal(state.blocks.size, 1, "the record survives the round");
      assert.equal(state.blocks.get(1)?.status, "consumed");
    }
  });
});

describe("a session deletion drops a bypass armed by the fold", () => {
  const turnFor = (
    sessionID: string,
    firstText: string,
  ): TestMessageEntry[] => [
    msg("user", "u1", [textPart(firstText)], sessionID),
    msg("assistant", "a1", [toolPart("first call output")]),
    msg("user", "u2", [textPart("again")], sessionID),
  ];

  async function armBypass(sessionID: string): Promise<void> {
    const state = stateOf(sessionID);
    state.blocks.set(1, {
      start: 0,
      end: 2,
      summary: "packed summary",
      spanHash: computeSpanHash(
        adapter.history(turnFor(sessionID, "hello")),
        0,
        2,
      ),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
    await transform(adapter, turnFor(sessionID, "rewritten opening"), {
      dedup: {},
      purgeErrors: {},
    });
    assert.equal(
      stateOf(sessionID).blocks.get(1)?.status,
      "stale",
      "the span went stale",
    );
  }

  it("leaves no armed flag behind once the session is deleted", async () => {
    await armBypass("sess-cleanup-control");
    assert.equal(
      viewChangePending("sess-cleanup-control"),
      true,
      "the fold armed the bypass",
    );

    await armBypass("sess-cleanup-bypass");
    await deleteSession("sess-cleanup-bypass");
    assert.equal(
      viewChangePending("sess-cleanup-bypass"),
      false,
      "a session deletion must drop the fold-armed bypass",
    );
  });
});

describe("robustness", () => {
  it("is a no-op for null messages", async () => {
    assert.equal(await transform(adapter, null, {}), null);
  });

  it("is a no-op for undefined messages", async () => {
    assert.equal(await transform(adapter, undefined, {}), undefined);
  });

  it("is a no-op for an empty array", async () => {
    assert.deepEqual(await transform(adapter, [], {}), []);
  });

  it("addresses the permit's session although the messages name none", async () => {
    const messages = [msg("user", "u1", [textPart("hi")])];
    const result = (await transform(adapter, messages, {
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: { minMessages: 20, thresholdContext: 100000 },
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
    })) as TestMessageEntry[];
    assert.equal(result.length, 1, "no synthetic message is appended");
    assert.ok(
      runtime.roundView("sess-unattributed"),
      "the admitted session owns the published view",
    );
  });

  it("is a no-op for a lapsed permit", async () => {
    const sessionID = "sess-lapsed";
    const messages = [msg("user", "u1", [textPart("hi")], sessionID)];
    const controller = new AbortController();
    controller.abort();
    const result = await contextPruningTransformHandler(
      runtime,
      permitFor(sessionID, controller.signal),
      adapter,
      messages,
      {},
    );
    assert.equal(result, messages, "the input conversation is unchanged");
    assert.equal(runtime.roundView(sessionID), undefined);
  });

  it("tolerates a null first message", async () => {
    const messages = [null, msg("user", "u2", [textPart("hi")])];
    const result = await transform(
      adapter,
      messages as unknown as TestMessageEntry[],
      {},
    );
    assert.ok(Array.isArray(result));
  });

  it("tolerates messages with null parts and stateless tool parts", async () => {
    const sessionID = "sess-robust-parts";
    const messages = [
      msg("user", "u1", [textPart("do it")], sessionID),
      {
        info: { role: "assistant", id: "a1", sessionID },
        parts: [null, { type: "tool" }, { type: "text", text: "ok" }],
      } as unknown as TestMessageEntry,
      msg("user", "u2", [null, textPart("again")], sessionID),
    ];
    const result = await transform(adapter, messages, {
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    });
    assert.equal((result as TestMessageEntry[]).length, 3);
  });
});

describe("persistence round-trip via the shared store", () => {
  it("restart keeps blocks folding and effective marks pruning", async () => {
    const sessionID = "sess-persist-roundtrip";

    const buildTurn = (): TestMessageEntry[] => [
      msg("user", "u1", [textPart("hello")], sessionID),
      msg("assistant", "a1", [toolPart("first call output")], undefined, {
        input: 6000,
        output: 200,
      }),
      msg("user", "u2", [textPart("again")], sessionID),
      msg("assistant", "a2", [toolPart(LONG_OUTPUT)]),
    ];

    const state = stateOf(sessionID);
    const turnOne = buildTurn();
    state.blocks.set(1, {
      start: 0,
      end: 2,
      summary: "packed",
      spanHash: computeSpanHash(adapter.history(turnOne), 0, 2),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
    state.marks.set(markKey(3, 1), {
      anchorOrdinal: 3,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: true,
      markedAt: 1000,
    });

    const turnOneMessages = buildTurn();
    await transform(adapter, turnOneMessages, {
      ...NO_PROTECTION,
      dedup: {},
      purgeErrors: {},
    });
    assert.equal(turnOneMessages.length, 3, "folded view materialized");
    assert.equal(turnOneMessages[0].info.synthetic, true);
    assert.equal(
      (turnOneMessages[0].parts?.[0] as { text?: string }).text,
      "[m1] [Block b1 · 2 条]\npacked",
      "summary message rendered with line ref",
    );

    runtime = createContextRuntime(store);

    const turnTwoMessages = buildTurn();
    await transform(adapter, turnTwoMessages, {
      ...NO_PROTECTION,
      dedup: {},
      purgeErrors: {},
    });
    assert.equal(turnTwoMessages.length, 3, "block still folds");
    assert.equal(turnTwoMessages[0].info.synthetic, true);
    const a2Part = turnTwoMessages[2].parts?.[0] as {
      state?: { output: string };
    };
    assert.ok(
      a2Part.state?.output.includes(PRUNED_TOOL_OUTPUT_REPLACEMENT),
      "effective mark still prunes the tool output after restart",
    );

    const reloaded = stateOf(sessionID);
    assert.equal(reloaded.blocks.size, 1, "block persisted");
    assert.equal(reloaded.marks.size, 1, "mark persisted");
    assert.equal(reloaded.marks.get(markKey(3, 1))?.effective, true);
  });
});

describe("release notification", () => {
  it("notifies exactly once with the cleanup wording on a batch release", async () => {
    const sessionID = "sess-release-notify";
    setLimit(sessionID, MODEL_LIMIT, "test-model");

    const buildTurn = (): TestMessageEntry[] => [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [toolPart(LONG_OUTPUT)], undefined, {
        input: 800000,
        output: 200,
      }),
    ];

    const notifyCalls: string[] = [];
    const notify = (text: string) => {
      notifyCalls.push(text);
    };
    const config = { ...NO_PROTECTION, releasedPercent: 0 };

    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });

    await transform(adapter, buildTurn(), config, notify);
    assert.equal(notifyCalls.length, 1, "notify called exactly once");

    const text = notifyCalls[0];
    assert.ok(
      text.includes("上下文清理"),
      "should contain the cleanup keyword",
    );
    assert.ok(text.includes("约回收"), "should use the 回收 verb");
    assert.ok(text.includes("1"), "should mention the mark count");

    const releaseLog = _getBufferForTesting().find(
      (e) => e.event === "marks_released",
    ) as Record<string, unknown> | undefined;
    assert.ok(releaseLog, "marks_released log event");
    assert.equal(releaseLog.releasedCount, 1);
    assert.equal(releaseLog.editCount, 1);
    assert.equal(releaseLog.editTokens, 400);
    assert.equal(releaseLog.promptTokens, 800000);
    assert.ok(
      !("forced" in releaseLog),
      "no forced field on a threshold release",
    );
  });

  it("reports no write and no notice when a flipped mark writes nothing", async () => {
    const sessionID = "sess-release-editless";
    setLimit(sessionID, MODEL_LIMIT, "test-model");

    const buildTurn = (): TestMessageEntry[] => [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [toolPart(LONG_OUTPUT)], undefined, {
        input: 800000,
        output: 200,
      }),
    ];

    const notifyCalls: string[] = [];
    const config = { ...NO_PROTECTION, releasedPercent: 0 };

    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: "vanished output",
      contentHash: contentFingerprint("vanished output"),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });

    const turn = buildTurn();
    await transform(adapter, turn, config, (t) => notifyCalls.push(t));

    assert.equal(notifyCalls.length, 0, "no notice without a written edit");
    const toolState = (turn[1]?.parts?.[0] as { state?: { output?: string } })
      .state;
    assert.ok(
      toolState?.output?.includes(LONG_OUTPUT),
      "the region stays as stored",
    );
    assert.ok(
      !toolState?.output?.includes(PRUNED_TOOL_OUTPUT_REPLACEMENT),
      "no placeholder was written",
    );
    assert.equal(
      stateOf(sessionID).marks.get(markKey(1, 1))?.effective,
      true,
      "the flip is independent of the write",
    );

    const releaseLog = _getBufferForTesting().find(
      (e) => e.event === "marks_released",
    ) as Record<string, unknown> | undefined;
    assert.ok(releaseLog, "marks_released log event");
    assert.equal(releaseLog.releasedCount, 1, "the flip is reported");
    assert.equal(releaseLog.releasedTokens, 400);
    assert.equal(releaseLog.editCount, 0, "no edit was written");
    assert.equal(releaseLog.editTokens, 0);
  });

  it("reports no write and no notice when the placeholder is already on the transcript", async () => {
    const sessionID = "sess-release-placeholder-replay";
    setLimit(sessionID, MODEL_LIMIT, "test-model");

    const buildTurn = (): TestMessageEntry[] => [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg(
        "assistant",
        "a1",
        [toolPart(PRUNED_TOOL_OUTPUT_REPLACEMENT)],
        undefined,
        { input: 800000, output: 200 },
      ),
    ];

    const notifyCalls: string[] = [];
    const config = { ...NO_PROTECTION, releasedPercent: 0 };

    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });

    await transform(adapter, buildTurn(), config, (t) => notifyCalls.push(t));

    assert.equal(notifyCalls.length, 0, "no notice without a changed region");
    assert.equal(
      stateOf(sessionID).marks.get(markKey(1, 1))?.effective,
      true,
      "the flip is independent of the write",
    );

    const releaseLog = _getBufferForTesting().find(
      (e) => e.event === "marks_released",
    ) as Record<string, unknown> | undefined;
    assert.ok(releaseLog, "marks_released log event");
    assert.equal(releaseLog.releasedCount, 1, "the flip is reported");
    assert.equal(releaseLog.releasedTokens, 400);
    assert.equal(releaseLog.editCount, 0, "the replay wrote no change");
    assert.equal(releaseLog.editTokens, 0);
  });

  it("keeps marks pending while the releasedPercent gate is closed", async () => {
    const sessionID = "sess-release-below";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    const buildTurn = (): TestMessageEntry[] => [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [toolPart(LONG_OUTPUT)], undefined, {
        input: 800000,
        output: 200,
      }),
    ];

    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });
    const config = { ...NO_PROTECTION };
    for (let turn = 0; turn < 2; turn++) {
      const notifyCalls: string[] = [];
      await transform(adapter, buildTurn(), config, (t) => notifyCalls.push(t));
      assert.equal(notifyCalls.length, 0, "no release without releasedPercent");
    }
    const marks = [...state.marks.values()];
    assert.equal(marks.length, 1, "the mark persists");
    assert.equal(marks[0]?.effective, false, "never released");
  });
});

describe("protection at effect time", () => {
  function buildTurn(sessionID: string): TestMessageEntry[] {
    return [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [toolPart(LONG_OUTPUT)], undefined, {
        input: 800000,
        output: 200,
      }),
    ];
  }

  function seedPendingMark(sessionID: string): void {
    stateOf(sessionID).marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });
  }

  function toolOutput(messages: TestMessageEntry[]): unknown {
    return (messages[1].parts?.[0] as { state?: { output?: unknown } })?.state
      ?.output;
  }

  it("keeps a pending mark in the active tail pending and unapplied", async () => {
    const sessionID = "sess-protection-tail";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    seedPendingMark(sessionID);
    const notifyCalls: string[] = [];
    const config = {
      activeMessages: 2,
      releasedPercent: 0,
      activeTokens: 0,
      compress: {},
    };
    const messages = buildTurn(sessionID);
    await transform(adapter, messages, config, (t) => notifyCalls.push(t));

    assert.equal(notifyCalls.length, 0, "no release notice");
    assert.equal(
      stateOf(sessionID).marks.get(markKey(1, 1))?.effective,
      false,
      "the mark stays pending",
    );
    assert.ok(
      !String(toolOutput(messages)).includes(PRUNED_TOOL_OUTPUT_REPLACEMENT),
      "the output keeps its text",
    );
  });

  it("re-applies an effective mark once its ordinal leaves the active tail", async () => {
    const sessionID = "sess-protection-release";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: true,
      markedAt: 1000,
    });

    const activeMessages = buildTurn(sessionID);
    await transform(adapter, activeMessages, {
      activeMessages: 2,
      activeTokens: 0,
      compress: {},
    });
    assert.ok(
      !String(toolOutput(activeMessages)).includes(
        PRUNED_TOOL_OUTPUT_REPLACEMENT,
      ),
      "a protected effective mark writes no placeholder",
    );
    assert.equal(
      stateOf(sessionID).marks.get(markKey(1, 1))?.effective,
      true,
      "the record is retained",
    );

    const unprotected = buildTurn(sessionID);
    await transform(adapter, unprotected, {
      activeMessages: 0,
      activeTokens: 0,
      compress: {},
    });
    assert.ok(
      String(toolOutput(unprotected)).includes(PRUNED_TOOL_OUTPUT_REPLACEMENT),
      "the placeholder lands once the tail moved",
    );
  });
});

describe("log field sets", () => {
  it("prune_completed counts effective marks only", async () => {
    const sessionID = "sess-log-effective";
    const state = stateOf(sessionID);

    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: "eff1",
      contentHash: contentFingerprint("eff1"),
      contentTokens: 200,
      effective: true,
      markedAt: 1000,
    });
    state.marks.set(markKey(1, 4), {
      anchorOrdinal: 1,
      regionIndex: 4,
      content: "eff2",
      contentHash: contentFingerprint("eff2"),
      contentTokens: 300,
      effective: true,
      markedAt: 1000,
    });
    state.marks.set(markKey(1, 6), {
      anchorOrdinal: 1,
      regionIndex: 6,
      content: "pending",
      contentHash: contentFingerprint("pending"),
      contentTokens: 500,
      effective: false,
      markedAt: 1000,
    });

    const messages = [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [
        toolPart("eff1 output"),
        textPart("some text"),
        toolPart("eff2 output"),
        toolPart("pending output"),
      ]),
    ];
    await transform(adapter, messages, {
      dedup: {},
      purgeErrors: {},
    });

    const entry = _getBufferForTesting().find(
      (e) => e.event === "prune_completed",
    ) as Record<string, unknown> | undefined;
    assert.ok(entry, "prune_completed log event");
    assert.equal(entry.prunedToolCount, 2, "effective marks only, not 3");
    assert.equal(entry.totalReclaimedTokens, 500, "pending tokens excluded");
    assert.equal(entry.totalPruneTokens, 500);
  });

  it("marks_released carries the forced field when pendingViewChange bypasses the gate", async () => {
    const sessionID = "sess-release-forced";
    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });
    await armViewChange(sessionID);

    const messages = [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [toolPart(LONG_OUTPUT)], undefined, {
        input: 1000,
        output: 200,
      }),
    ];
    const notifyCalls: string[] = [];
    await transform(
      adapter,
      messages,
      { ...NO_PROTECTION, dedup: {}, purgeErrors: {} },
      (t) => notifyCalls.push(t),
    );

    const entry = _getBufferForTesting().find(
      (e) => e.event === "marks_released",
    ) as Record<string, unknown> | undefined;
    assert.ok(entry, "marks_released log event");
    assert.equal(entry.forced, "view_change", "forced reason field");
    assert.equal(entry.releasedCount, 1);
    assert.equal(entry.editCount, 1, "the forced release wrote its edit");
    assert.equal(notifyCalls.length, 1, "forced release still notifies");

    assert.equal(
      viewChangePending(sessionID),
      false,
      "flag consumed and cleared",
    );
  });
});

describe("context-nudge injection", () => {
  const NUDGE_LIMIT = 200000;
  const NUDGE_CONFIG = {
    minContext: "60%",
    minContextCap: 200000,
    maxContext: "80%",
    maxContextCap: 300000,
    growthContext: "5%",
    growthContextCap: 10000,
  };

  function nudgeTransformConfig(activeMessages: number) {
    return {
      activeMessages,
      nudge: NUDGE_CONFIG,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: {},
      purgeErrors: {},
    };
  }

  function nudgeMessages(
    sessionID: string,
    inputTokens: number,
  ): TestMessageEntry[] {
    return [
      msg("user", "u1", [textPart("hello")], sessionID),
      msg("assistant", "a1", [toolPart("data one")], undefined, {
        input: inputTokens,
        output: 100,
      }),
      msg("user", "u2", [textPart("again")], sessionID),
      msg("assistant", "a2", [toolPart("data two")]),
    ];
  }

  it("injects a gentle nudge at the END and persists the anchor", async () => {
    const sessionID = "sess-nudge-basic";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");

    let messages = nudgeMessages(sessionID, 140000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
    );
    assert.equal(messages.length, 4, "baseline injects nothing");
    let state = stateOf(sessionID);
    assert.equal(state.nudges?.lastNudgeTokens, 140000, "anchor persisted");

    messages = nudgeMessages(sessionID, 150000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
    );

    assert.equal(messages.length, 5, "nudge message appended");
    const last = messages[messages.length - 1];
    assert.equal(last.info.id, "zoo-nudge");
    assert.equal(last.info.role, "user");
    assert.equal(last.info.sessionID, sessionID);
    const text = (last.parts?.[0] as { text?: string }).text ?? "";
    assert.ok(text.startsWith("<internal-reminder>"), "wrapper opens");
    assert.ok(text.endsWith("</internal-reminder>"), "wrapper closes");
    assert.ok(
      text.includes("**CONTEXT GROWING — 150000 (75% of 200000 window)**"),
      "header filled from the gentle slots",
    );
    assert.ok(
      text.includes("Compressible window: m2–m2"),
      "window refs placed in text",
    );
    assert.ok(/\(~\d+ tokens\)/.test(text), "reclaim estimate present");

    state = stateOf(sessionID);
    assert.equal(state.nudges?.lastNudgeTokens, 150000);

    const entry = _getBufferForTesting().find(
      (e) => e.event === "nudge_injected",
    ) as Record<string, unknown> | undefined;
    assert.ok(entry, "nudge_injected log event");
    assert.equal(entry.nudgeLevel, "gentle");
    assert.equal(entry.tokens, 150000);
    assert.equal(entry.anchor, 150000);
    assert.equal(entry.startRef, "m2");
    assert.equal(entry.endRef, "m2");
  });

  it("toasts the gentle nudge with source and info level, fire-and-forget", async () => {
    const sessionID = "sess-nudge-toast";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");
    const toasts: Array<{ source: string; level: string; text: string }> = [];
    const toast = (t: { source: string; level: string; text: string }) => {
      toasts.push(t);
    };

    let messages = nudgeMessages(sessionID, 140000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
      toast,
    );
    assert.equal(toasts.length, 0, "baseline eval toasts nothing");

    messages = nudgeMessages(sessionID, 150000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
      toast,
    );
    assert.equal(messages[messages.length - 1].info.id, "zoo-nudge");
    assert.equal(toasts.length, 1, "toast fires exactly once per injection");
    assert.equal(toasts[0].source, "context-pruning");
    assert.equal(toasts[0].level, "info");
    assert.match(toasts[0].text, /75%/);
  });

  it("toasts the urgent nudge with warning level", async () => {
    const sessionID = "sess-nudge-toast-urgent";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");
    const toasts: Array<{ source: string; level: string; text: string }> = [];
    const toast = (t: { source: string; level: string; text: string }) => {
      toasts.push(t);
    };

    let messages = nudgeMessages(sessionID, 170000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
      toast,
    );
    assert.equal(toasts.length, 0);

    messages = nudgeMessages(sessionID, 180000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
      toast,
    );
    const entry = _getBufferForTesting().find(
      (e) => e.event === "nudge_injected",
    ) as Record<string, unknown> | undefined;
    assert.equal(entry?.nudgeLevel, "urgent", "urgent band fired");
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].source, "context-pruning");
    assert.equal(toasts[0].level, "warning");
    assert.match(toasts[0].text, /90%/);
  });

  it("does not re-inject while the anchor sits at the current tokens", async () => {
    const sessionID = "sess-nudge-basic";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");

    let messages = nudgeMessages(sessionID, 140000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
    );
    messages = nudgeMessages(sessionID, 150000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      true,
    );
    assert.equal(messages[messages.length - 1].info.id, "zoo-nudge");

    const messages2 = nudgeMessages(sessionID, 150000);
    await transform(
      adapter,
      messages2,
      nudgeTransformConfig(2),
      undefined,
      true,
    );
    assert.equal(messages2.length, 4, "no second injection");
    assert.equal(messages2[messages2.length - 1].info.id, "a2");
  });

  it("advertises the window in the folded view's coordinates", async () => {
    const plain = "sess-nudge-window-plain";
    const folded = "sess-nudge-window-folded";
    setLimit(plain, NUDGE_LIMIT, "test-model");
    setLimit(folded, NUDGE_LIMIT, "test-model");

    const HEAVY = "y".repeat(2000);
    const viewMessages = (sessionID: string, inputTokens: number) => [
      msg("user", "u1", [textPart("开场问题")], sessionID),
      msg("assistant", "a1", [textPart(HEAVY)]),
      msg("assistant", "a2", [textPart(HEAVY)]),
      msg("assistant", "a3", [textPart(HEAVY)]),
      msg("user", "u4", [textPart("再来一次")], sessionID),
      msg("assistant", "a5", [textPart("好的")], undefined, {
        input: inputTokens,
        output: 100,
      }),
    ];

    const seed = viewMessages(folded, 140000);
    const snapshot = adapter.history(seed);
    stateOf(folded).blocks.set(1, {
      start: 1,
      end: 3,
      summary: "已折叠的历史",
      spanHash: computeSpanHash(snapshot, 1, 3),
      status: "active",
      compressedTokens: 900,
      summaryTokens: 30,
      createdAt: 1000,
    });

    const run = async (sessionID: string, inputTokens: number) => {
      _resetForTesting();
      await transform(
        adapter,
        viewMessages(sessionID, inputTokens),
        nudgeTransformConfig(2),
        undefined,
        true,
      );
      return _getBufferForTesting().find((e) => e.event === "nudge_injected") as
        | Record<string, unknown>
        | undefined;
    };

    await run(plain, 140000);
    await run(folded, 140000);
    const plainEntry = await run(plain, 150000);
    const foldedEntry = await run(folded, 150000);
    assert.ok(plainEntry && foldedEntry, "both rounds fire the nudge");

    assert.equal(plainEntry.startRef, "m2");
    assert.equal(plainEntry.endRef, "m4");
    assert.equal(foldedEntry.startRef, "m2");
    assert.equal(foldedEntry.endRef, "m3");
    assert.equal(
      Number(foldedEntry.reclaimTokens) * 3,
      Number(plainEntry.reclaimTokens),
      "the folded interval is not billed again",
    );
  });

  it("drops the water level as soon as a compression books its reclaim", async () => {
    const sessionID = "sess-nudge-reclaim-credit";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");

    await transform(
      adapter,
      nudgeMessages(sessionID, 140000),
      nudgeTransformConfig(2),
      undefined,
      true,
    );
    assert.equal(stateOf(sessionID).nudges?.lastNudgeTokens, 140000);

    creditReclaim(stateOf(sessionID), 30000);
    const stale = nudgeMessages(sessionID, 150000);
    await transform(adapter, stale, nudgeTransformConfig(2), undefined, true);
    assert.equal(stale.length, 4, "the reclaimed tokens are off the level");
    assert.equal(
      stateOf(sessionID).nudges?.lastNudgeTokens,
      120000,
      "water level follows the view down at once",
    );
    assert.equal(
      stateOf(sessionID).nudges?.pendingReclaimTokens,
      30000,
      "still booked",
    );
    assert.equal(
      stateOf(sessionID).nudges?.reclaimMeasurement,
      150000,
      "anchored to it",
    );

    const fresh = nudgeMessages(sessionID, 152000);
    await transform(adapter, fresh, nudgeTransformConfig(2), undefined, true);
    assert.equal(
      fresh[fresh.length - 1].info.id,
      "zoo-nudge",
      "no double subtraction: the level is measured, not discounted twice",
    );
    assert.equal(stateOf(sessionID).nudges?.pendingReclaimTokens, undefined);
    assert.equal(stateOf(sessionID).nudges?.reclaimMeasurement, undefined);
    assert.equal(stateOf(sessionID).nudges?.lastNudgeTokens, 152000);
  });

  it("stays silent without the nudge section or the compress tool", async () => {
    const sessionID = "sess-nudge-no-section";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");
    const noNudgeConfig = {
      activeMessages: 2,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: {},
      purgeErrors: {},
    };
    let messages = nudgeMessages(sessionID, 140000);
    await transform(adapter, messages, noNudgeConfig, undefined, true);
    messages = nudgeMessages(sessionID, 150000);
    await transform(adapter, messages, noNudgeConfig, undefined, true);
    assert.equal(messages.length, 4, "absent nudge section → silent");

    const sessionID2 = "sess-nudge-no-tool";
    setLimit(sessionID2, NUDGE_LIMIT, "test-model");
    messages = nudgeMessages(sessionID2, 140000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      false,
    );
    messages = nudgeMessages(sessionID2, 150000);
    await transform(
      adapter,
      messages,
      nudgeTransformConfig(2),
      undefined,
      false,
    );
    assert.equal(messages.length, 4, "no compress tool → no nudge");

    const sessionID3 = "sess-nudge-no-window";
    setLimit(sessionID3, NUDGE_LIMIT, "test-model");
    const noWindowConfig = {
      activeMessages: 2,
      nudge: NUDGE_CONFIG,
      dedup: {},
      purgeErrors: {},
    };
    messages = nudgeMessages(sessionID3, 140000);
    await transform(adapter, messages, noWindowConfig, undefined, true);
    messages = nudgeMessages(sessionID3, 150000);
    await transform(adapter, messages, noWindowConfig, undefined, true);
    assert.equal(messages.length, 4, "unconfigured window → no nudge");

    const entries = _getBufferForTesting();
    assert.ok(
      !entries.some((e) => e.event === "nudge_injected"),
      "no nudge_injected log without both gates",
    );
  });

  it("routes the nudge toast through the tool host toast port", async () => {
    const sessionID = "sess-toast-wire";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");
    const calls: Array<{
      sessionId: string;
      source: string;
      level: string;
      text: string;
    }> = [];
    const toolHost: ToolHost = {
      fetchHistory: async () => project([], []),
      notify: async () => {},
      toast: (sessionId, t) => {
        calls.push({
          sessionId,
          source: t.source,
          level: t.level,
          text: t.text,
        });
      },
    };

    await transformOutput(
      { messages: nudgeMessages(sessionID, 140000) },
      nudgeTransformConfig(2),
      toolHost,
      true,
      adapter,
    );
    assert.equal(calls.length, 0, "no toast on the baseline turn");

    await transformOutput(
      { messages: nudgeMessages(sessionID, 150000) },
      nudgeTransformConfig(2),
      toolHost,
      true,
      adapter,
    );
    assert.equal(calls.length, 1, "toast routed through the tool host");
    assert.equal(calls[0].sessionId, sessionID);
    assert.equal(calls[0].source, "context-pruning");
    assert.equal(calls[0].level, "info");
    assert.match(calls[0].text, /75%/);
  });

  it("never throws when the tool host wires no toast port", async () => {
    const sessionID = "sess-toast-wire-noui";
    setLimit(sessionID, NUDGE_LIMIT, "test-model");
    const toolHost: ToolHost = {
      fetchHistory: async () => project([], []),
      notify: async () => {},
    };
    await transformOutput(
      { messages: nudgeMessages(sessionID, 140000) },
      nudgeTransformConfig(2),
      toolHost,
      true,
      adapter,
    );
    await transformOutput(
      { messages: nudgeMessages(sessionID, 150000) },
      nudgeTransformConfig(2),
      toolHost,
      true,
      adapter,
    );
    assert.ok(
      _getBufferForTesting().some((e) => e.event === "nudge_injected"),
      "nudge injection still happens without a toast port",
    );
  });
});

describe("config gating combinations", () => {
  function dedupTranscript(sessionID: string): TestMessageEntry[] {
    const messages: TestMessageEntry[] = [];
    for (let i = 0; i < 22; i++) {
      const role = i % 2 === 0 ? "user" : "assistant";
      if (i === 21) {
        messages.push(
          msg(
            "assistant",
            `a${i}`,
            [
              toolPart(LONG_OUTPUT, '{"cmd":"ls"}'),
              toolPart(LONG_OUTPUT, '{"cmd":"ls"}'),
            ],
            undefined,
            { input: 100000, output: 200 },
          ),
        );
      } else {
        messages.push(
          role === "user"
            ? msg(role, `u${i}`, [textPart(`prompt ${i}`)], sessionID)
            : msg(role, `a${i}`, [textPart(`reply ${i}`)], undefined),
        );
      }
    }
    return messages;
  }

  function purgeErrorsTranscript(sessionID: string): TestMessageEntry[] {
    const messages: TestMessageEntry[] = [];
    for (let i = 0; i < 22; i++) {
      if (i === 20) {
        messages.push(
          msg("assistant", `a${i}`, [
            toolPart(LONG_OUTPUT, FAILED_INPUT, "error"),
          ]),
        );
      } else if (i === 21) {
        messages.push(
          msg("assistant", `a${i}`, [textPart("done")], undefined, {
            input: 100000,
            output: 200,
          }),
        );
      } else {
        messages.push(
          i % 2 === 0
            ? msg("user", `u${i}`, [textPart(`prompt ${i}`)], sessionID)
            : msg("assistant", `a${i}`, [textPart(`reply ${i}`)]),
        );
      }
    }
    return messages;
  }

  it("skips dedup entirely when thresholdContext is not configured", async () => {
    const sessionID = "sess-dedup-gated";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    await transform(adapter, dedupTranscript(sessionID), {
      activeMessages: 0,
      activeTokens: 0,
      dedup: { minMessages: 20 },
    });
    const state = stateOf(sessionID);
    assert.equal(state.marks.size, 0, "no marks without the dedup gate");
    const entries = _getBufferForTesting();
    assert.ok(
      !entries.some((e) => e.event === "dedup_marked"),
      "no dedup_marked log",
    );
  });

  it("skips dedup when minMessages is not configured", async () => {
    const sessionID = "sess-dedup-no-min-messages";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    await transform(adapter, dedupTranscript(sessionID), {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: { thresholdContext: 100000 },
      purgeErrors: {},
    });
    const state = stateOf(sessionID);
    assert.equal(state.marks.size, 0, "no marks without min_messages");
    assert.ok(
      !_getBufferForTesting().some((e) => e.event === "dedup_marked"),
      "no dedup_marked log",
    );
  });

  it("skips dedup when the token-protection layer is unconfigured", async () => {
    const sessionID = "sess-dedup-no-compress";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    await transform(adapter, dedupTranscript(sessionID), {
      activeMessages: 0,
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    });
    const state = stateOf(sessionID);
    assert.equal(state.marks.size, 0, "unconfigured protection → skip");
    assert.ok(
      !_getBufferForTesting().some((e) => e.event === "dedup_marked"),
      "no dedup_marked log",
    );
  });

  it("runs dedup and leaves the mark pending when releasedPercent is undefined", async () => {
    const sessionID = "sess-dedup-marked";
    setLimit(sessionID, MODEL_LIMIT, "test-model");

    const config = {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    };

    await transform(adapter, dedupTranscript(sessionID), config);
    const state = stateOf(sessionID);
    assert.equal(state.marks.size, 1, "one pending dedup mark");
    assert.equal(state.marks.get(markKey(21, 1))?.effective, false);

    await transform(adapter, dedupTranscript(sessionID), config);
    assert.equal(
      state.marks.get(markKey(21, 1))?.effective,
      false,
      "mark stays pending",
    );
    const entries = _getBufferForTesting();
    const dedupLogs = entries.filter((e) => e.event === "dedup_marked");
    assert.equal(dedupLogs.length, 1, "one dedup_marked log");
    assert.equal((dedupLogs[0] as Record<string, unknown>).markedCount, 1);
  });

  it("releasedPercent 0 releases the pending dedup marks on the next turn", async () => {
    const sessionID = "sess-dedup-pending";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    const config = {
      activeMessages: 0,
      releasedPercent: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    };

    await transform(adapter, dedupTranscript(sessionID), config);
    let state = stateOf(sessionID);
    assert.equal(state.marks.size, 1, "pending after the marking turn");
    assert.equal(state.marks.get(markKey(21, 1))?.effective, false);

    await transform(adapter, dedupTranscript(sessionID), config);
    state = stateOf(sessionID);
    assert.equal(state.marks.get(markKey(21, 1))?.effective, true, "released");
  });

  it("skips purge-errors when minMessages is not configured", async () => {
    const control = "sess-purge-control";
    setLimit(control, MODEL_LIMIT, "test-model");
    await transform(adapter, purgeErrorsTranscript(control), {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: {},
      purgeErrors: { minMessages: 20, thresholdContext: 100000 },
    });
    assert.equal(
      stateOf(control).marks.has(markKey(20, 0)),
      true,
      "control run marks the failed call's input region",
    );

    const sessionID = "sess-purge-no-min-messages";
    setLimit(sessionID, MODEL_LIMIT, "test-model");
    await transform(adapter, purgeErrorsTranscript(sessionID), {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: {},
      purgeErrors: { thresholdContext: 100000 },
    });
    const state = stateOf(sessionID);
    assert.equal(state.marks.size, 0, "no marks without min_messages");
    assert.ok(
      !_getBufferForTesting().some(
        (e) => e.event === "purge-errors_marked" && e.sessionId === sessionID,
      ),
      "no purge-errors_marked log",
    );
  });

  it("skips dedup when the model limit is unknown", async () => {
    const control = "sess-dedup-model-control";
    setLimit(control, MODEL_LIMIT, "test-model");
    await transform(adapter, dedupTranscript(control), {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    });
    assert.equal(
      stateOf(control).marks.has(markKey(21, 1)),
      true,
      "control run marks the duplicate call",
    );

    const sessionID = "sess-dedup-no-model-limit";
    await transform(adapter, dedupTranscript(sessionID), {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    });
    const state = stateOf(sessionID);
    assert.equal(state.marks.size, 0, "no marks without a model limit");
    assert.ok(
      !_getBufferForTesting().some(
        (e) => e.event === "dedup_marked" && e.sessionId === sessionID,
      ),
      "no dedup_marked log",
    );
  });
});

describe("round-view publication", () => {
  it("publishes the round's frozen snapshot and numbering before rendering", async () => {
    const sessionID = "sess-round-view";
    const messages: TestMessageEntry[] = [
      msg("user", "u1", [textPart("开场问题")], sessionID),
      msg("assistant", "a1", [textPart("回答")], sessionID),
      msg("user", "u2", [textPart("第二个问题")], sessionID),
    ];

    const rendered = (await transform(adapter, messages, {
      dedup: {},
      purgeErrors: {},
    })) as TestMessageEntry[];

    const view = runtime.roundView(sessionID);
    assert.ok(view, "the transform publishes the round view");

    assert.deepEqual(
      view.numbered.map(({ n, item }) => [n, item.type]),
      [
        [1, "original"],
        [2, "original"],
        [3, "original"],
      ],
    );

    assert.equal(
      String((rendered[0].parts[0] as { text: string }).text),
      "[m1] 开场问题",
    );
    assert.equal(view.projection.messages[0].regions[0].get(), "开场问题");

    (rendered[0].parts[0] as { text: string }).text = "当轮被改写的文本";
    assert.equal(view.projection.messages[0].regions[0].get(), "开场问题");
  });

  it("publishes nothing when the permit already lapsed", async () => {
    const sessionID = "sess-round-view-lapsed";
    const orphan = [msg("user", "u1", [textPart("无主消息")], sessionID)];
    const controller = new AbortController();
    controller.abort();
    await contextPruningTransformHandler(
      runtime,
      permitFor(sessionID, controller.signal),
      adapter,
      orphan,
      { dedup: {}, purgeErrors: {} },
    );
    assert.equal(runtime.roundView(sessionID), undefined);
  });
});

describe("an uncommitted round leaves nothing behind", () => {
  const COMMIT_SESSION_IDS = [
    "sess-uncommitted-throw",
    "sess-uncommitted-cancel",
    "sess-uncommitted-write",
  ];

  const SUCCESS_EVENTS = [
    "marks_released",
    "dedup_marked",
    "purge-errors_marked",
    "refs_assigned",
    "nudge_injected",
    "prune_completed",
  ];

  afterEach(() => {
    for (const sid of COMMIT_SESSION_IDS) store.delete(sid);
  });

  function turn(sessionID: string): TestMessageEntry[] {
    return [
      msg("user", "u1", [textPart("do it")], sessionID),
      msg("assistant", "a1", [toolPart(LONG_OUTPUT)], undefined, {
        input: 800000,
        output: 200,
      }),
    ];
  }

  function seedPendingMark(sessionID: string): void {
    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 1), {
      anchorOrdinal: 1,
      regionIndex: 1,
      content: LONG_OUTPUT,
      contentHash: contentFingerprint(LONG_OUTPUT),
      contentTokens: 400,
      effective: false,
      markedAt: 1000,
    });
    state.pendingViewChange = true;
  }

  const CONFIG = { activeMessages: 0, releasedPercent: 0 };

  function assertNothingCommitted(
    sessionID: string,
    messages: TestMessageEntry[],
    before: TestMessageEntry[],
    watermark: number,
  ): void {
    assert.deepEqual(messages, before, "the caller's input is unchanged");
    const state = stateOf(sessionID);
    assert.equal(
      state.marks.get(markKey(1, 1))?.effective,
      false,
      "the release never flipped the mark",
    );
    assert.equal(
      state.pendingViewChange,
      true,
      "the armed view change survives the abandoned round",
    );
    assert.equal(runtime.roundView(sessionID), undefined, "no view published");
    assert.equal(
      store.load(sessionID).marks.size,
      0,
      "nothing reached the store",
    );
    const reported = _getBufferForTesting()
      .slice(watermark)
      .map((entry) => String(entry.event))
      .filter((event) => SUCCESS_EVENTS.includes(event));
    assert.deepEqual(reported, [], "no success log of an uncommitted round");
  }

  it("drops the round when the render throws", async () => {
    const sessionID = "sess-uncommitted-throw";
    const messages = turn(sessionID);
    const before = structuredClone(messages);
    seedPendingMark(sessionID);
    const notices: string[] = [];
    const toasts: ToastPayload[] = [];
    const throwing: HostAdapter<unknown> = {
      ...adapter,
      materialize(conversation, plan) {
        adapter.materialize(conversation, plan);
        throw new Error("host rejected the render");
      },
    };
    const watermark = _getBufferForTesting().length;

    await assert.rejects(
      () =>
        contextPruningTransformHandler(
          runtime,
          permitFor(sessionID),
          throwing,
          messages,
          CONFIG,
          (text) => notices.push(text),
          false,
          (payload) => toasts.push(payload),
        ),
      /host rejected the render/,
    );

    assertNothingCommitted(sessionID, messages, before, watermark);
    assert.deepEqual(notices, [], "no notice for an uncommitted round");
    assert.deepEqual(toasts, [], "no toast for an uncommitted round");
  });

  it("drops the round when the permit lapses during the render", async () => {
    const sessionID = "sess-uncommitted-cancel";
    const messages = turn(sessionID);
    const before = structuredClone(messages);
    seedPendingMark(sessionID);
    const notices: string[] = [];
    const controller = new AbortController();
    const cancelling: HostAdapter<unknown> = {
      ...adapter,
      materialize(conversation, plan) {
        const rendered = adapter.materialize(conversation, plan);
        controller.abort();
        return rendered;
      },
    };
    const watermark = _getBufferForTesting().length;

    const result = await contextPruningTransformHandler(
      runtime,
      permitFor(sessionID, controller.signal),
      cancelling,
      messages,
      CONFIG,
      (text) => notices.push(text),
    );

    assert.equal(result, messages, "the cancelled round returns the input");
    assertNothingCommitted(sessionID, messages, before, watermark);
    assert.deepEqual(notices, [], "no notice for a cancelled round");
  });

  it("drops the round when the state write fails", async () => {
    const sessionID = "sess-uncommitted-write";
    const messages = turn(sessionID);
    const before = structuredClone(messages);
    seedPendingMark(sessionID);
    mkdirSync(join(storeDir, `.${sessionID}.json.tmp`));
    const watermark = _getBufferForTesting().length;
    const output = { messages };

    await transformOutput(output, CONFIG, undefined, false, adapter);

    assert.equal(output.messages, messages, "the output keeps the input");
    assertNothingCommitted(sessionID, messages, before, watermark);
    const failures = _getBufferForTesting()
      .slice(watermark)
      .filter((entry) => entry.event === "handler_crashed");
    assert.equal(failures.length, 1, "the wrapper records the failure");
    assert.equal(failures[0].handler, "contextPruning");
    const reported = String(failures[0].error);
    assert.match(reported, /本次修改未生效/);
    assert.ok(
      !reported.includes(storeDir),
      "no internal path reaches the report",
    );
    rmSync(join(storeDir, `.${sessionID}.json.tmp`), {
      recursive: true,
      force: true,
    });
  });
});

describe("pure adapter pipeline support", () => {
  interface MockMessage {
    id: string;
    sessionId: string;
    text: string;
  }

  const mockAdapter: HostAdapter<MockMessage[]> = {
    history(messages) {
      return project(
        messages.map(
          (m, ordinal): HostMessage => ({
            role: ordinal % 2 === 0 ? "user" : "assistant",
            hidden: false,
            regions: [
              {
                kind: "content",
                get: () => m.text,
              },
            ],
          }),
        ),
        [],
      );
    },
    applyEdits(messages, edits) {
      const edited = messages.map((m) => ({ ...m }));
      for (const edit of edits) {
        const target = edited[edit.messageOrdinal];
        if (target) {
          target.text = `${target.text}[edit:${edit.text}]`;
        }
      }
      return edited.map((m) => ({ ...m, text: `${m.text}(applied)` }));
    },
    materialize(messages, plan) {
      return plan.map((entry) =>
        entry.kind === "summary"
          ? {
              id: "summary",
              sessionId: messages[0]?.sessionId,
              text: entry.text,
            }
          : {
              ...messages[entry.ordinal],
              text: `${messages[entry.ordinal].text}(view)`,
            },
      );
    },
    appendUserMessage(messages, id, sessionId, text) {
      return [...messages, { id, sessionId, text }];
    },
  };

  it("returns the adapter's arrays instead of mutating in place", async () => {
    const sessionID = "sess-pure-mock";
    const state = stateOf(sessionID);
    state.marks.set(markKey(1, 0), {
      anchorOrdinal: 1,
      regionIndex: 0,
      content: "tool output",
      contentHash: contentFingerprint("tool output"),
      contentTokens: 100,
      effective: true,
      markedAt: 1000,
    });

    const original: MockMessage[] = [
      { id: "u1", sessionId: sessionID, text: "hello" },
      { id: "a1", sessionId: sessionID, text: "tool output" },
    ];
    const snapshot = structuredClone(original);

    const result = (await contextPruningTransformHandler(
      runtime,
      permitFor(sessionID),
      mockAdapter as HostAdapter<unknown>,
      original,
      { ...NO_PROTECTION, dedup: {}, purgeErrors: {} },
    )) as MockMessage[];

    assert.notEqual(result, original, "handler returned a new array");
    assert.deepEqual(
      original,
      snapshot,
      "input array was never mutated by the pure adapter",
    );
    assert.ok(
      result[1].text.includes("[edit:"),
      "release edit traveled through the adapter return",
    );
    assert.ok(
      result[1].text.includes("(applied)"),
      "applyEdits return was threaded to later phases",
    );
    assert.ok(
      result[1].text.includes("(view)"),
      "materialize return was threaded to the final output",
    );
  });
});

describe("unit.create enablement", () => {
  const activeSet = facts({ tools: ["compress"] });

  it("contributes the transform handler when an adapter is wired", async () => {
    const deps: Partial<Capabilities> = {
      limits: {},
      contextConfig: {},
      directory: "/tmp/zoo",
      resolveAgent: () => undefined,
      adapter,
      contextRuntime: createContextRuntime(store),
    };

    const contributions = unit.create(deps, activeSet);

    assert.equal(contributions.kind, "hook");
    assert.deepEqual(contributions.afterExec, []);
    assert.deepEqual(contributions.toolDefinition, []);
    assert.equal(contributions.transform.length, 1);
    assert.equal(contributions.transform[0].name, "contextPruning");
    assert.ok(!_getBufferForTesting().some((e) => e.event === "unit_disabled"));
  });

  it("reads the selected compress tool although it is built after the hook", async () => {
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: ["context-pruning"],
      tools: ["compress"],
      commands: [],
    };
    const assembly = assembleForTest(profile, REGISTRY, {
      limits: {},
      contextConfig: {},
      directory: "/tmp/zoo",
      resolveAgent: () => undefined,
      adapter,
      contextRuntime: createContextRuntime(store),
      toolHost: {
        fetchHistory: async () => project([], []),
        notify: async () => {},
        toast: () => {},
      },
    });

    const selected = [...assembly.selection.report.selected];
    assert.ok(
      selected.indexOf("context-pruning") < selected.indexOf("compress"),
      "the hook must be built before the tool",
    );
    assert.deepEqual(assembly.selection.tools, ["compress"]);
    assert.equal(assembly.composed.transform.length, 1);
    assert.deepEqual(Object.keys(assembly.composed.tools), ["compress"]);
  });

  it("is skipped by the composition when adapter is undefined (fail-closed)", async () => {
    const deps: Partial<Capabilities> = {
      limits: {},
      contextConfig: {},
      directory: "/tmp/zoo",
      resolveAgent: () => undefined,
    };
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: ["context-pruning"],
      tools: [],
      commands: [],
    };

    const result = composeForTest(profile, [unit], deps);

    assert.deepEqual(result.transform, []);
    assert.deepEqual(result.report.skipped, [
      { name: "context-pruning", missing: ["adapter", "contextRuntime"] },
    ]);
  });
});
