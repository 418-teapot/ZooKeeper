import type { Scenario } from "../types.js";
import { longConversation, makeRange } from "./conversation.js";

const SID = "golden-pi-g-dec-01";

function decConfig(maxFillPercent: number) {
  return {
    activeMessages: 15,
    activeTokens: 20000,
    releasedPercent: 10,
    dedup: {},
    purgeErrors: {},
    compress: {
      thresholdTokens: 2000,
      maxRanges: 8,
    },
    decompress: { maxFillPercent },
  };
}

export const G_DEC_01: Scenario = {
  id: "G-DEC-01",
  sessionID: SID,
  config: decConfig(90),
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation(SID),
    },
    {
      label: "create-b1",
      messages: longConversation(SID),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 6, "第一段")],
      },
    },
    {
      label: "consume-b1-create-b2",
      messages: longConversation(SID),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0011",
            title: "第二段",
            summary: "用户请求执行命令，助手完成了操作。",
          },
        ],
      },
    },
    {
      label: "recall-inactive-b1",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b1" },
    },
    {
      label: "restore-active-b2",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b2" },
    },
    {
      label: "recall-b1-idempotent",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b1" },
    },
    {
      label: "recall-b2-after-restore",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b2" },
    },
    {
      label: "decompress-nonexistent",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b99" },
    },
    {
      label: "decompress-bad-format",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "3" },
    },
    {
      label: "create-long-summary-block",
      messages: longConversation(SID),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(9, 12, "长摘要", "x".repeat(17000))],
      },
    },
    {
      label: "consume-b3-create-b4",
      messages: longConversation(SID),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0010",
            toRef: "m0015",
            title: "第四段",
            summary: "第四段",
          },
        ],
      },
    },
    {
      label: "recall-truncated",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b3" },
    },
  ],
};

export const G_DEC_02: Scenario = {
  id: "G-DEC-02",
  sessionID: "golden-pi-g-dec-02",
  config: decConfig(30),
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation("golden-pi-g-dec-02"),
    },
    {
      label: "create-b1",
      messages: longConversation("golden-pi-g-dec-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 6, "第一段")],
      },
    },
    {
      label: "restore-no-model-limit-skipped",
      messages: longConversation("golden-pi-g-dec-02"),
      action: { kind: "decompress-tool", blockId: "b1" },
    },
    {
      label: "create-b2",
      messages: longConversation("golden-pi-g-dec-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(6, 9, "第四段")],
      },
    },
    {
      label: "set-limit-20k",
      messages: longConversation("golden-pi-g-dec-02"),
      action: { kind: "set-model-limit", context: 20000 },
    },
    {
      label: "restore-rejected-at-limit",
      messages: longConversation("golden-pi-g-dec-02"),
      action: { kind: "decompress-tool", blockId: "b2" },
    },
    {
      label: "set-limit-500k",
      messages: longConversation("golden-pi-g-dec-02"),
      action: { kind: "set-model-limit", context: 500000 },
    },
    {
      label: "restore-allowed-at-limit",
      messages: longConversation("golden-pi-g-dec-02"),
      action: { kind: "decompress-tool", blockId: "b2" },
    },
  ],
};
