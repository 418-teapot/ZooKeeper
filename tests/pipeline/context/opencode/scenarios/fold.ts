import { compactionSummaryMsg, msg, textPart, toolPart } from "../messages.js";
import type { Scenario } from "../types.js";

const BASE_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  compress: {},
  dedup: {},
  purgeErrors: {},
};

function smallConversation(sessionID: string) {
  const msgs = [msg("user", "u0", [textPart("开场问题")], sessionID)];
  for (let i = 1; i <= 8; i++) {
    msgs.push(
      msg("assistant", `a${i}`, [toolPart(`c-a${i}`, `data ${i}`)], undefined),
    );
  }
  msgs.push(msg("user", "u9", [textPart("最后一个问题")], sessionID));
  msgs.push(msg("assistant", "a10", [textPart("回答完毕")]));
  return msgs;
}

export const G_FOLD_01: Scenario = {
  id: "G-FOLD-01",
  sessionID: "golden-g-fold-01",
  config: BASE_CONFIG,
  rounds: [
    {
      label: "baseline-no-blocks",
      messages: smallConversation("golden-g-fold-01"),
    },
    {
      label: "create-two-blocks-fold",
      messages: smallConversation("golden-g-fold-01"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a2",
          messageIds: ["u0", "a1", "a2"],
          summary: "first segment summary.",
          title: "第一段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
    {
      label: "add-second-block-fold",
      messages: smallConversation("golden-g-fold-01"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a6",
          messageIds: ["a4", "a5", "a6"],
          summary: "second segment summary.",
          title: "第二段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
  ],
};

export const G_FOLD_02: Scenario = {
  id: "G-FOLD-02",
  sessionID: "golden-g-fold-02",
  config: BASE_CONFIG,
  rounds: [
    {
      label: "create-b1",
      messages: smallConversation("golden-g-fold-02"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a2",
          messageIds: ["u0", "a1", "a2"],
          summary: "first segment summary.",
          title: "第一段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
    {
      label: "create-b2",
      messages: smallConversation("golden-g-fold-02"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a6",
          messageIds: ["a4", "a5", "a6"],
          summary: "second segment summary.",
          title: "第二段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
    {
      label: "deactivate-b1",
      messages: smallConversation("golden-g-fold-02"),
      action: { kind: "stale-block", blockId: 1 },
    },
    {
      label: "deactivate-b2-view-restored",
      messages: smallConversation("golden-g-fold-02"),
      action: { kind: "stale-block", blockId: 2 },
    },
  ],
};

export const G_FOLD_03: Scenario = {
  id: "G-FOLD-03",
  sessionID: "golden-g-fold-03",
  config: { ...BASE_CONFIG, releasedPercent: 5 },
  rounds: [
    {
      label: "create-block-fold",
      messages: revertView(),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a3",
          messageIds: ["u3", "a3"],
          summary: "third turn summary.",
          title: "third",
          compressedTokens: 1500,
          summaryTokens: 80,
        },
      },
    },
    {
      label: "seed-pending-marks",
      messages: revertView(),
      action: {
        kind: "add-mark",
        callID: "call-1",
        tokens: 100,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "seed-pending-mark-two",
      messages: revertView(),
      action: {
        kind: "add-mark",
        callID: "call-2",
        tokens: 200,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "revert-anchor-deleted-deactivate-flush",
      messages: revertedView(),
    },
    {
      label: "next-turn-release-applied",
      messages: revertedView(),
    },
    {
      label: "effective-marks-reapply",
      messages: revertedView(),
    },
  ],
};

function revertView() {
  return [
    msg("user", "u0", [textPart("hello")], "golden-g-fold-03"),
    msg("assistant", "a1", [toolPart("call-1", "data")]),
    msg("assistant", "a2", [toolPart("call-2", "done")]),
    msg("user", "u3", [textPart("third")], "golden-g-fold-03"),
    msg("assistant", "a3", [toolPart("call-3", "third output")]),
  ];
}

function revertedView() {
  return revertView().slice(0, 3);
}

export const G_FOLD_04: Scenario = {
  id: "G-FOLD-04",
  sessionID: "golden-g-fold-04",
  config: BASE_CONFIG,
  rounds: [
    {
      label: "baseline-refs",
      messages: [
        msg("user", "u0", [textPart("hello")], "golden-g-fold-04"),
        msg("assistant", "a1", [toolPart("call-1", "data one")]),
        msg("assistant", "a2", [toolPart("call-2", "data two")]),
        msg("assistant", "a3", [toolPart("call-3", "data three")]),
        msg("assistant", "a4", [toolPart("call-4", "data four")]),
        msg("assistant", "a5", [toolPart("call-5", "data five")]),
      ],
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a4",
          messageIds: ["a1", "a2", "a3", "a4"],
          summary: "early segment.",
          title: "compacted",
          compressedTokens: 1200,
          summaryTokens: 60,
        },
      },
    },
    {
      label: "compaction-deactivates-renumbers",
      messages: [
        compactionSummaryMsg(
          "boundary_2",
          "golden-g-fold-04",
          "compaction summary",
        ),
        msg("user", "u0", [textPart("hello")], "golden-g-fold-04"),
        msg("assistant", "a5", [toolPart("call-5", "data five")]),
        msg("user", "u6", [textPart("again")], "golden-g-fold-04"),
        msg("assistant", "a7", [toolPart("call-7", "data seven")]),
      ],
    },
    {
      label: "compaction-stable-renumber-continues",
      messages: [
        compactionSummaryMsg(
          "boundary_2",
          "golden-g-fold-04",
          "compaction summary",
        ),
        msg("user", "u0", [textPart("hello")], "golden-g-fold-04"),
        msg("assistant", "a5", [toolPart("call-5", "data five")]),
        msg("user", "u6", [textPart("again")], "golden-g-fold-04"),
        msg("assistant", "a7", [toolPart("call-7", "data seven")]),
      ],
    },
  ],
};
