import type { Scenario } from "../types.js";
import {
  longConversation,
  makeRange,
  refFor,
  shortConversation,
} from "./conversation.js";

const SID = "golden-pi-g-comp-01";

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
  sessionID: "golden-pi-g-comp-02",
  config: compressConfig(),
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation("golden-pi-g-comp-02"),
    },
    {
      label: "reject-cross-range-overlap",
      messages: longConversation("golden-pi-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 4, "A"), makeRange(3, 6, "B")],
      },
    },
    {
      label: "reject-same-call-consumption",
      messages: longConversation("golden-pi-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 4, "A"), makeRange(1, 8, "B")],
      },
    },
    {
      label: "reject-indexed-range-failure",
      messages: longConversation("golden-pi-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 3, "ok"), makeRange(50, 55, "phantom")],
      },
    },
    {
      label: "reject-reversed-order",
      messages: longConversation("golden-pi-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: refFor(6),
            toRef: refFor(2),
            title: "reversed",
            summary: "reversed.",
          },
        ],
      },
    },
    {
      label: "reject-batch-range-overlap",
      messages: longConversation("golden-pi-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 6, "主题一"), makeRange(6, 10, "主题二")],
      },
    },
    {
      label: "batch-two-ranges-success",
      messages: longConversation("golden-pi-g-comp-02"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 3, "主题一"), makeRange(4, 6, "主题二")],
      },
    },
  ],
};

export const G_COMP_03: Scenario = {
  id: "G-COMP-03",
  sessionID: "golden-pi-g-comp-03",
  config: compressConfig(),
  rounds: [
    {
      label: "baseline-refs",
      messages: longConversation("golden-pi-g-comp-03"),
    },
    {
      label: "compress-first-generation",
      messages: longConversation("golden-pi-g-comp-03"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 6, "第一段")],
      },
    },
    {
      label: "consume-b1-wider-range",
      messages: longConversation("golden-pi-g-comp-03"),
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
      label: "third-generation-reabsorbs-inactive",
      messages: longConversation("golden-pi-g-comp-03"),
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
  sessionID: "golden-pi-g-comp-04",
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
      messages: shortConversation("golden-pi-g-comp-04"),
    },
    {
      label: "gate-reversed-order",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: refFor(13),
            toRef: refFor(2),
            title: "reversed",
            summary: "reversed.",
          },
        ],
      },
    },
    {
      label: "gate-protection-zone",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 29, "protected")],
      },
    },
    {
      label: "gate-user-instruction",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(0, 4, "user-instruction")],
      },
    },
    {
      label: "gate-phantom-low-benefit",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [makeRange(1, 3, "phantom")],
      },
    },
    {
      label: "gate-negative-benefit",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0008",
            title: "negative",
            summary: "s".repeat(2000),
          },
        ],
      },
    },
    {
      label: "gate-no-new-content",
      messages: shortConversation("golden-pi-g-comp-04"),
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
      label: "create-b1",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0008",
            title: "已有",
            summary: "用户请求执行命令，助手完成了操作。",
          },
        ],
      },
    },
    {
      label: "gate-partial-overlap-active",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0023",
            title: "overlap",
            summary: "overlap.",
          },
        ],
      },
    },
    {
      label: "consume-b1-create-b2",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0002",
            toRef: "m0010",
            title: "更宽",
            summary: "更宽",
          },
        ],
      },
    },
    {
      label: "gate-stale-summary-ref",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m0043",
            toRef: refFor(6),
            title: "stale",
            summary: "stale.",
          },
        ],
      },
    },
    {
      label: "gate-unknown-ref",
      messages: shortConversation("golden-pi-g-comp-04"),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m9999",
            toRef: refFor(6),
            title: "unknown",
            summary: "unknown.",
          },
        ],
      },
    },
  ],
};
