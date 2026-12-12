import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import * as Tool from "@opencode/plugin/promise/tool";
import { createOpenCodeAdapter } from "../../../../src/adapters/opencode/adapter.js";
import {
  type OpenCodeHookContext,
  parseTokenUsage,
  registerHooks,
} from "../../../../src/adapters/opencode/hooks.js";
import { readMessageUsage } from "../../../../src/adapters/opencode/types.js";
import type { ComposedResult } from "../../../../src/core/compose.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import { createStateStore } from "../../../../src/core/context/store.js";
import { SessionAgentRegistry } from "../../../../src/core/session/agent.js";
import { handleContextPruning } from "../../../../src/hooks/context-pruning/index.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function emptyComposed(
  overrides: Partial<ComposedResult> = {},
): ComposedResult {
  return {
    agents: [],
    skills: [],
    afterExec: [],
    transform: [],
    textComplete: [],
    toolDefinition: [],
    onSettled: [],
    gate: null,
    gateNeedsCaller: false,
    tools: {},
    commands: {},
    report: {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    },
    ...overrides,
  };
}

function createFakeHookContext(
  modelListCalls: Array<() => Promise<unknown>>,
  sessionContext?: (input: { sessionID: string }) => Promise<unknown>,
) {
  let contextHandler:
    | ((input: SessionHooks["context"]) => Promise<void> | void)
    | undefined;
  let beforeHandler:
    | ((input: ToolHooks["execute.before"]) => Promise<void> | void)
    | undefined;
  let afterHandler:
    | ((input: ToolHooks["execute.after"]) => Promise<void> | void)
    | undefined;

  const reg = (): Promise<Registration> =>
    Promise.resolve({ dispose: async () => {} });

  const ctx: OpenCodeHookContext = {
    model: {
      list: async () => {
        const next = modelListCalls.shift();
        if (!next) return { data: [] } as any;
        return (await next()) as any;
      },
    },
    session: {
      ...(sessionContext !== undefined
        ? { context: sessionContext as any }
        : {}),
      hook: (name, cb) => {
        if (name === "context") {
          contextHandler = cb as typeof contextHandler;
        }
        return reg();
      },
    },
    tool: {
      hook: (name, cb) => {
        if (name === "execute.before") {
          beforeHandler = cb as typeof beforeHandler;
        } else if (name === "execute.after") {
          afterHandler = cb as typeof afterHandler;
        }
        return reg();
      },
    },
  };

  return {
    ctx,
    getContextHandler: () => contextHandler,
    getBeforeHandler: () => beforeHandler,
    getAfterHandler: () => afterHandler,
  };
}

let tmpDir: string;

beforeEach(() => {
  _resetForTesting();
  tmpDir = makeTmpDir("zoo-hooks-test");
  initLogger("opencode", { logDir: tmpDir });
});

afterEach(() => {
  _resetForTesting();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("registerHooks", () => {
  it("caches model limit, filters non-primary tools, strips text, and splices transformed messages", async () => {
    let modelListCount = 0;
    const fake = createFakeHookContext([
      async () => {
        modelListCount += 1;
        return {
          data: [
            {
              id: "claude-sonnet-4-5",
              providerID: "anthropic",
              limit: { context: 200_000, output: 16_000 },
            },
          ],
        };
      },
    ]);
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));
    const sessionAgents = new SessionAgentRegistry();

    await registerHooks(fake.ctx, {
      composed: emptyComposed({
        textComplete: [
          {
            name: "replyStrip",
            handle: (_input, output) => {
              output.text = output.text.replace(/^\[m\d+\] /, "");
            },
          },
        ],
        transform: [
          {
            name: "appendNudge",
            handle: (output, _sid, permit) => {
              assert.ok(permit?.isActive());
              const msgs = output.messages as Array<Record<string, unknown>>;
              output.messages = [
                ...msgs,
                { role: "user", content: [{ type: "text", text: "NUDGE" }] },
              ];
            },
          },
        ],
      }),
      agentModes: { dolphin: "primary", lynx: "subagent" },
      contextRuntime,
      sessionAgents,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });

    const contextHandler = fake.getContextHandler();
    assert.ok(contextHandler);
    const subagentEvent: SessionHooks["context"] = {
      sessionID: "ses-1" as any,
      agent: "lynx" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {
        read: { description: "read", input: {} },
        compress: { description: "compress", input: {} },
        decompress: { description: "decompress", input: {} },
      },
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "[m1] Hello world" }],
        } as any,
      ],
    };

    await contextHandler(subagentEvent);
    assert.equal(modelListCount, 1);
    assert.equal(contextRuntime.modelLimit("ses-1")?.context, 200_000);
    assert.equal(subagentEvent.tools.compress, undefined);
    assert.equal(subagentEvent.tools.decompress, undefined);
    assert.ok(subagentEvent.tools.read);
    assert.equal(
      (subagentEvent.messages[0] as any).content[0].text,
      "Hello world",
    );
    assert.equal(subagentEvent.messages.length, 2);
    assert.equal((subagentEvent.messages[1] as any).content[0].text, "NUDGE");

    // Second call with same model uses cache and preserves primary tools
    const primaryEvent: SessionHooks["context"] = {
      sessionID: "ses-2" as any,
      agent: "dolphin" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {
        compress: { description: "compress", input: {} },
        decompress: { description: "decompress", input: {} },
      },
      messages: [],
    };
    await contextHandler(primaryEvent);
    assert.equal(modelListCount, 1);
    assert.ok(primaryEvent.tools.compress);
    assert.ok(primaryEvent.tools.decompress);
    assert.equal(contextRuntime.modelLimit("ses-2")?.context, 200_000);
  });

  it("blocks disallowed subagent delegation with Tool.Error in execute.before", async () => {
    const fake = createFakeHookContext([]);
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));

    await registerHooks(fake.ctx, {
      composed: emptyComposed({
        gateNeedsCaller: true,
        gate: (req) =>
          req.caller === "lynx" && req.target === "beaver"
            ? { judge: "delegation", reason: "Subagents cannot delegate" }
            : null,
      }),
      agentModes: {},
      contextRuntime,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });

    const before = fake.getBeforeHandler();
    assert.ok(before);
    await assert.rejects(
      async () =>
        before({
          tool: "subagent",
          codemode: false,
          sessionID: "ses-1" as any,
          agent: "lynx" as any,
          messageID: "msg-1" as any,
          id: "call-1" as any,
          input: { agent: "beaver", prompt: "do work" },
        }),
      (err: unknown) =>
        err instanceof Tool.Error &&
        err.message === "Subagents cannot delegate",
    );

    // Allowed delegation passes without throw
    await before({
      tool: "subagent",
      codemode: false,
      sessionID: "ses-1" as any,
      agent: "dolphin" as any,
      messageID: "msg-1" as any,
      id: "call-2" as any,
      input: { agent: "beaver", prompt: "do work" },
    });
  });

  it("adapts completed and error execute.after events and writes back output mutations", async () => {
    const fake = createFakeHookContext([]);
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));

    await registerHooks(fake.ctx, {
      composed: emptyComposed({
        afterExec: [
          {
            name: "appendMarker",
            handle: (input, output) => {
              if (output.output !== undefined) {
                output.output = `${output.output}\n[${input.tool}:nudged]`;
              }
            },
          },
        ],
      }),
      agentModes: {},
      contextRuntime,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });

    const after = fake.getAfterHandler();
    assert.ok(after);

    const completedEvent: ToolHooks["execute.after"] = {
      tool: "subagent",
      codemode: false,
      sessionID: "ses-1" as any,
      agent: "dolphin" as any,
      messageID: "msg-1" as any,
      id: "call-1" as any,
      input: { agent: "lynx", prompt: "inspect" },
      status: "completed",
      result: {
        content: [{ type: "text", text: "Done" }],
      },
    };
    await after(completedEvent);
    assert.deepEqual(completedEvent.result.content, [
      { type: "text", text: "Done\n[subagent:nudged]" },
    ]);

    const errorEvent: ToolHooks["execute.after"] = {
      tool: "edit",
      codemode: false,
      sessionID: "ses-1" as any,
      agent: "beaver" as any,
      messageID: "msg-2" as any,
      id: "call-2" as any,
      input: {},
      status: "error",
      error: new Tool.Error({ message: "JSON parse error" }),
    };
    await after(errorEvent);
    assert.ok(errorEvent.error instanceof Tool.Error);
    assert.equal(errorEvent.error.message, "JSON parse error\n[edit:nudged]");
  });

  it("isolates crashing textComplete, transform, and afterExec handlers and resolves caller via fallback", async () => {
    const fake = createFakeHookContext([
      async () => {
        throw new Error("model list unavailable");
      },
    ]);
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));

    await registerHooks(fake.ctx, {
      composed: emptyComposed({
        textComplete: [
          {
            name: "boomText",
            handle: () => {
              throw new Error("text boom");
            },
          },
          {
            name: "okText",
            handle: (_input, output) => {
              output.text = `${output.text}!`;
            },
          },
        ],
        transform: [
          {
            name: "boomTransform",
            handle: () => {
              throw new Error("transform boom");
            },
          },
          {
            name: "okTransform",
            handle: (output) => {
              output.messages = [...(output.messages as unknown[])];
            },
          },
        ],
        afterExec: [
          {
            name: "boomAfter",
            handle: () => {
              throw new Error("after boom");
            },
          },
          {
            name: "okAfter",
            handle: (_input, output) => {
              output.output = `${output.output ?? ""}:ok`;
            },
          },
        ],
        gateNeedsCaller: true,
        gate: (req) =>
          req.caller === "beaver" && req.target === "kiwi"
            ? { judge: "test", reason: "blocked by fallback caller" }
            : null,
      }),
      agentModes: {},
      contextRuntime,
      resolveCallerAgent: async () => "beaver",
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });

    const contextHandler = fake.getContextHandler();
    assert.ok(contextHandler);
    const event: SessionHooks["context"] = {
      sessionID: "ses-iso" as any,
      agent: "" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {},
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "hello" }],
        } as any,
      ],
    };
    await contextHandler(event);
    assert.equal((event.messages[0] as any).content[0].text, "hello!");

    const before = fake.getBeforeHandler();
    assert.ok(before);
    await assert.rejects(
      async () =>
        before({
          tool: "subagent",
          codemode: false,
          sessionID: "ses-iso" as any,
          agent: "" as any,
          messageID: "msg-1" as any,
          id: "call-1" as any,
          input: { agent: "kiwi", prompt: "do work" },
        }),
      /blocked by fallback caller/,
    );

    const after = fake.getAfterHandler();
    assert.ok(after);
    const stringResultEvent: ToolHooks["execute.after"] = {
      tool: "edit",
      codemode: false,
      sessionID: "ses-iso" as any,
      agent: "dolphin" as any,
      messageID: "msg-2" as any,
      id: "call-2" as any,
      input: {},
      status: "completed",
      result: { content: "base" },
    };
    await after(stringResultEvent);
    assert.equal(stringResultEvent.result.content, "base:ok");

    const crashed = _getBufferForTesting().filter(
      (e) => e.event === "handler_crashed",
    );
    assert.equal(crashed.length, 3);
    assert.ok(
      _getBufferForTesting().some((e) => e.event === "model_list_failed"),
    );
  });

  it("lazily hydrates assistant token usage via session.context once per session for context-pruning", async () => {
    let contextCalls = 0;
    const fake = createFakeHookContext(
      [
        async () => ({
          data: [
            {
              id: "claude-sonnet-4-5",
              providerID: "anthropic",
              limit: { context: 100_000 },
            },
          ],
        }),
      ],
      async ({ sessionID }) => {
        contextCalls += 1;
        assert.equal(sessionID, "ses-hydrate");
        return [
          {
            id: "a1",
            type: "assistant",
            tokens: {
              input: 45_000,
              output: 5_000,
              reasoning: 0,
              cache: { read: 20_000, write: 0 },
            },
            content: [],
          },
          { id: "u1", type: "user", text: "hi" },
        ];
      },
    );
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));
    const adapter = createOpenCodeAdapter();
    let seenUsage: ReturnType<typeof readMessageUsage>;

    await registerHooks(fake.ctx, {
      composed: emptyComposed({
        transform: [
          {
            name: "observeAndPrune",
            handle: async (output, _sid, permit) => {
              assert.ok(permit);
              const msgs = output.messages as Array<{
                role: string;
                id?: string;
                metadata?: Record<string, unknown>;
              }>;
              const assistantMsg = msgs.find((m) => m.id === "a1");
              seenUsage = readMessageUsage(assistantMsg as any);
              await handleContextPruning(
                contextRuntime,
                permit,
                output,
                {
                  activeMessages: 1,
                  activeTokens: 10,
                  releasedPercent: 5,
                  compress: { thresholdTokens: 50, maxRanges: 4 },
                  nudge: {
                    minContext: "50%",
                    minContextCap: 100_000,
                    maxContext: "75%",
                    maxContextCap: 100_000,
                    growthContext: "20%",
                    growthContextCap: 100_000,
                  },
                },
                undefined,
                true,
                adapter,
              );
            },
          },
        ],
      }),
      agentModes: { dolphin: "primary" },
      contextRuntime,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });

    const contextHandler = fake.getContextHandler();
    assert.ok(contextHandler);

    // Seed a mark and an earlier nudge anchor so both percentage mark release and nudge growth trigger
    await contextRuntime.commit(permitFor("ses-hydrate"), (state) => {
      state.nudges = { lastNudgeTokens: 45_000 };
      state.marks.set("call-old", {
        anchorOrdinal: 2,
        regionIndex: 0,
        content: "very long file output".repeat(40),
        contentTokens: 5_000,
        effective: false,
        markedAt: 1000,
      });
    });

    const originalAssistant = {
      id: "a1",
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Detailed earlier analysis of module boundaries and invariants. ".repeat(
            10,
          ),
        },
      ],
    };
    const event1: SessionHooks["context"] = {
      sessionID: "ses-hydrate" as any,
      agent: "dolphin" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {},
      messages: [
        { role: "user", content: [{ type: "text", text: "Go" }] } as any,
        originalAssistant as any,
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              id: "call-old",
              name: "read",
              result: {
                type: "text",
                value: "very long file output".repeat(40),
              },
            },
          ],
        } as any,
        {
          id: "a2",
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Latest step with enough characters to fill the active token window.",
            },
          ],
        } as any,
      ],
    };

    await contextHandler(event1);

    assert.equal(contextCalls, 1);
    assert.deepEqual(seenUsage, {
      input: 45_000,
      output: 5_000,
      reasoning: 0,
      cacheRead: 20_000,
      cacheWrite: 0,
    });
    // Original message object was not mutated in place
    assert.equal(
      (originalAssistant as { metadata?: unknown }).metadata,
      undefined,
    );
    // context-pruning observed usage (70k >= 50k) -> released mark + injected nudge
    assert.ok(
      event1.messages.some(
        (m) =>
          (m as { id?: string; metadata?: { zooSynthetic?: boolean } }).id ===
          "zoo-nudge",
      ),
    );
    assert.equal(
      contextRuntime.read(
        permitFor("ses-hydrate"),
        (s) => s.marks.get("call-old")?.effective,
      ),
      true,
    );

    // Second context hook call with another tokenless assistant message must NOT re-query session.context
    const event2: SessionHooks["context"] = {
      sessionID: "ses-hydrate" as any,
      agent: "dolphin" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {},
      messages: [
        {
          id: "a-missing",
          role: "assistant",
          content: [{ type: "text", text: "No tokens" }],
        } as any,
      ],
    };
    await contextHandler(event2);
    assert.equal(contextCalls, 1);
  });

  it("ignores session.context failures silently without blocking context hook", async () => {
    const fake = createFakeHookContext([], async () => {
      throw new Error("context RPC failed");
    });
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));
    let transformRan = false;

    await registerHooks(fake.ctx, {
      composed: emptyComposed({
        transform: [
          {
            name: "check",
            handle: () => {
              transformRan = true;
            },
          },
        ],
      }),
      agentModes: {},
      contextRuntime,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });

    const contextHandler = fake.getContextHandler();
    assert.ok(contextHandler);
    await assert.doesNotReject(async () => {
      await contextHandler({
        sessionID: "ses-err" as any,
        agent: "dolphin" as any,
        model: {
          providerID: "anthropic" as any,
          id: "claude-sonnet-4-5" as any,
        },
        system: [],
        options: {},
        tools: {},
        messages: [
          {
            id: "a1",
            role: "assistant",
            content: [{ type: "text", text: "hi" }],
          } as any,
        ],
      });
    });
    assert.equal(transformRan, true);
  });

  it("ignores legacy model.list() bare array, modelID index, flat cache fields, and { data } context wrapper", async () => {
    assert.deepEqual(
      parseTokenUsage({
        input: 10,
        output: 5,
        cache: { read: 20, write: 2 },
      }),
      { input: 10, output: 5, cache: { read: 20, write: 2 } },
    );
    assert.equal(
      parseTokenUsage({ cacheRead: 20, cacheWrite: 2 } as unknown),
      undefined,
    );

    const fakeBareModels = createFakeHookContext([
      async () => [
        {
          id: "claude-sonnet-4-5",
          providerID: "anthropic",
          limit: { context: 200_000 },
        },
      ],
    ]);
    const rt1 = createContextRuntime(createStateStore(tmpDir));
    await registerHooks(fakeBareModels.ctx, {
      composed: emptyComposed(),
      agentModes: { dolphin: "primary" },
      contextRuntime: rt1,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });
    const handler1 = fakeBareModels.getContextHandler();
    assert.ok(handler1);
    await handler1({
      sessionID: "ses-bare" as any,
      agent: "dolphin" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {},
      messages: [],
    });
    assert.equal(rt1.modelLimit("ses-bare"), undefined);

    const fakeModelIdOnly = createFakeHookContext([
      async () => ({
        data: [
          {
            id: "internal-id",
            modelID: "external-alias",
            providerID: "anthropic",
            limit: { context: 200_000 },
          },
        ],
      }),
    ]);
    const rt2 = createContextRuntime(createStateStore(tmpDir));
    await registerHooks(fakeModelIdOnly.ctx, {
      composed: emptyComposed(),
      agentModes: { dolphin: "primary" },
      contextRuntime: rt2,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });
    const handler2 = fakeModelIdOnly.getContextHandler();
    assert.ok(handler2);
    await handler2({
      sessionID: "ses-alias" as any,
      agent: "dolphin" as any,
      model: { providerID: "anthropic" as any, id: "external-alias" as any },
      system: [],
      options: {},
      tools: {},
      messages: [],
    });
    assert.equal(rt2.modelLimit("ses-alias"), undefined);

    let seenWrappedUsage: ReturnType<typeof readMessageUsage>;
    const fakeWrappedContext = createFakeHookContext([], async () => ({
      data: [
        {
          id: "a1",
          type: "assistant",
          tokens: {
            input: 100,
            output: 10,
            reasoning: 0,
            cache: { read: 50, write: 0 },
          },
          content: [],
        },
      ],
    }));
    await registerHooks(fakeWrappedContext.ctx, {
      composed: emptyComposed({
        transform: [
          {
            name: "inspect",
            handle: (output) => {
              const msgs = output.messages as Array<{ id?: string }>;
              const a1 = msgs.find((m) => m.id === "a1");
              seenWrappedUsage = readMessageUsage(a1 as any);
            },
          },
        ],
      }),
      agentModes: { dolphin: "primary" },
      contextRuntime: createContextRuntime(createStateStore(tmpDir)),
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
    });
    const handler3 = fakeWrappedContext.getContextHandler();
    assert.ok(handler3);
    await handler3({
      sessionID: "ses-wrap" as any,
      agent: "dolphin" as any,
      model: { providerID: "anthropic" as any, id: "claude-sonnet-4-5" as any },
      system: [],
      options: {},
      tools: {},
      messages: [
        {
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: "hi" }],
        } as any,
      ],
    });
    assert.equal(seenWrappedUsage, undefined);
  });
});
