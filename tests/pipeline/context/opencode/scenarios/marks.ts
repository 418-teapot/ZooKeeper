import type { OpenCodeMessage } from "../../../../../src/adapters/opencode/types.js";
import {
  assistantMsg,
  toolCallPart,
  toolMsg,
  toolResultPart,
  userMsg,
} from "../messages.js";
import type { Scenario } from "../types.js";

const LONG = "x".repeat(500);

const SHORT = "ok";

interface Call {
  id: string;
  args: Record<string, unknown>;
  output?: string;
  error?: boolean;
}

interface Turn {
  userText: string;
  calls: Call[];
  inputTokens?: number;
}

function turnMessages(turn: Turn): OpenCodeMessage[] {
  const firstId = turn.calls[0]?.id ?? "none";
  const messages: OpenCodeMessage[] = [
    userMsg(turn.userText, { id: `u-${firstId}` }),
    assistantMsg(
      turn.calls.map((call) => toolCallPart(call.id, "bash", call.args)),
      {
        id: `a-${firstId}`,
        ...(turn.inputTokens !== undefined
          ? { usage: { input: turn.inputTokens, output: 200 } }
          : {}),
      },
    ),
  ];
  for (const call of turn.calls) {
    messages.push(
      toolMsg(
        [
          toolResultPart(
            call.id,
            "bash",
            call.output ?? (call.error ? "error output" : LONG),
            call.error === true,
          ),
        ],
        { id: `tr-${call.id}` },
      ),
    );
  }
  return messages;
}

function longView(turns: Turn[]): OpenCodeMessage[] {
  const fillers: Turn[] = Array.from({ length: 7 }, (_, index) => ({
    userText: `filler ${index}`,
    calls: [{ id: `f${index}`, args: { cmd: "echo filler" }, output: SHORT }],
  }));
  return [...fillers, ...turns].flatMap(turnMessages);
}

function duplicateTurn(inputTokens: number, output: string): Turn {
  return {
    userText: "do it",
    calls: [
      { id: "c1", args: { cmd: "echo hello" }, output },
      { id: "c2", args: { cmd: "echo hello" }, output },
    ],
    inputTokens,
  };
}

const DEDUP_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  releasedPercent: 0,
  compress: { thresholdTokens: 0 },
  dedup: { minMessages: 20, thresholdContext: 100000 },
  purgeErrors: {},
};

export const G_MS_01: Scenario = {
  id: "G-MS-01",
  sessionID: "golden-g-ms-01",
  config: DEDUP_CONFIG,
  rounds: [
    {
      label: "gate-closed-below-threshold",
      messages: longView([duplicateTurn(99000, LONG)]),
      action: { kind: "set-model-limit", context: 200000 },
    },
    {
      label: "protected-window-skips",
      messages: longView([duplicateTurn(100000, LONG)]),
      config: { ...DEDUP_CONFIG, activeMessages: 2 },
    },
    {
      label: "gate-open-marks-created-not-applied",
      messages: longView([duplicateTurn(100000, LONG)]),
    },
    {
      label: "applies-next-turn",
      messages: longView([duplicateTurn(100000, LONG)]),
    },
    {
      label: "zero-benefit-short-output",
      messages: longView([
        duplicateTurn(100000, LONG),
        {
          userText: "again",
          calls: [
            { id: "c3", args: { cmd: "echo hi" }, output: SHORT },
            { id: "c4", args: { cmd: "echo hi" }, output: SHORT },
          ],
        },
      ]),
    },
    {
      label: "idempotent-rerun-no-new-marks",
      messages: longView([duplicateTurn(100000, LONG)]),
    },
  ],
};

const PURGE_CONFIG = {
  activeMessages: 0,
  activeTokens: 0,
  releasedPercent: 0,
  compress: { thresholdTokens: 0 },
  dedup: {},
  purgeErrors: { minMessages: 20, thresholdContext: 100000 },
};

export const G_MS_02: Scenario = {
  id: "G-MS-02",
  sessionID: "golden-g-ms-02",
  config: PURGE_CONFIG,
  rounds: [
    {
      label: "marks-error-input-pending-released",
      messages: longView([
        {
          userText: "do it",
          calls: [{ id: "ce1", args: { cmd: LONG }, error: true }],
          inputTokens: 100000,
        },
      ]),
      action: { kind: "set-model-limit", context: 200000 },
    },
    {
      label: "applies-next-turn",
      messages: longView([
        {
          userText: "do it",
          calls: [{ id: "ce1", args: { cmd: LONG }, error: true }],
          inputTokens: 100000,
        },
      ]),
    },
    {
      label: "completed-parts-ignored",
      messages: longView([
        {
          userText: "do it",
          calls: [{ id: "ce1", args: { cmd: LONG }, error: true }],
          inputTokens: 100000,
        },
        {
          userText: "again",
          calls: [{ id: "c2", args: { cmd: "echo hello" } }],
          inputTokens: 100000,
        },
      ]),
    },
    {
      label: "zero-benefit-short-input",
      messages: longView([
        {
          userText: "do it",
          calls: [{ id: "ce1", args: { cmd: LONG }, error: true }],
          inputTokens: 100000,
        },
        {
          userText: "again",
          calls: [{ id: "ce3", args: { cmd: "ok" }, error: true }],
          inputTokens: 100000,
        },
      ]),
    },
    {
      label: "protected-tool-skipped",
      messages: longView([
        {
          userText: "do it",
          calls: [{ id: "ce1", args: { cmd: LONG }, error: true }],
          inputTokens: 100000,
        },
        {
          userText: "again",
          calls: [{ id: "ce4", args: { cmd: LONG }, error: true }],
          inputTokens: 100000,
        },
      ]),
      config: {
        ...PURGE_CONFIG,
        purgeErrors: {
          minMessages: 20,
          thresholdContext: 100000,
          protectedTools: ["bash"],
        },
      },
    },
  ],
};

function growthView(turns: number): OpenCodeMessage[] {
  return Array.from({ length: turns }, (_, index) => {
    const id = `c${index * 2 + 1}`;
    return turnMessages({
      userText: `call ${id}`,
      calls: [{ id, args: { cmd: `echo ${id}` } }],
      inputTokens: 100000,
    });
  }).flat();
}

export const G_MS_04: Scenario = {
  id: "G-MS-04",
  sessionID: "golden-g-ms-04",
  config: {
    activeMessages: 0,
    activeTokens: 0,
    releasedPercent: 5,
    compress: {},
    dedup: {},
    purgeErrors: {},
  },
  rounds: [
    {
      label: "accumulate-below-threshold",
      messages: growthView(1),
      action: {
        kind: "add-mark",
        callID: "c1",
        tokens: 2400,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "accumulate-more",
      messages: growthView(2),
      action: {
        kind: "add-mark",
        callID: "c3",
        tokens: 1000,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "reach-threshold-release",
      messages: growthView(3),
      action: {
        kind: "add-mark",
        callID: "c5",
        tokens: 1600,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "seed-pending-below-threshold",
      messages: growthView(4),
      action: {
        kind: "add-mark",
        callID: "c7",
        tokens: 100,
        effective: false,
        action: "tool-output",
      },
    },
    {
      label: "forced-flush-view-change",
      messages: growthView(5),
      action: { kind: "set-pending-view-change" },
    },
    {
      label: "no-pending-no-notification",
      messages: growthView(6),
    },
  ],
};
