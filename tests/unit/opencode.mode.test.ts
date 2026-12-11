import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "../../src/adapters/opencode/process.js";
import { COMMAND_HANDLED } from "../../src/adapters/opencode/profile-hooks.js";
import { DELEGATION_LEAF_AGENTS_HEADER } from "../../src/agents/parts.js";
import type { AgentUnitDescriptor } from "../../src/core/unit.js";
import { DIRECT_WORK_NUDGE } from "../../src/hooks/direct-work-nudge";
import { JSON_ERROR_REMINDER } from "../../src/hooks/json-error-nudge";
import { VERIFY_REMINDER } from "../../src/hooks/post-subagent-nudge";
import { SUBAGENT_PROMPT_HINT } from "../../src/hooks/subagent-prompt";
import { buildPlugin, zookeeper } from "../../src/opencode.js";
import { REGISTRY } from "../../src/registry.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../src/utils/logger.js";
import {
  applyToolConfigHook,
  POLY_RUNTIME as BASE_POLY_RUNTIME,
  composeToolHooks,
} from "../testkits/config.js";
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

const POLY_RAW: Record<string, unknown> = {
  mode: "poly",
  profile: POLY_PROFILE,
  agents: {
    dolphin: { mode: "primary" },
    mola: { mode: "primary" },
    beaver: { mode: "subagent" },
    lynx: { mode: "subagent" },
    spider: { mode: "subagent" },
    eagle: { mode: "subagent" },
    kiwi: { mode: "subagent" },
  },
};

function hostConfig(
  names: readonly string[] = POLY_PROFILE.agents,
): Record<string, any> {
  const modes = POLY_RAW.agents as Record<string, { mode: string }>;
  const agent: Record<string, any> = {};
  for (const name of names) agent[name] = { mode: modes[name].mode };
  return { agent };
}

function hostClient(extra: Record<string, unknown> = {}): Record<string, any> {
  return {
    config: { get: async () => ({ data: hostConfig() }) },
    session: { get: async () => ({}) },
    ...extra,
  };
}

function makePlugin(
  runtimeConfig: Record<string, unknown> = POLY_RUNTIME,
  rawConfig: Record<string, unknown> = POLY_RAW,
  input: Record<string, unknown> = { client: hostClient() },
): Promise<Record<string, any>> {
  return buildPlugin(input, runtimeConfig, rawConfig) as Promise<
    Record<string, any>
  >;
}

const PROMPT_WITH_CODE_BLOCK =
  "SUMMARY: Fix stuff\nCONTEXT: See ```js\ncode\n``` around line 42\nACCEPTANCE: Tests pass";
const INVALID_PROMPT = "SUMMARY: Fix stuff\nCONTEXT: Short context";

function transformMessages(): Array<Record<string, any>> {
  return [
    {
      info: { role: "user", id: "u1", sessionID: "sess-transform" },
      parts: [{ type: "text", text: "hello" }],
    },
    {
      info: {
        role: "assistant",
        id: "a1",
        sessionID: "sess-transform",
        tokens: { input: 10, output: 5 },
      },
      parts: [{ type: "text", text: "world" }],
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
  it("registers full hook keys and OpenCode tools without todo", async () => {
    const plugin = await makePlugin();
    assert.deepEqual(
      Object.keys(plugin).sort(),
      [
        "command.execute.before",
        "config",
        "dispose",
        "event",
        "experimental.chat.messages.transform",
        "experimental.chat.system.transform",
        "experimental.text.complete",
        "tool",
        "tool.definition",
        "tool.execute.after",
        "tool.execute.before",
      ].sort(),
    );
    assert.deepEqual(Object.keys(plugin.tool).sort(), [
      "compress",
      "decompress",
    ]);

    const config = hostConfig();
    await plugin.config(config);
    assert.deepEqual(config.experimental.primary_tools, [
      "compress",
      "decompress",
    ]);
    assert.equal(config.skills.paths.length, 10);
    assert.deepEqual(Object.keys(config.command), ["go"]);

    const hooks = composeToolHooks({}, {}, ["compress", "decompress", "todo"]);
    assert.deepEqual(Object.keys(hooks ?? {}).sort(), [
      "compress",
      "decompress",
    ]);

    const primaryConfig: Record<string, any> = {
      experimental: { primary_tools: ["bash"] },
    };
    await applyToolConfigHook(primaryConfig, [
      "todo",
      "ask",
      "subagent",
      "future-tool",
      "compress",
      "decompress",
    ]);
    assert.deepEqual(primaryConfig.experimental.primary_tools, [
      "bash",
      "compress",
      "decompress",
    ]);
  });

  it("gates delegation targets and prompt validation on tool.execute.before", async () => {
    const plugin = await makePlugin();
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { prompt: INVALID_PROMPT } },
      ),
      /Subagent prompt format error/,
    );

    const noCaller = await makePlugin(POLY_RUNTIME, POLY_RAW, {
      client: hostClient({ session: { get: async () => ({}) } }),
    });
    await assert.rejects(
      noCaller["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "kiwi" } },
      ),
      /无法确定调用者身份/,
    );

    openCodeProcessState().sessionAgents.bind("s", "beaver");
    await plugin["tool.execute.before"](
      { tool: "task", sessionID: "s", callID: "c" },
      { args: { subagent_type: "spider" } },
    );

    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "kiwi" } },
      ),
      /beaver can only delegate to lynx and spider/,
    );

    openCodeProcessState().sessionAgents.bind("s2", "dolphin");
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s2", callID: "c" },
        { args: { subagent_type: "mola" } },
      ),
      /不是可委派的子 agent/,
    );
    assert.equal(
      logEvents().find((e) => e.cause === "not-a-subagent")?.judge,
      "judgeDelegationTarget",
    );

    const agents = POLY_PROFILE.agents.filter((name) => name !== "lynx");
    const reduced = await buildPlugin(
      {
        client: hostClient({
          config: { get: async () => ({ data: hostConfig(agents) }) },
        }),
      },
      POLY_RUNTIME,
      { ...POLY_RAW, profile: { ...POLY_PROFILE, agents } },
    );
    await assert.rejects(
      (reduced as Record<string, any>)["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "lynx" } },
      ),
      /未在当前 profile 的 agents 中启用/,
    );
  });

  it("wires definition, afterExec order, messages.transform, and text.complete", async () => {
    const plugin = await makePlugin();
    const defOut = {
      description: "Launch",
      parameters: {
        type: "object",
        properties: {
          prompt: { description: "The subagent prompt", type: "string" },
        },
      },
    };
    await plugin["tool.definition"]({ toolID: "task" }, defOut);
    assert.equal(
      defOut.parameters.properties.prompt.description,
      `The subagent prompt\n\n${SUBAGENT_PROMPT_HINT}`,
    );

    const afterOut: { output?: string } = {};
    await plugin["tool.execute.after"](
      {
        tool: "task",
        sessionID: "s",
        callID: "c",
        args: { prompt: PROMPT_WITH_CODE_BLOCK },
      },
      afterOut,
    );
    const text = afterOut.output ?? "";
    const guidanceAt = text.indexOf("--- Guidance for next time ---");
    assert.ok(guidanceAt >= 0);
    assert.ok(text.indexOf(VERIFY_REMINDER) > guidanceAt);

    const input = transformMessages();
    const transformOut = { messages: input };
    await plugin["experimental.chat.messages.transform"]({}, transformOut);
    assert.notEqual(transformOut.messages, input);
    assert.match(
      String(transformOut.messages[0].parts[0].text),
      /^\[m1\] hello$/,
    );

    const replyOut = { text: "[m3] [m5] hello world" };
    await plugin["experimental.text.complete"](
      { sessionID: "s4", messageID: "m", partID: "p" },
      replyOut,
    );
    assert.equal(replyOut.text, "hello world");
    assert.equal(
      logEvents().filter((e) => e.event === "reply_ref_stripped").length,
      1,
    );

    const cleanOut = { text: "plain reply" };
    await plugin["experimental.text.complete"](
      { sessionID: "s5", messageID: "m", partID: "p" },
      cleanOut,
    );
    assert.equal(cleanOut.text, "plain reply");
  });

  it("injects mode-conditional mola and dolphin prompts in poly vs mono", async () => {
    const polyPlugin = await makePlugin();
    const polyConfig = hostConfig();
    await polyPlugin.config(polyConfig);
    assert.ok(
      polyConfig.agent.mola.prompt.includes(
        DELEGATION_LEAF_AGENTS_HEADER.trimEnd(),
      ),
    );

    const monoPlugin = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      mode: "mono",
      profile: { ...POLY_PROFILE, agents: ["dolphin", "mola"] },
    });
    const monoConfig = hostConfig(["dolphin", "mola"]);
    await monoPlugin.config(monoConfig);
    assert.equal(monoConfig.agent.mola.prompt.includes("<Agents>"), false);
    assert.equal(monoConfig.agent.dolphin.prompt.includes("<Agents>"), false);
    assert.equal(monoConfig.agent.dolphin.prompt.includes("task("), false);
  });

  it("zookeeper with runtime.json registers the full poly profile and fails closed when missing", async () => {
    const polyState = buildRuntimeStateFromToml("poly");
    await withRuntimeFile(polyState, async () => {
      const plugin = (await zookeeper({ client: hostClient() })) as Record<
        string,
        any
      >;
      for (const name of [
        "tool.definition",
        "tool.execute.before",
        "tool.execute.after",
        "experimental.chat.messages.transform",
        "experimental.text.complete",
        "command.execute.before",
      ]) {
        assert.equal(typeof plugin[name], "function", name);
      }
      assert.ok(plugin.tool.compress);
      assert.ok(plugin.tool.decompress);
      const cfg = hostConfig();
      await plugin.config(cfg);
      assert.ok(cfg.command?.debug, "runtime.autodebug enables /debug");
    });

    await withMissingRuntimeFile(async () => {
      const plugin = (await zookeeper({ client: hostClient() })) as Record<
        string,
        any
      >;
      assert.equal(plugin.tool, undefined);
      assert.equal(plugin["tool.execute.before"], undefined);
      assert.equal(typeof plugin.config, "function");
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
        await zookeeper({ client: hostClient() });
      });
      await withRuntimeFile("{not-json", async () => {
        await zookeeper({ client: hostClient() });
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
    const invalidEvents = logEvents().filter(
      (entry) => entry.event === "runtime_file_invalid",
    );
    assert.equal(invalidEvents.length, 2);
    for (const entry of invalidEvents) {
      assert.equal(entry.host, "opencode");
    }
  });
});

describe("profile-gated hooks, commands, tools, agents, and skills", () => {
  it("empty hook set omits shared contribution keys while preserving tools", async () => {
    const plugin = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: { ...POLY_PROFILE, hooks: [] },
    });
    for (const key of [
      "tool.definition",
      "tool.execute.before",
      "tool.execute.after",
      "experimental.chat.messages.transform",
      "experimental.text.complete",
    ]) {
      assert.equal(plugin[key], undefined);
    }
    assert.ok(plugin.tool);
  });

  for (const [hook, verify] of [
    [
      "reply-strip",
      async (plugin: Record<string, any>) => {
        const out = { text: "[m2] gated" };
        await plugin["experimental.text.complete"](
          { sessionID: "s", messageID: "m", partID: "p" },
          out,
        );
        assert.equal(out.text, "gated");
        assert.equal(plugin["tool.definition"], undefined);
      },
    ],
    [
      "subagent-prompt",
      async (plugin: Record<string, any>) => {
        assert.equal(typeof plugin["tool.definition"], "function");
        await assert.rejects(
          plugin["tool.execute.before"](
            { tool: "task", sessionID: "s", callID: "c" },
            { args: { prompt: INVALID_PROMPT } },
          ),
          /Subagent prompt format error/,
        );
        const after: { output?: string } = {};
        await plugin["tool.execute.after"](
          {
            tool: "task",
            sessionID: "s",
            callID: "c",
            args: { prompt: PROMPT_WITH_CODE_BLOCK },
          },
          after,
        );
        assert.ok(after.output?.includes("--- Guidance for next time ---"));
        assert.equal(after.output?.includes(VERIFY_REMINDER), false);
      },
    ],
    [
      "subagent-delegation",
      async (plugin: Record<string, any>) => {
        openCodeProcessState().sessionAgents.bind("s", "beaver");
        await plugin["tool.execute.before"](
          { tool: "task", sessionID: "s", callID: "c" },
          { args: { prompt: INVALID_PROMPT } },
        );
        await assert.rejects(
          plugin["tool.execute.before"](
            { tool: "task", sessionID: "s", callID: "c" },
            { args: { subagent_type: "kiwi" } },
          ),
          /not allowed/,
        );
      },
    ],
    [
      "post-subagent-nudge",
      async (plugin: Record<string, any>) => {
        const after: { output?: string } = { output: "result" };
        await plugin["tool.execute.after"](
          { tool: "task", sessionID: "s", callID: "c" },
          after,
        );
        assert.ok(after.output?.includes(VERIFY_REMINDER));
      },
    ],
    [
      "direct-work-nudge",
      async (plugin: Record<string, any>) => {
        openCodeProcessState().sessionAgents.bind("s", "dolphin");
        const after: { output?: string } = { output: "result" };
        await plugin["tool.execute.after"](
          { tool: "edit", sessionID: "s", callID: "c" },
          after,
        );
        assert.ok(after.output?.includes(DIRECT_WORK_NUDGE));
      },
    ],
    [
      "json-error-nudge",
      async (plugin: Record<string, any>) => {
        const after: { output?: string } = {
          output: "json parse error: unexpected token",
        };
        await plugin["tool.execute.after"](
          { tool: "edit", sessionID: "s", callID: "c" },
          after,
        );
        assert.ok(after.output?.includes(JSON_ERROR_REMINDER));
      },
    ],
    [
      "context-pruning",
      async (plugin: Record<string, any>) => {
        const out = { messages: transformMessages() };
        await plugin["experimental.chat.messages.transform"]({}, out);
        assert.match(String(out.messages[0].parts[0].text), /^\[m1\] hello$/);
      },
    ],
  ] as const) {
    it(`single hook "${hook}" enables only its behavior`, async () => {
      const plugin = await makePlugin(POLY_RUNTIME, {
        ...POLY_RAW,
        profile: { ...POLY_PROFILE, hooks: [hook] },
      });
      await verify(plugin);
    });
  }

  for (const [commands, expectedKeys, handledCmd] of [
    [["go"], ["go"], "go"],
    [["debug"], ["debug"], "debug"],
    [[], undefined, undefined],
    [["view"], undefined, undefined],
  ] as const) {
    it(`commands=${JSON.stringify(commands)} registration`, async () => {
      const plugin = await makePlugin(
        {
          ...POLY_RUNTIME,
          autodebug: { max_wakes: 3 },
        },
        {
          ...POLY_RAW,
          profile: { ...POLY_PROFILE, commands: [...commands] },
        },
      );
      const config = hostConfig();
      await plugin.config(config);
      assert.deepEqual(
        config.command ? Object.keys(config.command) : undefined,
        expectedKeys,
      );
      if (handledCmd) {
        await assert.rejects(
          plugin["command.execute.before"](
            { command: handledCmd, sessionID: "s", arguments: "" },
            {},
          ),
          (err: unknown) => err === COMMAND_HANDLED,
        );
      } else {
        assert.equal(plugin["command.execute.before"], undefined);
      }
    });
  }

  for (const [tools, expected] of [
    [["compress"], ["compress"]],
    [["decompress"], ["decompress"]],
    [[], undefined],
    [["future-tool", "compress"], ["compress"]],
  ] as const) {
    it(`tools=${JSON.stringify(tools)} gating`, async () => {
      const plugin = await makePlugin(POLY_RUNTIME, {
        ...POLY_RAW,
        profile: { ...POLY_PROFILE, tools: [...tools] },
      });
      assert.deepEqual(
        plugin.tool ? Object.keys(plugin.tool) : undefined,
        expected,
      );
    });
  }

  it("admits a registered tool through its session and refuses it after dispose", async () => {
    const plugin = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: { ...POLY_PROFILE, tools: ["decompress"] },
    });
    const toolCtx = { sessionID: "s1", abort: new AbortController().signal };
    await assert.rejects(
      () => plugin.tool.decompress.execute(null, toolCtx),
      /参数/,
    );
    await plugin.dispose();
    assert.equal(await plugin.tool.decompress.execute(null, toolCtx), "");
  });

  it("gates agents and skills by profile lists", async () => {
    const subPlugin = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: {
        ...POLY_PROFILE,
        agents: ["dolphin"],
        skills: ["git-commit"],
      },
    });
    const subConfig = hostConfig(["dolphin", "kiwi"]);
    await subPlugin.config(subConfig);
    assert.ok(typeof subConfig.agent.dolphin.prompt === "string");
    assert.equal(subConfig.agent.kiwi.prompt, undefined);
    assert.equal(subConfig.skills.paths.length, 1);
    assert.ok(subConfig.skills.paths[0].endsWith("git-commit"));

    const emptyAgents = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: { ...POLY_PROFILE, agents: [], skills: [] },
    });
    assert.equal(emptyAgents.tool, undefined);
    const emptyConfig: Record<string, any> = {
      agent: { ...hostConfig().agent },
    };
    await emptyAgents.config(emptyConfig);
    assert.equal(emptyConfig.default_agent, undefined);
    assert.equal(emptyConfig.skills, undefined);
  });
});

describe("buildPlugin — host config pre-read, atomic config, and null profile", () => {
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
  const READY_HOST = {
    agent: { dolphin: { mode: "primary" }, probe: { mode: "subagent" } },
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

  for (const [label, client, expectedCause] of [
    ["missing config API", {}, "no-api"],
    [
      "request fails",
      {
        config: {
          get: async () => {
            throw new Error("instance not ready");
          },
        },
      },
      "request-failed",
    ],
    [
      "response carries no data",
      { config: { get: async () => ({ error: { status: 500 } }) } },
      "no-data",
    ],
    [
      "selected agent unmaterialised",
      {
        config: {
          get: async () => ({
            data: { agent: { dolphin: { mode: "primary" } } },
          }),
        },
      },
      undefined,
    ],
    [
      "orchestrator is subagent",
      {
        config: {
          get: async () => ({
            data: {
              agent: {
                dolphin: { mode: "subagent" },
                probe: { mode: "subagent" },
              },
            },
          }),
        },
      },
      "not-default-agent",
    ],
  ] as const) {
    it(`closes configuration before running factories when ${label}`, async () => {
      await withProbeFactory(async (runs) => {
        const plugin = (await buildPlugin({ client }, {}, PROBE_RAW)) as Record<
          string,
          any
        >;
        assert.equal(runs(), 0);
        assert.equal(plugin.tool, undefined);
        const invalid = logEvents().find(
          (e) => e.event === "selection_invalid",
        );
        assert.ok(invalid);
        if (expectedCause === "not-default-agent") {
          assert.equal(invalid.cause, expectedCause);
        } else if (expectedCause) {
          assert.equal(
            (invalid.hostFact as Record<string, unknown>).cause,
            expectedCause,
          );
        } else {
          assert.deepEqual(invalid.unmaterialised, ["probe"]);
        }
      });
    });
  }

  it("runs factories when host is ready and probes nothing when profile is null", async () => {
    await withProbeFactory(async (runs) => {
      const plugin = (await buildPlugin(
        { client: { config: { get: async () => ({ data: READY_HOST }) } } },
        {},
        PROBE_RAW,
      )) as Record<string, any>;
      assert.equal(runs(), 1);
      const cfg: Record<string, any> = {
        agent: structuredClone(READY_HOST.agent),
        default_agent: "host-declared",
      };
      await plugin.config(cfg);
      assert.equal(cfg.default_agent, "dolphin");
    });

    let probed = 0;
    const nullPlugin = (await buildPlugin(
      {
        client: {
          config: {
            get: async () => {
              probed += 1;
              return { data: READY_HOST };
            },
          },
        },
      },
      {},
      { agents: PROBE_RAW.agents },
    )) as Record<string, any>;
    assert.equal(probed, 0);
    assert.deepEqual(
      Object.keys(nullPlugin).sort(),
      [
        "config",
        "dispose",
        "event",
        "experimental.chat.system.transform",
      ].sort(),
    );
  });

  it("sets default_agent, preserves user agents, and rejects invalid host config atomically", async () => {
    const plugin = await makePlugin(POLY_RUNTIME, {
      ...POLY_RAW,
      profile: {
        ...POLY_PROFILE,
        agents: [
          "mola",
          "dolphin",
          ...POLY_PROFILE.agents.filter((n) => n !== "mola" && n !== "dolphin"),
        ],
      },
    });
    const config: Record<string, any> = {
      ...hostConfig(),
      default_agent: "mola",
    };
    config.agent.dolphin.mode = "all";
    config.agent["user-own"] = { mode: "primary", prompt: "keep me" };
    await plugin.config(config);
    assert.equal(config.default_agent, "dolphin");
    assert.deepEqual(config.agent["user-own"], {
      mode: "primary",
      prompt: "keep me",
    });

    const missingCfg: Record<string, any> = {
      agent: { dolphin: { mode: "primary" } },
    };
    await assert.rejects(plugin.config(missingCfg), /kiwi/);
    assert.equal(missingCfg.default_agent, undefined);
    assert.equal(missingCfg.skills, undefined);
  });

  it("keeps infrastructure hooks working under null profile and keeps system prompt stable", async () => {
    const nullPlugin = await makePlugin({}, {});
    await nullPlugin.event({
      event: {
        type: "message.updated",
        properties: { info: { agent: "dolphin", sessionID: "s3" } },
      },
    });
    assert.equal(openCodeProcessState().sessionAgents.resolve("s3"), "dolphin");

    const fullPlugin = await makePlugin();
    const text =
      "<Contract>\n- 有职责匹配的 agent 时，**不得**因省事自行接管其工作；\n</Contract>";
    const output = { system: [text] };
    await fullPlugin["experimental.chat.system.transform"](
      {
        sessionID: "sess-system",
        model: { id: "openai/gpt-5.5", limit: { context: 1000, output: 100 } },
      },
      output,
    );
    assert.deepEqual(output.system, [text]);
  });
});
