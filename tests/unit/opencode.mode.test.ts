import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as Tool from "@opencode/plugin/promise/tool";
import { Schema } from "effect";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "../../src/adapters/opencode/process.js";
import type { OpenCodeMessage } from "../../src/adapters/opencode/types.js";
import { DELEGATION_LEAF_AGENTS_HEADER } from "../../src/agents/parts.js";
import type { AgentUnitDescriptor } from "../../src/core/unit.js";
import { DIRECT_WORK_NUDGE } from "../../src/hooks/direct-work-nudge/index.js";
import { JSON_ERROR_REMINDER } from "../../src/hooks/json-error-nudge/index.js";
import { VERIFY_REMINDER } from "../../src/hooks/post-subagent-nudge/index.js";
import { SUBAGENT_PROMPT_HINT } from "../../src/hooks/subagent-prompt/index.js";
import pluginDef, {
  buildPlugin,
  setupOpenCodePlugin,
} from "../../src/opencode.js";
import { REGISTRY } from "../../src/registry.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../src/utils/logger.js";
import {
  POLY_RUNTIME as BASE_POLY_RUNTIME,
  composeToolHooks,
} from "../testkits/config.js";
import { createFakeOpenCodeContext } from "../testkits/opencode-v2.js";
import {
  buildRuntimeStateFromToml,
  withMissingRuntimeFile,
  withRuntimeFile,
} from "../testkits/runtime-file.js";

const POLY_PROFILE = {
  agents: ["dolphin", "mola", "beaver", "lynx", "spider", "eagle", "kiwi"],
  skills: [
    "beaver-tdd",
    "code-review",
    "git-commit",
    "grill",
    "kiwi-distill",
    "kiwi-verify",
    "mola-plan",
    "wiki-ingest",
    "wiki-query",
    "wiki-verify",
  ],
  hooks: [
    "subagent-prompt",
    "subagent-delegation",
    "direct-work-nudge",
    "post-subagent-nudge",
    "json-error-nudge",
    "context-pruning",
    "reply-strip",
  ],
  tools: ["compress", "decompress", "todo"],
  commands: ["go"],
};

const POLY_RUNTIME: Record<string, unknown> = {
  ...BASE_POLY_RUNTIME,
  validation: { context_word_limit: 200, prompt_word_limit: 500 },
  context: {
    ...(BASE_POLY_RUNTIME.context as Record<string, unknown>),
    nudge: {
      min_context: "60%",
      min_context_cap: 200000,
      max_context: "80%",
      max_context_cap: 300000,
      growth_context: "5%",
      growth_context_cap: 10000,
    },
  },
};

const POLY_AGENTS = {
  dolphin: { mode: "primary" },
  mola: { mode: "primary" },
  beaver: { mode: "subagent" },
  lynx: { mode: "subagent" },
  spider: { mode: "subagent" },
  eagle: { mode: "subagent" },
  kiwi: { mode: "subagent" },
} as const;

const POLY_RAW: Record<string, unknown> = {
  mode: "poly",
  profile: POLY_PROFILE,
  agents: POLY_AGENTS,
};

function makeFakeContext(extraTools = false) {
  return createFakeOpenCodeContext({
    agents: { ...POLY_AGENTS },
    ...(extraTools
      ? {
          tools: {
            subagent: {
              name: "subagent",
              description: "Launch",
              input: Schema.Struct({
                prompt: Schema.String.annotate({
                  description: "The subagent prompt",
                }),
              }),
              execute: async () => ({ content: "ok" }),
            },
          },
        }
      : {}),
  });
}

async function makePlugin(
  runtimeConfig: Record<string, unknown> = POLY_RUNTIME,
  rawConfig: Record<string, unknown> = POLY_RAW,
  extraTools = false,
) {
  const fake = makeFakeContext(extraTools);
  const publication = await buildPlugin(fake.ctx, runtimeConfig, rawConfig);
  return { publication, fake };
}

const PROMPT_WITH_CODE_BLOCK =
  "SUMMARY: Fix stuff\nCONTEXT: See ```js\ncode\n``` around line 42\nACCEPTANCE: Tests pass";
const INVALID_PROMPT = "SUMMARY: Fix stuff\nCONTEXT: Short context";

function transformMessages(): OpenCodeMessage[] {
  return [
    {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
    },
    {
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "world" }],
      metadata: { __zooUsage: { input: 10, output: 5 } },
    },
  ];
}

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
  delete process.env.ZOO_RUNTIME_FILE;
});

function logEvents(): Array<Record<string, unknown>> {
  return _getBufferForTesting();
}

describe("poly full profile — registration parity and mode switching", () => {
  it("registers full transforms, hooks, skills, commands, and OpenCode tools including todo", async () => {
    const { publication, fake } = await makePlugin();
    try {
      assert.deepEqual([...fake.tools.keys()].sort(), [
        "compress",
        "decompress",
        "todo",
      ]);
      assert.equal(fake.skills.size, 10);
      assert.deepEqual([...fake.commands.keys()], ["go"]);
      assert.ok(fake.getContextHook());
      assert.ok(fake.getBeforeExecuteHook());
      assert.ok(fake.getAfterExecuteHook());
      assert.ok(fake.getRpcHandlers());
      assert.equal(fake.isEventSubscribed(), true);
      assert.equal(fake.getDefaultAgent(), "dolphin");

      const hooks = composeToolHooks({}, {}, [
        "compress",
        "decompress",
        "todo",
      ]);
      assert.deepEqual(Object.keys(hooks ?? {}).sort(), [
        "compress",
        "decompress",
      ]);
    } finally {
      await publication.cleanup();
    }
  });

  it("gates delegation targets and prompt validation on tool.execute.before", async () => {
    const { publication, fake } = await makePlugin();
    try {
      const before = fake.getBeforeExecuteHook();
      assert.ok(before);

      await assert.rejects(
        async () =>
          before({
            tool: "subagent",
            codemode: false,
            sessionID: "s" as never,
            agent: "" as never,
            messageID: "m" as never,
            id: "c" as never,
            input: { prompt: INVALID_PROMPT },
          }),
        /Subagent prompt format error/,
      );

      await assert.rejects(
        async () =>
          before({
            tool: "subagent",
            codemode: false,
            sessionID: "s" as never,
            agent: "" as never,
            messageID: "m" as never,
            id: "c" as never,
            input: { agent: "kiwi" },
          }),
        /无法确定调用者身份/,
      );

      openCodeProcessState().sessionAgents.bind("s", "beaver");
      await before({
        tool: "subagent",
        codemode: false,
        sessionID: "s" as never,
        agent: "beaver" as never,
        messageID: "m" as never,
        id: "c" as never,
        input: { agent: "spider" },
      });

      await assert.rejects(
        async () =>
          before({
            tool: "subagent",
            codemode: false,
            sessionID: "s" as never,
            agent: "beaver" as never,
            messageID: "m" as never,
            id: "c" as never,
            input: { agent: "kiwi" },
          }),
        /beaver can only delegate to lynx and spider/,
      );

      openCodeProcessState().sessionAgents.bind("s2", "dolphin");
      await assert.rejects(
        async () =>
          before({
            tool: "subagent",
            codemode: false,
            sessionID: "s2" as never,
            agent: "dolphin" as never,
            messageID: "m" as never,
            id: "c" as never,
            input: { agent: "mola" },
          }),
        /不是可委派的子 agent/,
      );
      assert.equal(
        logEvents().find((e) => e.cause === "not-a-subagent")?.judge,
        "judgeDelegationTarget",
      );

      const agents = POLY_PROFILE.agents.filter((name) => name !== "lynx");
      const reduced = await makePlugin(POLY_RUNTIME, {
        ...POLY_RAW,
        profile: { ...POLY_PROFILE, agents },
      });
      try {
        const reducedBefore = reduced.fake.getBeforeExecuteHook();
        assert.ok(reducedBefore);
        await assert.rejects(
          async () =>
            reducedBefore({
              tool: "subagent",
              codemode: false,
              sessionID: "s" as never,
              agent: "dolphin" as never,
              messageID: "m" as never,
              id: "c" as never,
              input: { agent: "lynx" },
            }),
          /未在当前 profile 的 agents 中启用/,
        );
      } finally {
        await reduced.publication.cleanup();
      }
    } finally {
      await publication.cleanup();
    }
  });

  it("wires definition, afterExec order, messages transform, and reply strip", async () => {
    const { publication, fake } = await makePlugin(
      POLY_RUNTIME,
      POLY_RAW,
      true,
    );
    try {
      const subagentTool = fake.tools.get("subagent");
      assert.ok(subagentTool);
      const doc = Schema.toJsonSchemaDocument(subagentTool.input as Schema.Top);
      const promptDesc = (
        doc.schema as {
          properties?: Record<string, { description?: string }>;
        }
      ).properties?.prompt?.description;
      assert.equal(
        promptDesc,
        `The subagent prompt\n\n${SUBAGENT_PROMPT_HINT}`,
      );

      const after = fake.getAfterExecuteHook();
      assert.ok(after);
      const afterEvent = {
        tool: "subagent",
        codemode: false,
        sessionID: "s" as never,
        agent: "dolphin" as never,
        messageID: "m" as never,
        id: "c" as never,
        input: { prompt: PROMPT_WITH_CODE_BLOCK },
        status: "completed" as const,
        result: { content: [{ type: "text" as const, text: "" }] },
      };
      await after(afterEvent);
      const text = (afterEvent.result.content[0] as { text: string }).text;
      const guidanceAt = text.indexOf("--- Guidance for next time ---");
      assert.ok(guidanceAt >= 0);
      assert.ok(text.indexOf(VERIFY_REMINDER) > guidanceAt);

      const contextHook = fake.getContextHook();
      assert.ok(contextHook);
      const messages = transformMessages();
      (messages[1].content[0] as { text: string }).text =
        "[m3] [m5] hello world";
      const ctxEvent = {
        sessionID: "sess-transform" as never,
        agent: "dolphin" as never,
        model: {
          providerID: "anthropic" as never,
          id: "claude-sonnet-4-5" as never,
        },
        system: [],
        options: {},
        tools: {},
        messages: messages as never,
      };
      await contextHook(ctxEvent);
      assert.match(
        String((ctxEvent.messages[0] as any).content[0].text),
        /^\[m1\] hello$/,
      );
      assert.equal(
        (ctxEvent.messages[1] as any).content[0].text,
        "[m2] hello world",
      );
      assert.equal(
        logEvents().filter((e) => e.event === "reply_ref_stripped").length,
        1,
      );
    } finally {
      await publication.cleanup();
    }
  });

  it("injects mode-conditional mola and dolphin prompts in poly vs mono", async () => {
    const poly = await makePlugin();
    try {
      const molaPrompt = String(poly.fake.agents.get("mola")?.system ?? "");
      assert.ok(molaPrompt.includes(DELEGATION_LEAF_AGENTS_HEADER.trimEnd()));
    } finally {
      await poly.publication.cleanup();
    }

    const mono = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      mode: "mono",
      profile: { ...POLY_PROFILE, agents: ["dolphin", "mola"] },
    });
    try {
      const molaPrompt = String(mono.fake.agents.get("mola")?.system ?? "");
      const dolphinPrompt = String(
        mono.fake.agents.get("dolphin")?.system ?? "",
      );
      assert.equal(molaPrompt.includes("<Agents>"), false);
      assert.equal(dolphinPrompt.includes("<Agents>"), false);
      assert.equal(dolphinPrompt.includes("task("), false);
    } finally {
      await mono.publication.cleanup();
    }
  });

  it("setupOpenCodePlugin with runtime.json registers the full poly profile and fails closed when missing", async () => {
    const polyState = buildRuntimeStateFromToml("poly");
    assert.equal(pluginDef.id, "zookeeper");
    assert.equal(pluginDef.setup, setupOpenCodePlugin);

    await withRuntimeFile(polyState, async () => {
      const fake = makeFakeContext(true);
      const cleanup = await setupOpenCodePlugin(fake.ctx as never);
      try {
        assert.ok(fake.getBeforeExecuteHook());
        assert.ok(fake.getAfterExecuteHook());
        assert.ok(fake.getContextHook());
        assert.ok(fake.tools.has("compress"));
        assert.ok(fake.tools.has("decompress"));
        assert.ok(
          fake.commands.has("debug"),
          "runtime.autodebug enables /debug",
        );
      } finally {
        await cleanup();
      }
    });

    await withMissingRuntimeFile(async () => {
      const fake = makeFakeContext();
      const cleanup = await setupOpenCodePlugin(fake.ctx as never);
      try {
        assert.equal(fake.tools.size, 0);
        assert.equal(fake.getBeforeExecuteHook(), undefined);
        assert.equal(fake.getAfterExecuteHook(), undefined);
        assert.ok(fake.getContextHook());
      } finally {
        await cleanup();
      }
    });
  });

  it("initializes opencode logger before loadRuntimeFile when runtime.json is missing or invalid", async () => {
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      await withMissingRuntimeFile(async () => {
        const fake = makeFakeContext();
        const cleanup = await setupOpenCodePlugin(fake.ctx as never);
        assert.equal(
          logEvents().filter((e) => e.event === "runtime_file_invalid").length,
          1,
        );
        await cleanup();
      });
      await withRuntimeFile("{not-json", async () => {
        const fake = makeFakeContext();
        const cleanup = await setupOpenCodePlugin(fake.ctx as never);
        const invalid = logEvents().filter(
          (e) => e.event === "runtime_file_invalid",
        );
        assert.equal(invalid.length, 1);
        assert.equal(invalid[0]?.host, "opencode");
        await cleanup();
      });
    } finally {
      process.stderr.write = origWrite;
    }

    assert.equal(
      stderrChunks.some((line) =>
        line.includes("logger used before initLogger"),
      ),
      false,
      `unexpected stderr warning: ${stderrChunks.join("")}`,
    );
  });
});

describe("profile-gated hooks, commands, tools, agents, and skills", () => {
  it("empty hook set omits shared contribution hooks while preserving tools", async () => {
    const { publication, fake } = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: { ...POLY_PROFILE, hooks: [] },
    });
    try {
      assert.equal(fake.getBeforeExecuteHook(), undefined);
      assert.equal(fake.getAfterExecuteHook(), undefined);
      assert.ok(fake.getContextHook());
      assert.ok(fake.tools.has("compress"));
      assert.ok(fake.tools.has("decompress"));
    } finally {
      await publication.cleanup();
    }
  });

  for (const [hook, verify] of [
    [
      "reply-strip",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const contextHook = fake.getContextHook();
        assert.ok(contextHook);
        const event = {
          sessionID: "s" as never,
          agent: "dolphin" as never,
          model: { providerID: "a" as never, id: "b" as never },
          system: [],
          options: {},
          tools: {},
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "[m2] gated" }],
            },
          ] as never,
        };
        await contextHook(event);
        assert.equal((event.messages[0] as any).content[0].text, "gated");
        assert.equal(fake.getBeforeExecuteHook(), undefined);
      },
    ],
    [
      "subagent-prompt",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const subagent = fake.tools.get("subagent");
        assert.ok(subagent);
        const doc = Schema.toJsonSchemaDocument(subagent.input as Schema.Top);
        assert.ok(
          (doc.schema as any).properties.prompt.description.includes(
            SUBAGENT_PROMPT_HINT,
          ),
        );
        const before = fake.getBeforeExecuteHook();
        assert.ok(before);
        await assert.rejects(
          async () =>
            before({
              tool: "subagent",
              codemode: false,
              sessionID: "s" as never,
              agent: "dolphin" as never,
              messageID: "m" as never,
              id: "c" as never,
              input: { prompt: INVALID_PROMPT },
            }),
          /Subagent prompt format error/,
        );
        const after = fake.getAfterExecuteHook();
        assert.ok(after);
        const afterEv = {
          tool: "subagent",
          codemode: false,
          sessionID: "s" as never,
          agent: "dolphin" as never,
          messageID: "m" as never,
          id: "c" as never,
          input: { prompt: PROMPT_WITH_CODE_BLOCK },
          status: "completed" as const,
          result: { content: "" },
        };
        await after(afterEv);
        assert.ok(
          String(afterEv.result.content).includes(
            "--- Guidance for next time ---",
          ),
        );
        assert.equal(
          String(afterEv.result.content).includes(VERIFY_REMINDER),
          false,
        );
      },
    ],
    [
      "subagent-delegation",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const before = fake.getBeforeExecuteHook();
        assert.ok(before);
        openCodeProcessState().sessionAgents.bind("s", "beaver");
        await before({
          tool: "subagent",
          codemode: false,
          sessionID: "s" as never,
          agent: "beaver" as never,
          messageID: "m" as never,
          id: "c" as never,
          input: { prompt: INVALID_PROMPT },
        });
        await assert.rejects(
          async () =>
            before({
              tool: "subagent",
              codemode: false,
              sessionID: "s" as never,
              agent: "beaver" as never,
              messageID: "m" as never,
              id: "c" as never,
              input: { agent: "kiwi" },
            }),
          /not allowed/,
        );
      },
    ],
    [
      "post-subagent-nudge",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const after = fake.getAfterExecuteHook();
        assert.ok(after);
        const afterEv = {
          tool: "subagent",
          codemode: false,
          sessionID: "s" as never,
          agent: "dolphin" as never,
          messageID: "m" as never,
          id: "c" as never,
          input: {},
          status: "completed" as const,
          result: { content: "result" },
        };
        await after(afterEv);
        assert.ok(String(afterEv.result.content).includes(VERIFY_REMINDER));
      },
    ],
    [
      "direct-work-nudge",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const after = fake.getAfterExecuteHook();
        assert.ok(after);
        openCodeProcessState().sessionAgents.bind("s", "dolphin");
        const afterEv = {
          tool: "edit",
          codemode: false,
          sessionID: "s" as never,
          agent: "dolphin" as never,
          messageID: "m" as never,
          id: "c" as never,
          input: {},
          status: "completed" as const,
          result: { content: "result" },
        };
        await after(afterEv);
        assert.ok(String(afterEv.result.content).includes(DIRECT_WORK_NUDGE));
      },
    ],
    [
      "json-error-nudge",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const after = fake.getAfterExecuteHook();
        assert.ok(after);
        const afterEv = {
          tool: "edit",
          codemode: false,
          sessionID: "s" as never,
          agent: "dolphin" as never,
          messageID: "m" as never,
          id: "c" as never,
          input: {},
          status: "error" as const,
          error: new Tool.Error({
            message: "json parse error: unexpected token",
          }),
        };
        await after(afterEv);
        assert.ok(afterEv.error.message.includes(JSON_ERROR_REMINDER));
      },
    ],
    [
      "context-pruning",
      async (fake: ReturnType<typeof makeFakeContext>) => {
        const contextHook = fake.getContextHook();
        assert.ok(contextHook);
        const event = {
          sessionID: "sess-transform" as never,
          agent: "dolphin" as never,
          model: { providerID: "a" as never, id: "b" as never },
          system: [],
          options: {},
          tools: {},
          messages: transformMessages() as never,
        };
        await contextHook(event);
        assert.match(
          String((event.messages[0] as any).content[0].text),
          /^\[m1\] hello$/,
        );
      },
    ],
  ] as const) {
    it(`single hook "${hook}" enables only its behavior`, async () => {
      const { publication, fake } = await makePlugin(
        POLY_RUNTIME,
        {
          ...POLY_RAW,
          profile: { ...POLY_PROFILE, hooks: [hook] },
        },
        hook === "subagent-prompt",
      );
      try {
        await verify(fake);
      } finally {
        await publication.cleanup();
      }
    });
  }

  for (const [commands, expectedKeys, handledCmd] of [
    [["go"], ["go"], "go"],
    [["debug"], ["debug"], "debug"],
    [[], [], undefined],
    [["view"], [], undefined],
  ] as const) {
    it(`commands=${JSON.stringify(commands)} registration`, async () => {
      const { publication, fake } = await makePlugin(
        {
          ...POLY_RUNTIME,
          autodebug: { max_wakes: 3 },
        },
        {
          ...POLY_RAW,
          profile: { ...POLY_PROFILE, commands: [...commands] },
        },
      );
      try {
        assert.deepEqual([...fake.commands.keys()], [...expectedKeys]);
        if (handledCmd) {
          const cmd = fake.commands.get(handledCmd);
          assert.ok(cmd);
          await cmd.execute({
            sessionID: "s" as never,
            prompt: { text: "" },
            delivery: "queue",
          });
        }
      } finally {
        await publication.cleanup();
      }
    });
  }

  for (const [tools, expected] of [
    [["compress"], ["compress"]],
    [["decompress"], ["decompress"]],
    [[], []],
    [["future-tool", "compress"], ["compress"]],
  ] as const) {
    it(`tools=${JSON.stringify(tools)} gating`, async () => {
      const { publication, fake } = await makePlugin(POLY_RUNTIME, {
        ...POLY_RAW,
        profile: { ...POLY_PROFILE, tools: [...tools] },
      });
      try {
        assert.deepEqual([...fake.tools.keys()], [...expected]);
      } finally {
        await publication.cleanup();
      }
    });
  }

  it("admits a registered tool through its session and refuses it after dispose", async () => {
    const { publication, fake } = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: { ...POLY_PROFILE, tools: ["decompress"] },
    });
    const tool = fake.tools.get("decompress") as {
      execute: (input: unknown, ctx: unknown) => Promise<{ content: unknown }>;
    };
    assert.ok(tool);
    const toolCtx = {
      sessionID: "s1",
      id: "c1",
      agent: "dolphin",
      messageID: "m1",
      signal: new AbortController().signal,
      progress: async () => {},
    };
    await assert.rejects(() => tool.execute(null, toolCtx), /参数/);
    await publication.dispose();
    await assert.rejects(
      () => tool.execute(null, toolCtx),
      (err: unknown) =>
        err instanceof Tool.Error &&
        err.message === "Tool execution aborted or session stopped",
    );
  });

  it("gates agents and skills by profile lists", async () => {
    const sub = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: {
        ...POLY_PROFILE,
        agents: ["dolphin"],
        skills: ["git-commit"],
      },
    });
    try {
      assert.equal(typeof sub.fake.agents.get("dolphin")?.system, "string");
      assert.equal(sub.fake.agents.get("kiwi")?.system, undefined);
      assert.deepEqual([...sub.fake.skills.keys()], ["git-commit"]);
    } finally {
      await sub.publication.cleanup();
    }

    const empty = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: { ...POLY_PROFILE, agents: [], skills: [] },
    });
    try {
      assert.equal(empty.fake.tools.size, 0);
      assert.equal(empty.fake.getDefaultAgent(), undefined);
      assert.equal(empty.fake.skills.size, 0);
    } finally {
      await empty.publication.cleanup();
    }
  });

  it("retains compress-usage and auto-debug skills when companions and capabilities are available and skips otherwise", async () => {
    const pairedProfile = {
      ...POLY_PROFILE,
      agents: ["dolphin"],
      skills: ["auto-debug", "compress-usage", "git-commit"],
      hooks: [...POLY_PROFILE.hooks, "auto-debug"],
    };
    const enabled = await makePlugin(
      { ...POLY_RUNTIME, autodebug: { max_wakes: 3 } },
      { ...POLY_RAW, profile: pairedProfile },
    );
    try {
      assert.deepEqual(
        [...enabled.fake.skills.keys()],
        ["auto-debug", "compress-usage", "git-commit"],
      );
    } finally {
      await enabled.publication.cleanup();
    }

    const withoutCompanions = await makePlugin(
      { ...POLY_RUNTIME, autodebug: { max_wakes: 3 } },
      {
        ...POLY_RAW,
        profile: {
          ...pairedProfile,
          hooks: POLY_PROFILE.hooks,
          tools: ["compress"],
        },
      },
    );
    try {
      assert.deepEqual(
        [...withoutCompanions.fake.skills.keys()],
        ["git-commit"],
      );
    } finally {
      await withoutCompanions.publication.cleanup();
    }

    const withoutCaps = await makePlugin(
      { ...POLY_RUNTIME, autodebug: undefined },
      { ...POLY_RAW, profile: pairedProfile },
    );
    try {
      assert.deepEqual(
        [...withoutCaps.fake.skills.keys()],
        ["compress-usage", "git-commit"],
      );
    } finally {
      await withoutCaps.publication.cleanup();
    }
  });
});

describe("buildPlugin — invalid selection, ready selection, and null profile", () => {
  const PROBE_PROFILE = {
    agents: ["dolphin", "probe"],
    skills: [],
    hooks: [],
    tools: [],
    commands: [],
  };
  const PROBE_RAW: Record<string, unknown> = {
    mode: "poly",
    profile: PROBE_PROFILE,
    agents: { dolphin: { mode: "primary" }, probe: { mode: "subagent" } },
  };

  async function withProbeFactory(
    body: (runs: () => number) => Promise<void>,
  ): Promise<void> {
    let runs = 0;
    const probe: AgentUnitDescriptor = {
      name: "probe",
      kind: "agent",
      needs: [],
      wants: [],
      uses: [],
      requires: [],
      create() {
        runs += 1;
        return { kind: "agent", agents: [] };
      },
    };
    REGISTRY.push(probe);
    try {
      await body(() => runs);
    } finally {
      REGISTRY.pop();
    }
  }

  for (const [label, raw, expectedCause] of [
    [
      "orchestrator not enabled in profile",
      {
        mode: "poly",
        profile: { ...PROBE_PROFILE, agents: ["probe"] },
        agents: { dolphin: { mode: "primary" }, probe: { mode: "primary" } },
      },
      "not-enabled",
    ],
    [
      "orchestrator is subagent",
      {
        ...PROBE_RAW,
        agents: { dolphin: { mode: "subagent" }, probe: { mode: "subagent" } },
      },
      "not-primary",
    ],
  ] as const) {
    it(`closes configuration before running factories when ${label}`, async () => {
      await withProbeFactory(async (runs) => {
        const fake = makeFakeContext();
        const plugin = await buildPlugin(fake.ctx, {}, raw);
        try {
          assert.equal(runs(), 0);
          assert.equal(fake.tools.size, 0);
          assert.equal(fake.getDefaultAgent(), undefined);
          const invalid = logEvents().find(
            (e) => e.event === "selection_invalid",
          );
          assert.ok(invalid);
          assert.equal(invalid.cause, expectedCause);
        } finally {
          await plugin.cleanup();
        }
      });
    });
  }

  it("runs factories when selection is ready and skips transforms when profile is null", async () => {
    await withProbeFactory(async (runs) => {
      const fake = makeFakeContext();
      const plugin = await buildPlugin(fake.ctx, {}, PROBE_RAW);
      try {
        assert.equal(runs(), 1);
        assert.equal(fake.getDefaultAgent(), "dolphin");
      } finally {
        await plugin.cleanup();
      }
    });

    const registered: string[] = [];
    const nullFake = createFakeOpenCodeContext({
      onAgentTransform: () => registered.push("agent"),
      onSkillTransform: () => registered.push("skill"),
      onToolTransform: () => registered.push("tool"),
      onCommandTransform: () => registered.push("command"),
      onHookRegister: (name) => registered.push(name),
    });
    const nullPlugin = await buildPlugin(
      nullFake.ctx,
      {},
      { agents: PROBE_RAW.agents },
    );
    try {
      assert.deepEqual(registered, ["session:context"]);
    } finally {
      await nullPlugin.cleanup();
    }
  });

  it("keeps event loop agent binding working under null profile", async () => {
    const nullFake = createFakeOpenCodeContext();
    const nullPlugin = await buildPlugin(nullFake.ctx, {}, {});
    try {
      await nullFake.emitEvent({
        type: "session.agent.selected",
        data: { sessionID: "s3", agent: "dolphin" },
      });
      assert.equal(
        openCodeProcessState().sessionAgents.resolve("s3"),
        "dolphin",
      );
    } finally {
      await nullPlugin.cleanup();
    }
  });
});
