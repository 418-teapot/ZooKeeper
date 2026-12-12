import { afterAll, beforeEach, describe, test } from "bun:test";
import type { OpenCodeMessage } from "../../../../src/adapters/opencode/types.js";
import { createPipelineSandbox } from "../sandbox.js";
import {
  expectBatchReleaseLifecycle,
  expectBlockSurvivesRestart,
  expectDecompressFillGate,
  expectDedupGateTwoTurnEffect,
  expectDisjointBatchLandsOneBlockPerRange,
  expectNudgeWatermark,
  expectPendingMarkSurvivesRestart,
  expectPurgeErrorsTwoTurnEffect,
  expectRangeRejectionsCreateNoBlock,
  expectRejectedToolCallsPreserveView,
  expectStaleBlockUnfolds,
  expectViewChangeReleasesNextTurn,
} from "../semantic-contracts.js";
import { resetPipelineState } from "../teardown.js";
import { createOpenCodePipelineHost } from "./host.js";
import {
  assistantMsg,
  toolCallPart,
  toolMsg,
  toolResultPart,
  userMsg,
} from "./messages.js";
import { G_COMP_02 } from "./scenarios/compress.js";
import { G_DEC_02 } from "./scenarios/decompress.js";
import { G_FOLD_02, G_FOLD_03 } from "./scenarios/fold.js";
import { G_MS_01, G_MS_02, G_MS_04 } from "./scenarios/marks.js";
import { G_NUDGE_01 } from "./scenarios/nudgeRefs.js";
import { G_PERSIST_01 } from "./scenarios/persistReport.js";
import { G_TOOL_01 } from "./scenarios/tools.js";

const MARK_RESTART_SID = "zoo-contract-mark-restart";

const SANDBOX = createPipelineSandbox("opencode-contracts");

beforeEach(() => {
  resetPipelineState(SANDBOX);
});

afterAll(() => {
  SANDBOX.dispose();
});

describe("mark producers (opencode)", () => {
  test("the dedup gate opens at the context floor and applies its mark one turn later", async () => {
    await expectDedupGateTwoTurnEffect(
      G_MS_01,
      createOpenCodePipelineHost(SANDBOX),
    );
  });

  test("an error-input mark applies on the next turn and never marks a completed call", async () => {
    await expectPurgeErrorsTwoTurnEffect(
      G_MS_02,
      createOpenCodePipelineHost(SANDBOX),
    );
  });
});

describe("mark release timing (opencode)", () => {
  test("a batch flushes at the release threshold, and a below-threshold batch only through the view-change bypass", async () => {
    await expectBatchReleaseLifecycle(
      G_MS_04,
      createOpenCodePipelineHost(SANDBOX),
    );
  });
});

describe("nudge watermark (opencode)", () => {
  test("the reminder fires once per growth interval and stays silent when frozen, ratcheted down, or gated off", async () => {
    await expectNudgeWatermark(G_NUDGE_01, createOpenCodePipelineHost(SANDBOX));
  });
});

describe("block lifecycle (opencode)", () => {
  test("a block that stops validating unfurls its messages", async () => {
    await expectStaleBlockUnfolds(
      G_FOLD_02,
      createOpenCodePipelineHost(SANDBOX),
    );
  });

  test("a view change detected mid-turn releases marks only on the next turn", async () => {
    await expectViewChangeReleasesNextTurn(
      G_FOLD_03,
      createOpenCodePipelineHost(SANDBOX),
    );
  });

  test("a rejected compress batch creates no block", async () => {
    await expectRangeRejectionsCreateNoBlock(
      G_COMP_02,
      createOpenCodePipelineHost(SANDBOX),
    );
  });

  test("a disjoint compress batch lands one block per range", async () => {
    await expectDisjointBatchLandsOneBlockPerRange(
      G_COMP_02,
      createOpenCodePipelineHost(SANDBOX),
    );
  });

  test("the decompress fill gate skips, rejects, then allows the same restore", async () => {
    await expectDecompressFillGate(
      G_DEC_02,
      createOpenCodePipelineHost(SANDBOX),
    );
  });

  test("a block record survives a simulated crash and keeps folding", async () => {
    await expectBlockSurvivesRestart(
      G_PERSIST_01,
      createOpenCodePipelineHost(SANDBOX),
    );
  });
});

describe("tool rejections (opencode)", () => {
  test("every rejected tool call reports a loud error and leaves the view unchanged", async () => {
    await expectRejectedToolCallsPreserveView(
      G_TOOL_01,
      createOpenCodePipelineHost(SANDBOX),
    );
  });
});

describe("mark persistence across a restart (opencode)", () => {
  test("a pending mark written before the crash is released after it", async () => {
    await expectPendingMarkSurvivesRestart(
      createOpenCodePipelineHost(SANDBOX),
      {
        id: "CONTRACT-MARK-RESTART",
        sessionID: MARK_RESTART_SID,
        callID: "c1",
        view: markRestartView,
      },
    );
  });
});

const LONG = "x".repeat(500);

function markRestartView(): OpenCodeMessage[] {
  return [
    userMsg("hello", { id: "u0" }),
    assistantMsg([toolCallPart("c1", "bash", { cmd: "echo hello" })], {
      id: "a1",
      usage: { input: 100000, output: 200 },
    }),
    toolMsg([toolResultPart("c1", "bash", LONG)], { id: "tr1" }),
  ];
}
