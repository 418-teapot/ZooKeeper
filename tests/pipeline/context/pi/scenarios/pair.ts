import type { PiAgentMessage } from "../../../../../src/adapters/pi/types.js";
import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolResultMsg,
  userMsg,
} from "../messages.js";
import type { Scenario } from "../types.js";

const SID = "golden-pi-pair-01";

function pairView(): PiAgentMessage[] {
  return [
    userMsg("开场问题", { id: "u0" }),
    assistantMsg([toolCallPart("call-1", "bash", { cmd: "ls" })], { id: "a1" }),
    toolResultMsg("call-1", "bash", [textPart("data 1")], { id: "tr1" }),
    assistantMsg([toolCallPart("call-2", "bash", { cmd: "find" })], {
      id: "a2",
    }),
    toolResultMsg("call-2", "bash", [textPart("data 2")], { id: "tr2" }),
    userMsg("最后一个问题", { id: "u3" }),
    assistantMsg([textPart("回答完毕")], { id: "a4" }),
  ];
}

const BASE_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  dedup: {},
  purgeErrors: {},
  compress: {
    thresholdTokens: 5,
    maxRanges: 8,
  },
  decompress: { maxFillPercent: 90 },
};

export const PI_PAIR_01: Scenario = {
  id: "PI-PAIR-01",
  sessionID: SID,
  config: BASE_CONFIG,
  rounds: [
    {
      label: "baseline",
      messages: pairView(),
    },
    {
      label: "fold-first-pair",
      messages: pairView(),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m2",
            toRef: "m2",
            title: "第一对",
            summary: "first pair.",
          },
        ],
      },
    },
    {
      label: "fold-second-pair",
      messages: pairView(),
      action: {
        kind: "compress-tool",
        ranges: [
          {
            fromRef: "m3",
            toRef: "m3",
            title: "第二对",
            summary: "second pair.",
          },
        ],
      },
    },
    {
      label: "restore-first-pair",
      messages: pairView(),
      action: { kind: "decompress-tool", blockId: "b1" },
    },
  ],
};
