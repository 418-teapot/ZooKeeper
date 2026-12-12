import type { OpenCodeMessage } from "../../../../../src/adapters/opencode/types.js";
import {
  assistantMsg,
  toolCallPart,
  toolMsg,
  toolResultPart,
  userMsg,
} from "../messages.js";
import type { Scenario } from "../types.js";

const SID = "golden-g-persist-01";

const LONG = "x".repeat(500);

function persistView(): OpenCodeMessage[] {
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

export const G_PERSIST_01: Scenario = {
  id: "G-PERSIST-01",
  sessionID: SID,
  config: {
    activeMessages: 0,
    releasedPercent: 0,
    dedup: { minMessages: 20, thresholdContext: 100000 },
    purgeErrors: {},
  },
  rounds: [
    {
      label: "create-mark-and-block-persist",
      messages: persistView(),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "u2",
          messageIds: ["u2"],
          summary: "test summary.",
          title: "test",
          compressedTokens: 500,
          summaryTokens: 80,
        },
      },
    },
    {
      label: "restart-continues",
      messages: persistView(),
      action: { kind: "restart" },
    },
    {
      label: "second-turn-after-restart",
      messages: persistView(),
    },
  ],
};
