import { msg, msgWithInfo, textPart, toolPart } from "../messages.js";
import type { Scenario } from "../types.js";

const SID = "golden-g-nudge-01";

function nudgeMessages(sessionID: string, inputTokens: number) {
  return [
    msg("user", "u1", [textPart("hello")], sessionID),
    msg("assistant", "a1", [toolPart("call-1", "data one")], undefined, {
      input: inputTokens,
      output: 100,
    }),
    msg("user", "u2", [textPart("again")], sessionID),
    msg("assistant", "a2", [toolPart("call-2", "data two")]),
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

const REF_SID = "golden-g-ref-01";

function refMessages(sessionID: string) {
  return [
    msg("user", "u1", [textPart("part-a"), textPart("part-b")], sessionID),
    msg("assistant", "a1", [toolPart("c1", "tool-out")]),
    msg("assistant", "a2", [textPart("text-a"), textPart("text-b")]),
    msgWithInfo({ role: "assistant", id: "a3" }, [
      { type: "tool", callID: "c3", state: { input: "x" }, tool: "bash" },
    ]),
    msgWithInfo({ role: "user", id: "u4", sessionID }, [
      { type: "custom", value: "x" },
    ]),
    msg("user", "u5", [textPart("ignored", true)], sessionID),
    msg("user", "u6", [textPart("note m0009 inline")], sessionID),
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
        msg("user", "u1", [textPart("hello")], REF_SID),
        msg("assistant", "a1", [toolPart("call-1", "data")]),
        msg("user", "u2", [textPart("again")], REF_SID),
        msg("assistant", "a2", [toolPart("call-2", "done")]),
      ],
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "u2",
          messageIds: ["a1", "u2"],
          summary: "test summary.",
          title: "test",
          compressedTokens: 1500,
          summaryTokens: 80,
        },
      },
    },
  ],
};
