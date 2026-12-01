import type { PiAgentMessage } from "../../../../../src/adapters/pi/types.js";
import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolResultMsg,
  userMsg,
} from "../messages.js";
import type { Scenario } from "../types.js";

const BASE_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  compress: {},
  dedup: {},
  purgeErrors: {},
};

function smallConversation(sessionID: string): PiAgentMessage[] {
  const msgs: PiAgentMessage[] = [userMsg("开场问题", { id: "u0" })];
  for (let i = 1; i <= 8; i++) {
    msgs.push(
      assistantMsg([toolCallPart(`c-a${i}`, "bash", { cmd: "x" })], {
        id: `a${i}`,
      }),
    );
    msgs.push(
      toolResultMsg(`c-a${i}`, "bash", [textPart(`data ${i}`)], {
        id: `tr${i}`,
      }),
    );
  }
  msgs.push(userMsg("最后一个问题", { id: "u9" }));
  msgs.push(assistantMsg([textPart("回答完毕")], { id: "a10" }));
  return msgs;
}

export const G_FOLD_01: Scenario = {
  id: "G-FOLD-01",
  sessionID: "golden-pi-g-fold-01",
  config: BASE_CONFIG,
  rounds: [
    {
      label: "baseline-no-blocks",
      messages: smallConversation("golden-pi-g-fold-01"),
    },
    {
      label: "create-two-blocks-fold",
      messages: smallConversation("golden-pi-g-fold-01"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a2",
          messageIds: ["u0", "a1", "tr1", "a2", "tr2"],
          summary: "first segment summary.",
          title: "第一段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
    {
      label: "add-second-block-fold",
      messages: smallConversation("golden-pi-g-fold-01"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a6",
          messageIds: ["a4", "tr4", "a5", "tr5", "a6", "tr6"],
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
  sessionID: "golden-pi-g-fold-02",
  config: BASE_CONFIG,
  rounds: [
    {
      label: "create-b1",
      messages: smallConversation("golden-pi-g-fold-02"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a2",
          messageIds: ["u0", "a1", "tr1", "a2", "tr2"],
          summary: "first segment summary.",
          title: "第一段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
    {
      label: "create-b2",
      messages: smallConversation("golden-pi-g-fold-02"),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a6",
          messageIds: ["a4", "tr4", "a5", "tr5", "a6", "tr6"],
          summary: "second segment summary.",
          title: "第二段",
          compressedTokens: 900,
          summaryTokens: 40,
        },
      },
    },
    {
      label: "deactivate-b1",
      messages: smallConversation("golden-pi-g-fold-02"),
      action: { kind: "stale-block", blockId: 1 },
    },
    {
      label: "deactivate-b2-view-restored",
      messages: smallConversation("golden-pi-g-fold-02"),
      action: { kind: "stale-block", blockId: 2 },
    },
  ],
};

export const G_FOLD_03: Scenario = {
  id: "G-FOLD-03",
  sessionID: "golden-pi-g-fold-03",
  config: { ...BASE_CONFIG, releasedPercent: 5 },
  rounds: [
    {
      label: "create-block-fold",
      messages: revertView(),
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "tr3",
          messageIds: ["u3", "a3", "tr3"],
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

function revertView(): PiAgentMessage[] {
  return [
    userMsg("hello", { id: "u0" }),
    assistantMsg([toolCallPart("call-1", "bash", { cmd: "x" })], { id: "a1" }),
    toolResultMsg("call-1", "bash", [textPart("data")], { id: "tr1" }),
    assistantMsg([toolCallPart("call-2", "bash", { cmd: "y" })], { id: "a2" }),
    toolResultMsg("call-2", "bash", [textPart("done")], { id: "tr2" }),
    userMsg("third", { id: "u3" }),
    assistantMsg([toolCallPart("call-3", "bash", { cmd: "z" })], { id: "a3" }),
    toolResultMsg("call-3", "bash", [textPart("third output")], {
      id: "tr3",
    }),
  ];
}

function revertedView(): PiAgentMessage[] {
  return revertView().slice(0, 5);
}

function compactionBoundaryMsg(text: string): PiAgentMessage {
  const message = userMsg(text) as unknown as Record<string, unknown>;
  message.summary = true;
  return message as unknown as PiAgentMessage;
}

export const G_FOLD_04: Scenario = {
  id: "G-FOLD-04",
  sessionID: "golden-pi-g-fold-04",
  config: BASE_CONFIG,
  rounds: [
    {
      label: "baseline-refs",
      messages: [
        userMsg("hello", { id: "u0" }),
        assistantMsg([toolCallPart("call-1", "bash", { cmd: "x" })], {
          id: "a1",
        }),
        toolResultMsg("call-1", "bash", [textPart("data one")], { id: "tr1" }),
        assistantMsg([toolCallPart("call-2", "bash", { cmd: "x" })], {
          id: "a2",
        }),
        toolResultMsg("call-2", "bash", [textPart("data two")], { id: "tr2" }),
        assistantMsg([toolCallPart("call-3", "bash", { cmd: "x" })], {
          id: "a3",
        }),
        toolResultMsg("call-3", "bash", [textPart("data three")], {
          id: "tr3",
        }),
        assistantMsg([toolCallPart("call-4", "bash", { cmd: "x" })], {
          id: "a4",
        }),
        toolResultMsg("call-4", "bash", [textPart("data four")], {
          id: "tr4",
        }),
        assistantMsg([toolCallPart("call-5", "bash", { cmd: "x" })], {
          id: "a5",
        }),
        toolResultMsg("call-5", "bash", [textPart("data five")], {
          id: "tr5",
        }),
      ],
      action: {
        kind: "create-block",
        plan: {
          anchorMessageId: "a4",
          messageIds: ["a1", "tr1", "a2", "tr2", "a3", "tr3", "a4", "tr4"],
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
        compactionBoundaryMsg("compaction summary"),
        userMsg("hello", { id: "u0" }),
        assistantMsg([toolCallPart("call-5", "bash", { cmd: "x" })], {
          id: "a5",
        }),
        toolResultMsg("call-5", "bash", [textPart("data five")], {
          id: "tr5",
        }),
        userMsg("again", { id: "u6" }),
        assistantMsg([toolCallPart("call-7", "bash", { cmd: "x" })], {
          id: "a7",
        }),
        toolResultMsg("call-7", "bash", [textPart("data seven")], {
          id: "tr7",
        }),
      ],
    },
    {
      label: "compaction-stable-renumber-continues",
      messages: [
        compactionBoundaryMsg("compaction summary"),
        userMsg("hello", { id: "u0" }),
        assistantMsg([toolCallPart("call-5", "bash", { cmd: "x" })], {
          id: "a5",
        }),
        toolResultMsg("call-5", "bash", [textPart("data five")], {
          id: "tr5",
        }),
        userMsg("again", { id: "u6" }),
        assistantMsg([toolCallPart("call-7", "bash", { cmd: "x" })], {
          id: "a7",
        }),
        toolResultMsg("call-7", "bash", [textPart("data seven")], {
          id: "tr7",
        }),
      ],
    },
  ],
};
