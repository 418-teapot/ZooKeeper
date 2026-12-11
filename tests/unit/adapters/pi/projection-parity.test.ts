import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { factsFromContextMessages } from "../../../../src/adapters/pi/hydrate.js";
import {
  createPiSubagentDriver,
  type PiAgentSession,
  type PiSessionEvent,
} from "../../../../src/adapters/pi/subagent.js";
import type { RunFact } from "../../../../src/core/subagent/run-log.js";
import { createRunLog } from "../../../../src/core/subagent/run-log.js";

function text(value: string): { type: "text"; text: string } {
  return { type: "text", text: value };
}

function thinking(value: string): { type: "thinking"; thinking: string } {
  return { type: "thinking", thinking: value };
}

const ACTIVITY = {
  prompt: "SUMMARY: fix the flaky test\n\nCONTEXT: it fails intermittently",
  first: {
    content: [thinking("let me look at the test"), text("reading it")],
    usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 5 },
    timestamp: 1_700_000_000_000,
  },
  call: {
    id: "tc-1",
    name: "bash",
    args: { command: "bun test", timeout: 60 },
    text: "running the suite",
    usage: { input: 40, output: 8, totalTokens: 48 },
    timestamp: 1_700_000_001_000,
    result: "1 failing",
    isError: false,
  },
  steer: {
    text: "and now add a regression test",
    timestamp: 1_700_000_002_000,
  },
  last: {
    content: [text("added the test")],
    usage: { input: 12, output: 3 },
    timestamp: 1_700_000_003_000,
  },
} as const;

function callBlocks(): unknown[] {
  return [
    text(ACTIVITY.call.text),
    {
      type: "toolCall",
      id: ACTIVITY.call.id,
      name: ACTIVITY.call.name,
      arguments: ACTIVITY.call.args,
    },
  ];
}

function liveEvents(): PiSessionEvent[] {
  return [
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: ACTIVITY.first.content,
        usage: ACTIVITY.first.usage,
        stopReason: "toolUse",
      },
    },
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: callBlocks(),
        usage: ACTIVITY.call.usage,
        stopReason: "toolUse",
      },
    },
    {
      type: "tool_execution_start",
      toolCallId: ACTIVITY.call.id,
      toolName: ACTIVITY.call.name,
      args: ACTIVITY.call.args,
    },
    {
      type: "tool_execution_end",
      toolCallId: ACTIVITY.call.id,
      toolName: ACTIVITY.call.name,
      result: { content: [text(ACTIVITY.call.result)] },
      isError: ACTIVITY.call.isError,
    },
    {
      type: "message_end",
      message: { role: "user", content: [text(ACTIVITY.steer.text)] },
    },
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: ACTIVITY.last.content,
        usage: ACTIVITY.last.usage,
        stopReason: "stop",
      },
    },
    { type: "agent_end" },
  ];
}

function persistedMessages(): unknown[] {
  return [
    { role: "user", content: [text(ACTIVITY.prompt)], timestamp: 0 },
    {
      role: "assistant",
      content: ACTIVITY.first.content,
      usage: ACTIVITY.first.usage,
      timestamp: ACTIVITY.first.timestamp,
    },
    {
      role: "assistant",
      content: callBlocks(),
      usage: ACTIVITY.call.usage,
      timestamp: ACTIVITY.call.timestamp,
    },
    {
      role: "toolResult",
      toolCallId: ACTIVITY.call.id,
      toolName: ACTIVITY.call.name,
      content: [text(ACTIVITY.call.result)],
      isError: ACTIVITY.call.isError,
      timestamp: ACTIVITY.call.timestamp,
    },
    {
      role: "user",
      content: [text(ACTIVITY.steer.text)],
      timestamp: ACTIVITY.steer.timestamp,
    },
    {
      role: "assistant",
      content: ACTIVITY.last.content,
      usage: ACTIVITY.last.usage,
      timestamp: ACTIVITY.last.timestamp,
    },
  ];
}

async function driveLive(): Promise<readonly RunFact[]> {
  let listener: ((event: PiSessionEvent) => void) | undefined;
  const session: PiAgentSession = {
    subscribe(l) {
      listener = l;
      return () => {
        listener = undefined;
      };
    },
    async prompt(prompt) {
      listener?.({
        type: "message_end",
        message: { role: "user", content: [text(prompt)] },
      });
      for (const event of liveEvents()) listener?.(event);
    },
    abort() {},
    dispose() {},
  };
  const driver = createPiSubagentDriver({
    createSession: async () => ({ session }),
    createSessionManager: async () => ({ getSessionId: () => "child" }),
    resolveModel: async (model) => ({
      model,
      modelRuntime: { getModel: () => undefined },
    }),
  });
  const log = createRunLog();
  await driver.run(
    { agent: "beaver", prompt: ACTIVITY.prompt, model: "p/m" },
    { signal: new AbortController().signal, log },
  );
  return log.facts();
}

function normalized(facts: readonly RunFact[]): Array<Record<string, unknown>> {
  return facts.map((fact) => ({ ...fact, at: 0 }));
}

describe("run fact projection — live and replayed observation agree", () => {
  it("derives the same fact sequence from events and from persisted messages", async () => {
    const live = normalized(await driveLive());
    const replayed = normalized(factsFromContextMessages(persistedMessages()));
    assert.deepEqual(
      live.map((fact) => fact.type),
      [
        "user_message",
        "message_end",
        "message_end",
        "tool_start",
        "tool_end",
        "user_message",
        "message_end",
      ],
      "the live path records the scripted activity in order",
    );
    assert.deepEqual(replayed, live);
  });

  it("records the same untruncated content and usage on both paths", async () => {
    const live = await driveLive();
    const replayed = factsFromContextMessages(persistedMessages());
    const usageOf = (facts: readonly RunFact[]) =>
      facts.flatMap((fact) =>
        fact.type === "message_end" && fact.usage !== undefined
          ? [fact.usage]
          : [],
      );
    const argsOf = (facts: readonly RunFact[]) =>
      facts.flatMap((fact) => (fact.type === "tool_start" ? [fact.args] : []));
    const resultOf = (facts: readonly RunFact[]) =>
      facts.flatMap((fact) => (fact.type === "tool_end" ? [fact.content] : []));
    assert.deepEqual(usageOf(live), [
      { input: 100, output: 20, cacheRead: 900 },
      { input: 40, output: 8, totalTokens: 48 },
      { input: 12, output: 3 },
    ]);
    assert.deepEqual(usageOf(replayed), usageOf(live));
    assert.deepEqual(argsOf(live), [ACTIVITY.call.args]);
    assert.deepEqual(argsOf(replayed), argsOf(live));
    assert.deepEqual(resultOf(live), [[text(ACTIVITY.call.result)]]);
    assert.deepEqual(resultOf(replayed), resultOf(live));
  });
});
