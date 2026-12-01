import type { Scenario } from "../types.js";
import {
  longConversation,
  makeRange,
  shortConversation,
} from "./conversation.js";

const SID = "golden-g-comp-01";

export function compressConfig() {
  return {
    activeMessages: 20,
    activeTokens: 20000,
    releasedPercent: 10,
    dedup: {},
    purgeErrors: {},
    compress: {
      thresholdTokens: 2000,
      maxRanges: 8,
    },
    decompress: { maxFillPercent: 90 },
  };
}

export const G_COMP_01: Scenario = {
  id: "G-COMP-01",
  sessionID: SID,
  config: compressConfig(),
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation(SID),
    },
    {
      label: "compress-tool-create-block",
      messages: longConversation(SID),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 9, "执行命令主题")],
      },
    },
    {
      label: "decompress-restore",
      messages: longConversation(SID),
      action: { kind: "decompress-tool", blockId: "b1" },
    },
  ],
};

export const G_COMP_02: Scenario = {
  id: "G-COMP-02",
  sessionID: "golden-g-comp-02",
  config: compressConfig(),
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation("golden-g-comp-02"),
    },
    {
      label: "reject-cross-range-overlap",
      messages: longConversation("golden-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 4, "A"), makeRange(3, 6, "B")],
      },
    },
    {
      label: "reject-same-call-consumption",
      messages: longConversation("golden-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 4, "A"), makeRange(1, 8, "B")],
      },
    },
    {
      label: "reject-indexed-range-failure",
      messages: longConversation("golden-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 3, "ok"), makeRange(50, 55, "phantom")],
      },
    },
    {
      label: "reject-reversed-order",
      messages: longConversation("golden-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0007",
            toRef: "m0003",
            title: "reversed",
            summary: "reversed.",
          },
        ],
      },
    },
    {
      label: "reject-batch-range-overlap",
      messages: longConversation("golden-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 6, "主题一"), makeRange(6, 10, "主题二")],
      },
    },
    {
      label: "batch-two-ranges-success",
      messages: longConversation("golden-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 3, "主题一"), makeRange(4, 6, "主题二")],
      },
    },
  ],
};

export const G_COMP_03: Scenario = {
  id: "G-COMP-03",
  sessionID: "golden-g-comp-03",
  config: { ...compressConfig(), activeMessages: 10 },
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation("golden-g-comp-03"),
    },
    {
      label: "compress-first-generation",
      messages: longConversation("golden-g-comp-03"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 6, "第一段")],
      },
    },
    {
      label: "consume-b1-wider-range",
      messages: longConversation("golden-g-comp-03"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 9, "第二段")],
      },
    },
    {
      label: "third-generation-reabsorbs-inactive",
      messages: longConversation("golden-g-comp-03"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0003",
            title: "第三段",
            summary: "第三段",
          },
        ],
      },
    },
  ],
};

export const G_COMP_04: Scenario = {
  id: "G-COMP-04",
  sessionID: "golden-g-comp-04",
  config: {
    activeMessages: 20,
    activeTokens: 300,
    releasedPercent: 10,
    dedup: {},
    purgeErrors: {},
    compress: {
      thresholdTokens: 80,
      maxRanges: 8,
    },
    decompress: { maxFillPercent: 90 },
  },
  rounds: [
    {
      label: "baseline-refs",
      messages: shortConversation("golden-g-comp-04"),
    },
    {
      label: "gate-reversed-order",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0008",
            toRef: "m0002",
            title: "reversed",
            summary: "reversed.",
          },
        ],
      },
    },
    {
      label: "gate-protection-zone",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 29, "protected")],
      },
    },
    {
      label: "gate-user-instruction",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(0, 4, "first-user")],
      },
    },
    {
      label: "gate-phantom-low-benefit",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 2, "phantom")],
      },
    },
    {
      label: "create-b1",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 3, "已有")],
      },
    },
    {
      label: "gate-negative-benefit",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0007",
            title: "negative",
            summary: "s".repeat(2000),
          },
        ],
      },
    },
    {
      label: "gate-no-new-content",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0002",
            title: "exact-again",
            summary: "exact.",
          },
        ],
      },
    },
    {
      label: "consume-b1-create-b2",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 7, "更宽")],
      },
    },
    {
      label: "gate-partial-overlap-unreachable",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0005",
            title: "overlap",
            summary: "overlap.",
          },
        ],
      },
    },
    {
      label: "gate-stale-summary-ref",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0032",
            toRef: "m0006",
            title: "stale",
            summary: "stale.",
          },
        ],
      },
    },
    {
      label: "gate-unknown-ref",
      messages: shortConversation("golden-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m9999",
            toRef: "m0006",
            title: "unknown",
            summary: "unknown.",
          },
        ],
      },
    },
  ],
};
