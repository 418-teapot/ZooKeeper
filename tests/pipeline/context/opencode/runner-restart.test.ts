import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenCodeMessage } from "../../../../src/adapters/opencode/types.js";
import { runScenario } from "../runner-core.js";
import { createPipelineSandbox } from "../sandbox.js";
import { resetPipelineState } from "../teardown.js";
import { createOpenCodePipelineHost } from "./host.js";
import {
  assistantMsg,
  toolCallPart,
  toolMsg,
  toolResultPart,
  userMsg,
} from "./messages.js";
import type { Scenario } from "./types.js";

const TEST_SID = "zoo-test-restart-roundtrip";

const SANDBOX = createPipelineSandbox("opencode-restart");

const LONG = "x".repeat(500);

function view(): OpenCodeMessage[] {
  return [
    userMsg("hello", { id: "u0" }),
    assistantMsg(
      [
        toolCallPart("c1", "bash", { cmd: "echo hello" }),
        toolCallPart("c2", "bash", { cmd: "echo hello" }),
      ],
      { id: "a1", usage: { input: 100000, output: 200 } },
    ),
    toolMsg(
      [toolResultPart("c1", "bash", LONG), toolResultPart("c2", "bash", LONG)],
      { id: "tr1" },
    ),
    userMsg("again", { id: "u2" }),
    assistantMsg([toolCallPart("c3", "bash", { cmd: "echo x" })], { id: "a2" }),
    toolMsg([toolResultPart("c3", "bash", LONG)], { id: "tr2" }),
  ];
}

const SCENARIO: Scenario = {
  id: "TEST-RESTART-ROUNDTRIP",
  sessionID: TEST_SID,
  config: {
    activeMessages: 0,
    releasedPercent: 0,
    dedup: { minMessages: 20, thresholdContext: 100000 },
    purgeErrors: {},
  },
  rounds: [
    {
      label: "create-block",
      messages: view(),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "u2",
          messageIds: ["u2"],
          summary: "should survive restart",
          title: "survivor",
          compressedTokens: 500,
          summaryTokens: 80,
        },
      },
    },
    {
      label: "simulated-crash",
      messages: view(),
      action: { kind: "restart" },
    },
    {
      label: "after-restart",
      messages: view(),
    },
  ],
};

beforeEach(() => {
  resetPipelineState(SANDBOX);
});

afterAll(() => {
  SANDBOX.dispose();
});

describe("runner restart round-trip", () => {
  test("a simulated crash preserves the on-disk state so the next round reloads it", async () => {
    await runScenario(SCENARIO, createOpenCodePipelineHost(SANDBOX));

    expect(SANDBOX.runtime.store.dir).toBe(join(SANDBOX.root, "storage"));
    const filePath = join(SANDBOX.runtime.store.dir, `${TEST_SID}.json`);

    expect(existsSync(filePath)).toBe(true);

    const persisted = JSON.parse(readFileSync(filePath, "utf8")) as {
      schema: number;
      blocks: Record<string, { title?: string; summary: string }>;
      marks: Record<string, unknown>;
    };
    expect(persisted.schema).toBe(2);

    const blockEntries = Object.values(persisted.blocks);
    expect(blockEntries.length).toBeGreaterThan(0);

    const [firstBlock] = blockEntries;
    expect(firstBlock?.title).toBe("survivor");
    expect(firstBlock?.summary).toBe("should survive restart");
  });
});
