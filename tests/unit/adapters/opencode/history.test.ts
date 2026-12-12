import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  history,
  sessionMessagesToRequestMessages,
} from "../../../../src/adapters/opencode/history.js";
import {
  type OpenCodeAssistantMessage,
  type OpenCodeMessage,
  type OpenCodeToolMessage,
  type OpenCodeToolResultPart,
  type OpenCodeUserMessage,
  readMessageUsage,
  type SessionMessageAssistant,
  type SessionMessageInfo,
} from "../../../../src/adapters/opencode/types.js";
import { canon } from "../../../../src/core/context/canon.js";
import {
  computeUnits,
  type HostMessage,
  type TextRegion,
} from "../../../../src/core/context/lens.js";
import {
  estimateMessageHeuristic,
  measureMessages,
} from "../../../../src/core/context/measure.js";
import {
  PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
  PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../../../../src/core/context/message-parts.js";
import { computeSpanHash } from "../../../../src/core/context/spanhash.js";
import {
  isInjectableRegion,
  type WritableRegion,
} from "../../../../src/core/context/writable-regions.js";
import { _resetForTesting } from "../../../../src/utils/logger.js";
import { makeMsg } from "../../../testkits/context.js";

afterEach(() => {
  _resetForTesting();
});

const MODEL_REF = { providerID: "anthropic", id: "claude-sonnet-4" } as never;

function userMsg(text: string, id = "u1"): OpenCodeUserMessage {
  return { id, role: "user", content: [{ type: "text", text }] };
}

function assistantMsg(
  content: OpenCodeAssistantMessage["content"],
  usage?: Record<string, unknown>,
  id = "a1",
): OpenCodeAssistantMessage {
  return {
    id,
    role: "assistant",
    content,
    ...(usage ? { metadata: { __zooUsage: usage } } : {}),
  };
}

function toolMsg(
  content: OpenCodeToolResultPart[],
  id = "t1",
): OpenCodeToolMessage {
  return { id, role: "tool", content };
}

function regionsOf(message: OpenCodeMessage): TextRegion[] {
  return history([message]).messages[0].regions;
}

function messagesOf(
  messages: OpenCodeMessage[] | null | undefined,
): HostMessage[] {
  return history(messages).messages;
}

describe("V2 part -> region mapping", () => {
  it("text part maps to an injectable content region", () => {
    const [region] = regionsOf(userMsg("Hello World"));
    assert.equal(region.kind, "content");
    assert.equal(region.get(), "Hello World");
    assert.equal(isInjectableRegion(region), true);
  });

  it("multiple text parts preserve order", () => {
    const regions = regionsOf({
      role: "user",
      content: [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
        { type: "text", text: "third" },
      ],
    });
    assert.deepEqual(
      regions.map((r) => r.kind),
      ["content", "content", "content"],
    );
    assert.deepEqual(
      regions.map((r) => r.get()),
      ["first", "second", "third"],
    );
  });

  it("reasoning part maps to a non-injectable thinking region", () => {
    const [region] = regionsOf(
      assistantMsg([{ type: "reasoning", text: "reasoning trace" }]),
    );
    assert.equal(region.kind, "thinking");
    assert.equal(region.get(), "reasoning trace");
    assert.equal(isInjectableRegion(region), false);
  });

  it("media part maps to a non-injectable empty content region", () => {
    const [region] = regionsOf({
      role: "user",
      content: [
        {
          type: "media",
          media: {
            source: { type: "base64", data: "eA==", mediaType: "image/png" },
          },
        },
      ],
    });
    assert.equal(region.kind, "content");
    assert.equal(region.get(), "");
    assert.equal(isInjectableRegion(region), false);
  });

  it("system text part maps to a non-injectable content region", () => {
    const [region] = regionsOf({
      role: "system",
      content: [{ type: "text", text: "system notice" }],
    });
    assert.equal(region.kind, "content");
    assert.equal(region.get(), "system notice");
    assert.equal(isInjectableRegion(region), false);
  });

  it("effort part in system message produces no text region", () => {
    const regions = regionsOf({
      role: "system",
      content: [{ type: "effort", effort: "high", previous: "medium" }],
    });
    assert.deepEqual(regions, []);
  });

  it("links assistant tool-call with subsequent tool message tool-result by part.id", () => {
    const snapshot = history([
      assistantMsg([
        { type: "tool-call", id: "call-1", name: "bash", input: { cmd: "ls" } },
      ]),
      toolMsg([
        {
          type: "tool-result",
          id: "call-1",
          name: "bash",
          result: { type: "text", value: "file1" },
        },
      ]),
    ]);
    const [inputRegion] = snapshot.messages[0].regions;
    const [outputRegion] = snapshot.messages[1].regions;
    assert.equal(inputRegion.kind, "tool-input");
    assert.equal(inputRegion.get(), '{"cmd":"ls"}');
    assert.equal(isInjectableRegion(inputRegion), false);

    assert.equal(outputRegion.kind, "tool-output");
    assert.equal(outputRegion.get(), "file1");
    assert.equal(isInjectableRegion(outputRegion), true);

    assert.deepEqual(snapshot.invocations, [
      {
        name: "bash",
        status: "completed",
        input: { ordinal: 0, regionIndex: 0 },
        output: { ordinal: 1, regionIndex: 0 },
      },
    ]);
    assert.equal(snapshot.byRegion.get("0:0"), snapshot.invocations[0]);
    assert.equal(snapshot.byRegion.get("1:0"), snapshot.invocations[0]);
    assert.deepEqual(computeUnits(snapshot.invocations, 2), [
      { start: 0, end: 2 },
    ]);
  });

  it("links provider-executed inline tool-call and tool-result inside the same assistant message", () => {
    const snapshot = history([
      assistantMsg([
        {
          type: "tool-call",
          id: "pe-1",
          name: "websearch",
          input: { q: "opencode" },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          id: "pe-1",
          name: "websearch",
          result: { type: "json", value: { hits: 3 } },
          providerExecuted: true,
        },
      ]),
    ]);
    const [inputRegion, outputRegion] = snapshot.messages[0].regions;
    assert.equal(inputRegion.kind, "tool-input");
    assert.equal(outputRegion.kind, "tool-output");
    assert.equal(outputRegion.get(), '{"hits":3}');
    assert.deepEqual(snapshot.invocations, [
      {
        name: "websearch",
        status: "completed",
        input: { ordinal: 0, regionIndex: 0 },
        output: { ordinal: 0, regionIndex: 1 },
      },
    ]);
  });

  it("marks error tool-result invocation status as error", () => {
    const snapshot = history([
      assistantMsg([
        { type: "tool-call", id: "err-1", name: "bash", input: { cmd: "bad" } },
      ]),
      toolMsg([
        {
          type: "tool-result",
          id: "err-1",
          name: "bash",
          result: { type: "error", value: { message: "boom" } },
        },
      ]),
    ]);
    assert.equal(snapshot.invocations[0].status, "error");
    assert.equal(snapshot.messages[1].regions[0].get(), '{"message":"boom"}');
  });

  it("leaves status and output undefined when tool-call has no matching tool-result", () => {
    const snapshot = history([
      assistantMsg([
        { type: "tool-call", id: "pending-1", name: "bash", input: "ls" },
      ]),
    ]);
    assert.deepEqual(snapshot.invocations, [
      {
        name: "bash",
        input: { ordinal: 0, regionIndex: 0 },
      },
    ]);
    assert.equal(snapshot.invocations[0].status, undefined);
  });

  it("links parallel tool-calls to multiple tool-results in a single tool message", () => {
    const snapshot = history([
      assistantMsg([
        { type: "tool-call", id: "c1", name: "bash", input: "a" },
        { type: "text", text: "interleaved" },
        { type: "tool-call", id: "c2", name: "read", input: "b.ts" },
      ]),
      toolMsg([
        {
          type: "tool-result",
          id: "c1",
          name: "bash",
          result: { type: "text", value: "A" },
        },
        {
          type: "tool-result",
          id: "c2",
          name: "read",
          result: {
            type: "content",
            value: [
              { type: "text", text: "B1" },
              { type: "text", text: "B2" },
            ],
          },
        },
      ]),
    ]);
    assert.deepEqual(
      snapshot.messages[0].regions.map((r) => r.kind),
      ["tool-input", "content", "tool-input"],
    );
    assert.deepEqual(
      snapshot.messages[1].regions.map((r) => r.get()),
      ["A", "B1\nB2"],
    );
    assert.deepEqual(snapshot.invocations, [
      {
        name: "bash",
        status: "completed",
        input: { ordinal: 0, regionIndex: 0 },
        output: { ordinal: 1, regionIndex: 0 },
      },
      {
        name: "read",
        status: "completed",
        input: { ordinal: 0, regionIndex: 2 },
        output: { ordinal: 1, regionIndex: 1 },
      },
    ]);
  });

  it("preserves usage from metadata.__zooUsage and leaves absent usage undefined", () => {
    const [withUsage] = messagesOf([
      assistantMsg([{ type: "text", text: "hi" }], {
        input: 10,
        output: 20,
        reasoning: 5,
        cache: { read: 30, write: 40 },
      }),
    ]);
    assert.deepEqual(withUsage.usage, {
      input: 10,
      output: 20,
      reasoning: 5,
      cacheRead: 30,
      cacheWrite: 40,
    });
    assert.equal(messagesOf([userMsg("hi")])[0].usage, undefined);
  });

  it("maps compaction part and zooCompaction metadata to compaction: true, distinct from zooSynthetic", () => {
    const [byMeta] = messagesOf([
      {
        id: "comp-1",
        role: "user",
        content: [{ type: "text", text: "checkpoint" }],
        metadata: { zooCompaction: true },
      },
    ]);
    assert.equal(byMeta.compaction, true);

    const [byPart] = messagesOf([
      assistantMsg([{ type: "compaction", provider: "anthropic", text: "c" }]),
    ]);
    assert.equal(byPart.compaction, true);

    const [synthetic] = messagesOf([
      {
        id: "zoo-fold-b1",
        role: "user",
        content: [{ type: "text", text: "[Block b1 · 2 条] t\nb" }],
        metadata: { zooSynthetic: true },
      },
    ]);
    assert.equal(synthetic.compaction, undefined);
  });
});

describe("region set() write-back", () => {
  it("content and thinking regions rewrite part.text", () => {
    const u = userMsg("before");
    const r0 = messagesOf([u])[0].regions[0] as WritableRegion;
    r0.set("after");
    assert.equal(u.content[0].type, "text");
    assert.equal((u.content[0] as { text: string }).text, "after");

    const a = assistantMsg([{ type: "reasoning", text: "old" }]);
    const r1 = messagesOf([a])[0].regions[0] as WritableRegion;
    r1.set("new");
    assert.equal((a.content[0] as { text: string }).text, "new");
  });

  it("tool-input region writes string or JSON-parses object back", () => {
    const aString = assistantMsg([
      { type: "tool-call", id: "c1", name: "bash", input: "ls -la" },
    ]);
    const rStr = messagesOf([aString])[0].regions[0] as WritableRegion;
    rStr.set(PRUNED_TOOL_ERROR_INPUT_REPLACEMENT);
    assert.equal(
      (aString.content[0] as { input: unknown }).input,
      PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    );

    const aObj = assistantMsg([
      { type: "tool-call", id: "c2", name: "bash", input: { cmd: "ls" } },
    ]);
    const rObj = messagesOf([aObj])[0].regions[0] as WritableRegion;
    rObj.set('{"cmd":"pwd"}');
    assert.deepEqual((aObj.content[0] as { input: unknown }).input, {
      cmd: "pwd",
    });
    rObj.set(PRUNED_TOOL_ERROR_INPUT_REPLACEMENT);
    assert.deepEqual((aObj.content[0] as { input: unknown }).input, {
      pruned: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    });
  });

  it("tool-output region preserves error result type and updates content/text/json results", () => {
    const textTool = toolMsg([
      {
        type: "tool-result",
        id: "c1",
        name: "bash",
        result: { type: "text", value: "out" },
      },
    ]);
    const rText = messagesOf([textTool])[0].regions[0] as WritableRegion;
    rText.set(PRUNED_TOOL_OUTPUT_REPLACEMENT);
    assert.deepEqual(textTool.content[0].result, {
      type: "text",
      value: PRUNED_TOOL_OUTPUT_REPLACEMENT,
    });

    const errTool = toolMsg([
      {
        type: "tool-result",
        id: "c2",
        name: "bash",
        result: { type: "error", value: "boom" },
      },
    ]);
    const rErr = messagesOf([errTool])[0].regions[0] as WritableRegion;
    rErr.set("[m1] boom");
    assert.deepEqual(errTool.content[0].result, {
      type: "error",
      value: "[m1] boom",
    });

    const contentTool = toolMsg([
      {
        type: "tool-result",
        id: "c3",
        name: "read",
        result: {
          type: "content",
          value: [
            { type: "text", text: "line1" },
            { type: "text", text: "line2" },
            { type: "file", uri: "file:///a.png", mime: "image/png" },
          ],
        },
      },
    ]);
    const rContent = messagesOf([contentTool])[0].regions[0] as WritableRegion;
    assert.equal(rContent.get(), "line1\nline2");
    rContent.set("[m2] line1\nline2");
    assert.equal(rContent.get(), "[m2] line1\nline2");
    assert.deepEqual(contentTool.content[0].result, {
      type: "content",
      value: [
        { type: "text", text: "[m2] line1\nline2" },
        { type: "file", uri: "file:///a.png", mime: "image/png" },
      ],
    });
  });

  it("regions not created by this adapter are not injectable", () => {
    const foreign = makeMsg("user", ["hi"]).regions[0];
    assert.equal(isInjectableRegion(foreign), false);
    assert.equal(isInjectableRegion(null as unknown as TextRegion), false);
  });
});

describe("null entry hardening and estimation", () => {
  it("null/undefined transcript and null entries degrade safely", () => {
    assert.deepEqual(measureMessages(messagesOf(null)), {
      exact: 0,
      heuristic: 0,
      total: 0,
      messageCount: 0,
    });
    assert.deepEqual(measureMessages(messagesOf(undefined)), {
      exact: 0,
      heuristic: 0,
      total: 0,
      messageCount: 0,
    });

    const mapped = messagesOf([
      null as unknown as OpenCodeMessage,
      userMsg("Hello"),
      undefined as unknown as OpenCodeMessage,
    ]);
    assert.equal(mapped.length, 3);
    assert.equal(mapped[0].hidden, true);
    assert.equal(mapped[1].hidden, false);
    assert.equal(mapped[2].hidden, true);
    assert.equal(estimateMessageHeuristic(mapped[0]), 0);
    assert.equal(measureMessages(mapped).messageCount, 1);

    const snapshot = history([
      null as unknown as OpenCodeMessage,
      userMsg("Hello"),
    ]);
    assert.equal(canon(snapshot, 0), JSON.stringify(["user", [], [], []]));
    assert.match(computeSpanHash(snapshot, 0, 2), /^[0-9a-f]{8}$/);
  });

  it("measures exact tokens from the last assistant with output > 0", () => {
    const measured = measureMessages(
      messagesOf([
        userMsg("Hello"),
        assistantMsg([{ type: "text", text: "Response" }], {
          input: 500,
          output: 100,
          reasoning: 50,
          cache: { read: 200, write: 50 },
        }),
        userMsg("Follow-up text here"),
      ]),
    );
    assert.equal(measured.exact, 900);
    assert.equal(measured.heuristic, 5);
    assert.equal(measured.total, 905);
    assert.equal(measured.messageCount, 3);
  });
});

describe("sessionMessagesToRequestMessages (all 11 SessionMessageInfo variants)", () => {
  it("projects all 11 persisted message variants into canonical OpenCodeMessage[]", () => {
    const assistant: SessionMessageAssistant = {
      id: "m-asst",
      type: "assistant",
      agent: "build",
      model: MODEL_REF,
      time: { created: 1, completed: 2 },
      finish: "tool-calls",
      tokens: {
        input: 1200,
        output: 80,
        reasoning: 15,
        cache: { read: 300, write: 20 },
      },
      content: [
        { type: "reasoning", text: "plan" },
        { type: "text", text: "running" },
        {
          type: "tool",
          id: "t-local",
          name: "bash",
          state: {
            status: "completed",
            input: { cmd: "ls" },
            content: [{ type: "text", text: "a.ts" }],
          },
          time: { created: 1, ran: 2, completed: 3 },
        },
        {
          type: "tool",
          id: "t-provider",
          name: "websearch",
          executed: true,
          state: {
            status: "completed",
            input: { q: "docs" },
            content: [{ type: "text", text: "found" }],
          },
          time: { created: 1, ran: 2, completed: 3 },
        },
        {
          type: "tool",
          id: "t-err",
          name: "read",
          state: {
            status: "error",
            input: { path: "missing" },
            error: { type: "tool.execution", message: "ENOENT" },
          },
          time: { created: 1, ran: 2, completed: 3 },
        },
      ],
    };

    const persisted: SessionMessageInfo[] = [
      {
        id: "m-agent",
        type: "agent-switched",
        agent: "build" as never,
        time: { created: 1 },
      },
      {
        id: "m-model-skip",
        type: "model-switched",
        model: MODEL_REF,
        time: { created: 1 },
      },
      {
        id: "m-model-effort",
        type: "model-switched",
        model: {
          providerID: "anthropic",
          id: "claude-sonnet-4",
          variant: "high",
        } as never,
        previous: {
          providerID: "anthropic",
          id: "claude-sonnet-4",
          variant: "low",
        } as never,
        time: { created: 1 },
      },
      {
        id: "m-loc",
        type: "location-switched",
        location: { directory: "/repo" },
        time: { created: 1 },
      },
      {
        id: "m-sys",
        type: "system",
        text: "sys prompt update",
        time: { created: 1 },
      },
      {
        id: "m-user",
        type: "user",
        text: "hello",
        skills: [
          { id: "s1" as never, name: "skill-1" as never, text: "skill body" },
        ],
        time: { created: 1 },
      },
      {
        id: "m-syn",
        type: "synthetic",
        text: "synthetic wake",
        time: { created: 1 },
      },
      {
        id: "m-skill",
        type: "skill",
        skill: "s2" as never,
        name: "skill-2" as never,
        text: "skill content",
        time: { created: 1 },
      },
      {
        id: "m-shell-bg",
        type: "shell",
        shellID: "sh-bg" as never,
        command: "sleep 1",
        status: "running",
        metadata: { background: true },
        time: { created: 1 },
      },
      {
        id: "m-shell",
        type: "shell",
        shellID: "sh-1" as never,
        command: "echo ok",
        status: "exited",
        output: { output: "ok", cursor: 2, size: 2, truncated: false },
        time: { created: 1, completed: 2 },
      },
      {
        id: "m-comp-running",
        type: "compaction",
        status: "running",
        reason: "auto",
        summary: "wip",
        time: { created: 1 },
      },
      {
        id: "m-comp-done",
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "done summary",
        time: { created: 1 },
      },
      assistant,
      {
        id: "m-idle",
        type: "idle",
        outcome: "succeeded",
        time: { created: 99 },
      },
    ];

    const converted = sessionMessagesToRequestMessages(persisted);

    assert.deepEqual(
      converted.map((m) => [m.id, m.role]),
      [
        ["m-model-effort", "system"],
        ["m-loc", "user"],
        ["m-sys", "system"],
        ["m-user", "user"],
        ["m-syn", "user"],
        ["m-skill", "user"],
        ["m-shell", "user"],
        ["m-comp-done", "user"],
        ["m-asst", "assistant"],
        [undefined, "tool"],
        [undefined, "tool"],
      ],
    );

    assert.deepEqual(converted[0].content, [
      { type: "effort", effort: "high", previous: "low" },
    ]);
    assert.deepEqual(converted[1].content, [
      {
        type: "text",
        text: "The working directory has been changed to /repo.",
      },
    ]);
    assert.deepEqual(converted[3].content, [
      { type: "text", text: "skill body" },
      { type: "text", text: "hello" },
    ]);
    assert.equal(converted[4].metadata?.zooSynthetic, true);
    assert.equal(converted[7].metadata?.zooCompaction, true);
    assert.ok(
      (converted[7].content[0] as { text: string }).text.includes(
        "done summary",
      ),
    );

    const asstOut = converted[8] as OpenCodeAssistantMessage;
    assert.deepEqual(readMessageUsage(asstOut), {
      input: 1200,
      output: 80,
      reasoning: 15,
      cacheRead: 300,
      cacheWrite: 20,
    });
    assert.deepEqual(
      asstOut.content.map((p) => p.type),
      [
        "reasoning",
        "text",
        "tool-call",
        "tool-call",
        "tool-result",
        "tool-call",
      ],
    );

    const toolOut1 = converted[9] as OpenCodeToolMessage;
    assert.deepEqual(toolOut1.content[0], {
      type: "tool-result",
      id: "t-local",
      name: "bash",
      result: { type: "text", value: "a.ts" },
    });

    const toolOut2 = converted[10] as OpenCodeToolMessage;
    assert.equal(toolOut2.content[0].id, "t-err");
    assert.equal(toolOut2.content[0].result.type, "error");

    const projection = history(converted);
    assert.equal(projection.invocations.length, 3);
    assert.equal(projection.invocations[0].status, "completed");
    assert.equal(projection.invocations[1].status, "completed");
    assert.equal(projection.invocations[2].status, "error");
    assert.equal(measureMessages(projection.messages).exact, 1615);
  });

  it("decodes text/plain and application/x-directory attachments using required file.data", () => {
    const converted = sessionMessagesToRequestMessages([
      {
        id: "u-files",
        type: "user",
        text: "check files",
        time: { created: 1 },
        files: [
          {
            data: Buffer.from("hello file", "utf8").toString("base64"),
            mime: "text/plain",
            name: "note.txt",
            source: { type: "uri", uri: "file:///tmp/note.txt" },
          },
          {
            data: Buffer.from("a.ts\nb.ts", "utf8").toString("base64"),
            mime: "application/x-directory",
            source: { type: "uri", uri: "file:///tmp/dir" },
          },
        ],
      },
    ]);

    assert.equal(converted.length, 1);
    assert.deepEqual(converted[0].content, [
      { type: "text", text: "check files" },
      {
        type: "text",
        text: "\n\nAttached file: note.txt\n\nhello file",
      },
      {
        type: "text",
        text: "\n\nAttached directory: /tmp/dir\n\na.ts\nb.ts",
      },
    ]);
  });
});
