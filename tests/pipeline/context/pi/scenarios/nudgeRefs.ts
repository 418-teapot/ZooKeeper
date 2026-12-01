import type { PiAgentMessage } from "../../../../../src/adapters/pi/types.js";
import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolResultMsg,
  userMsg,
} from "../messages.js";
import type { Scenario } from "../types.js";

const SID = "golden-pi-g-nudge-01";

function nudgeMessages(
  sessionID: string,
  inputTokens: number,
): PiAgentMessage[] {
  return [
    userMsg("hello", { id: "u1" }),
    assistantMsg([toolCallPart("call-1", "bash", { cmd: "x" })], {
      id: "a1",
      usage: { input: inputTokens, output: 100 },
    }),
    toolResultMsg("call-1", "bash", [textPart("data one")], { id: "tr1" }),
    userMsg("again", { id: "u2" }),
    assistantMsg([toolCallPart("call-2", "bash", { cmd: "x" })], { id: "a2" }),
    toolResultMsg("call-2", "bash", [textPart("data two")], { id: "tr2" }),
  ];
}

function nudgeConfig(activeMessages: number) {
  return {
    activeMessages,
    nudge: {
      minContext: "60%",
      minContextCap: 200000,
      maxContext: "80%",
      maxContextCap: 300000,
      growthContext: "5%",
      growthContextCap: 10000,
    },
    activeTokens: 0,
    compress: { thresholdTokens: 0 },
    dedup: {},
    purgeErrors: {},
  };
}

export const G_NUDGE_01: Scenario = {
  id: "G-NUDGE-01",
  sessionID: SID,
  config: nudgeConfig(2),
  hasCompressTool: true,
  rounds: [
    {
      label: "set-limit-baseline-silent",
      messages: nudgeMessages(SID, 140000),
      action: { kind: "set-model-limit", context: 200000 },
    },
    {
      label: "gentle-trigger",
      messages: nudgeMessages(SID, 150000),
    },
    {
      label: "frozen-silent",
      messages: nudgeMessages(SID, 150000),
    },
    {
      label: "ratchet-down-silent",
      messages: nudgeMessages(SID, 100000),
    },
    {
      label: "re-trigger-after-ratchet",
      messages: nudgeMessages(SID, 135000),
    },
    {
      label: "urgent-trigger",
      messages: nudgeMessages(SID, 165000),
    },
    {
      label: "gate-closed-no-compress-tool",
      messages: nudgeMessages(SID, 165000),
      hasCompressTool: false,
    },
    {
      label: "gate-closed-no-nudge-config",
      messages: nudgeMessages(SID, 165000),
      config: {
        activeMessages: 2,
        activeTokens: 0,
        compress: { thresholdTokens: 0 },
        dedup: {},
        purgeErrors: {},
      },
    },
  ],
};

const REF_SID = "golden-pi-g-ref-01";

function refMessages(sessionID: string): PiAgentMessage[] {
  return [
    userMsg([textPart("part-a"), textPart("part-b")], { id: "u1" }),
    assistantMsg([toolCallPart("c1", "bash", { input: "" })], { id: "a1" }),
    toolResultMsg("c1", "bash", [textPart("tool-out")], { id: "tr1" }),
    assistantMsg([textPart("text-a"), textPart("text-b")], { id: "a2" }),
    assistantMsg([toolCallPart("c3", "bash", { input: "x" })], { id: "a3" }),
    userMsg([{ type: "image", data: "eA==", mimeType: "image/png" }], {
      id: "u4",
    }),
    userMsg("note m0009 inline", { id: "u6" }),
  ];
}

export const G_REF_01: Scenario = {
  id: "G-REF-01",
  sessionID: REF_SID,
  config: { activeMessages: 0, dedup: {}, purgeErrors: {} },
  rounds: [
    {
      label: "injection-branches",
      messages: refMessages(REF_SID),
    },
    {
      label: "strip-reinject-idempotent",
      messages: refMessages(REF_SID),
    },
    {
      label: "fold-renumbering-covered-messages-no-ref",
      messages: [
        userMsg("hello", { id: "u1" }),
        assistantMsg([toolCallPart("call-1", "bash", { cmd: "x" })], {
          id: "a1",
        }),
        toolResultMsg("call-1", "bash", [textPart("data")], { id: "tr1" }),
        userMsg("again", { id: "u2" }),
        assistantMsg([toolCallPart("call-2", "bash", { cmd: "x" })], {
          id: "a2",
        }),
        toolResultMsg("call-2", "bash", [textPart("done")], { id: "tr2" }),
      ],
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "u2",
          messageIds: ["a1", "tr1", "u2"],
          summary: "test summary.",
          title: "test",
          compressedTokens: 1500,
          summaryTokens: 80,
        },
      },
    },
  ],
};
