import {
  assistantMsg,
  textPart,
  toolCallPart,
  toolResultMsg,
  userMsg,
} from "../messages.js";
import type { Scenario } from "../types.js";

const SID = "golden-pi-smoke-01";

function noUsageView() {
  return [
    userMsg("hello", { id: "u0", timestamp: 1 }),
    assistantMsg([toolCallPart("c1", "bash", { cmd: "ls" })], {
      id: "a1",
      timestamp: 2,
    }),
    toolResultMsg("c1", "bash", [textPart("total 12")], {
      id: "tr1",
      timestamp: 3,
    }),
    assistantMsg([textPart("done")], { id: "a2", timestamp: 4 }),
  ];
}

function usageView(inputTokens: number) {
  return [
    userMsg("hello", { id: "u0", timestamp: 1 }),
    assistantMsg([toolCallPart("c1", "bash", { cmd: "ls" })], {
      id: "a1",
      timestamp: 2,
      usage: { input: inputTokens, output: 200 },
    }),
    toolResultMsg("c1", "bash", [textPart("total 12")], {
      id: "tr1",
      timestamp: 3,
    }),
    assistantMsg([textPart("done")], { id: "a2", timestamp: 4 }),
  ];
}

function nudgeView(inputTokens: number) {
  return [
    userMsg("hello", { id: "u0", timestamp: 1 }),
    assistantMsg([toolCallPart("c1", "bash", { cmd: "ls" })], {
      id: "a1",
      timestamp: 2,
      usage: { input: inputTokens, output: 100 },
    }),
    toolResultMsg("c1", "bash", [textPart("total 12")], {
      id: "tr1",
      timestamp: 3,
    }),
    userMsg("again", { id: "u3", timestamp: 4 }),
    assistantMsg([textPart("done")], { id: "a2", timestamp: 5 }),
  ];
}

const BASE_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  releasedPercent: 0,
  compress: {},
  dedup: {},
  purgeErrors: {},
};

const NUDGE_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  nudge: {
    minContext: "60%",
    minContextCap: 200000,
    maxContext: "80%",
    maxContextCap: 300000,
    growthContext: "5%",
    growthContextCap: 10000,
  },
  compress: { thresholdTokens: 0 },
  dedup: {},
  purgeErrors: {},
};

export const PI_SMOKE_01: Scenario = {
  id: "PI-SMOKE-01",
  sessionID: SID,
  config: BASE_CONFIG,
  rounds: [
    {
      label: "seed-pending-mark",
      messages: noUsageView(),
      action: {
        kind: "add-mark",
        callID: "c1",
        tokens: 200,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "release-prune",
      messages: usageView(5000),
    },
    {
      label: "nudge-baseline-silent",
      messages: nudgeView(140000),
      action: { kind: "set-model-limit", context: 200000 },
      config: NUDGE_CONFIG,
      hasCompressTool: true,
    },
    {
      label: "nudge-gentle-fires",
      messages: nudgeView(150000),
      config: NUDGE_CONFIG,
      hasCompressTool: true,
    },
  ],
};
