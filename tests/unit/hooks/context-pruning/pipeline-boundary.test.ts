import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createPiAdapter } from "../../../../src/adapters/pi/adapter.js";
import type { PiAgentMessage } from "../../../../src/adapters/pi/types.js";
import { contextPruningTransformHandler } from "../../../../src/core/context/pipeline.js";
import {
  type ContextRuntime,
  createContextRuntime,
  type RuntimeFlaggedState,
} from "../../../../src/core/context/runtime.js";
import { computeSpanHash } from "../../../../src/core/context/spanhash.js";
import { markKey } from "../../../../src/core/context/state.js";
import { createStateStore } from "../../../../src/core/context/store.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import {
  assistantMessage,
  textPart,
  toolCallPart,
  toolResultMessage,
  userMessage,
} from "../../../testkits/pi-messages.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const TEST_SESSION_IDS = ["sess-pipeline-boundary", "sess-pipeline-coverage"];

const adapter = createPiAdapter();

const MODEL_LIMIT = 1_000_000;

const LONG_OUTPUT = "x".repeat(2000);

const storeDir = makeTmpDir("zoo-pipeline-boundary");
const store = createStateStore(storeDir);
let runtime: ContextRuntime = createContextRuntime(store);

beforeEach(() => {
  runtime = createContextRuntime(store);
});

afterEach(() => {
  for (const sid of TEST_SESSION_IDS) store.delete(sid);
});

after(() => {
  rmSync(storeDir, { recursive: true, force: true });
});

function stateOf(sessionID: string): RuntimeFlaggedState {
  const state = runtime.read(permitFor(sessionID), (draft) => draft);
  if (state === undefined) throw new Error(`no committed state: ${sessionID}`);
  return state;
}

function boundaryTurn(): PiAgentMessage[] {
  return [
    userMessage([textPart("first prompt")]),
    assistantMessage([toolCallPart("call-1", "bash", { cmd: "ls" })]),
    toolResultMessage("call-1", "bash", [textPart("first output")]),
    userMessage([textPart("next prompt")]),
  ];
}

function seedBlocks(
  sessionID: string,
  transcript: PiAgentMessage[],
  intervals: Array<[number, number]>,
): void {
  const projection = adapter.history(transcript);
  const state = stateOf(sessionID);
  intervals.forEach(([start, end], index) => {
    state.blocks.set(index + 1, {
      start,
      end,
      title: "会话开场",
      summary: "packed summary",
      spanHash: computeSpanHash(projection, start, end),
      status: "active",
      compressedTokens: 100,
      summaryTokens: 10,
      createdAt: 1000,
    });
  });
}

function runRound(
  handlerAdapter: ReturnType<typeof createPiAdapter>,
  sessionID: string,
  messages: PiAgentMessage[],
  config: { dedup: object; purgeErrors: object; [key: string]: unknown },
): Promise<unknown> {
  return contextPruningTransformHandler(
    runtime,
    permitFor(sessionID),
    handlerAdapter,
    messages,
    config,
  );
}

const NO_PRODUCERS = { dedup: {}, purgeErrors: {} };

describe("pipeline boundary expiry", () => {
  it("retires a block whose endpoint falls inside a unit", async () => {
    const sessionID = TEST_SESSION_IDS[0];
    const pi = createPiAdapter();
    const transcript = boundaryTurn();
    seedBlocks(sessionID, transcript, [[0, 2]]);

    await runRound(pi, sessionID, boundaryTurn(), NO_PRODUCERS);

    assert.equal(
      stateOf(sessionID).blocks.get(1)?.status,
      "stale",
      "the unaddressable block is retired",
    );
  });

  it("keeps the retired block stale in a later round", async () => {
    const sessionID = TEST_SESSION_IDS[0];
    const pi = createPiAdapter();
    seedBlocks(sessionID, boundaryTurn(), [[0, 2]]);
    await runRound(pi, sessionID, boundaryTurn(), NO_PRODUCERS);
    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");

    await runRound(pi, sessionID, boundaryTurn(), NO_PRODUCERS);

    assert.equal(stateOf(sessionID).blocks.get(1)?.status, "stale");
    assert.equal(stateOf(sessionID).blocks.size, 1);
  });
});

function dedupTurn(): PiAgentMessage[] {
  const messages: PiAgentMessage[] = [
    userMessage([textPart("prompt 0")]),
    assistantMessage([toolCallPart("call-1", "bash", { cmd: "ls" })]),
    toolResultMessage("call-1", "bash", [textPart(LONG_OUTPUT)]),
    userMessage([textPart("prompt 3")]),
    assistantMessage([toolCallPart("call-2", "bash", { cmd: "ls" })]),
    toolResultMessage("call-2", "bash", [textPart(LONG_OUTPUT)]),
    userMessage([textPart("prompt 6")]),
    assistantMessage([toolCallPart("call-3", "bash", { cmd: "ls" })]),
    toolResultMessage("call-3", "bash", [textPart(LONG_OUTPUT)]),
  ];
  for (let i = messages.length; i < 23; i++) {
    messages.push(
      i % 2 === 0
        ? userMessage([textPart(`prompt ${i}`)])
        : assistantMessage([textPart(`reply ${i}`)]),
    );
  }
  messages.push(
    assistantMessage([textPart("done")], { input: 100000, output: 200 }),
  );
  return messages;
}

describe("producer coverage from the folded view", () => {
  it("marks only lines the fold left visible", async () => {
    const sessionID = TEST_SESSION_IDS[1];
    const pi = createPiAdapter();
    runtime.setModelLimit(permitFor(sessionID), MODEL_LIMIT, "test-model");
    const transcript = dedupTurn();

    seedBlocks(sessionID, transcript, [
      [0, 3],
      [5, 7],
    ]);

    await runRound(pi, sessionID, dedupTurn(), {
      activeMessages: 0,
      activeTokens: 0,
      compress: { thresholdTokens: 0 },
      dedup: { minMessages: 20, thresholdContext: 100000 },
      purgeErrors: {},
    });

    const state = stateOf(sessionID);
    assert.equal(state.blocks.get(1)?.status, "active", "block 1 renders");
    assert.equal(state.blocks.get(2)?.status, "stale", "block 2 was retired");
    assert.equal(
      state.marks.has(markKey(2, 0)),
      false,
      "the folded line is model-invisible and never marked",
    );
    assert.equal(
      state.marks.has(markKey(5, 0)),
      true,
      "the retired interval is visible and still marked",
    );
    assert.equal(
      state.marks.size,
      1,
      "exactly the visible duplicate is marked",
    );
  });
});
