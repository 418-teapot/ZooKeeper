import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "./adapters/opencode/process.js";
import { COMMAND_HANDLED } from "./adapters/opencode/profile-hooks.js";
import { DELEGATION_LEAF_AGENTS_HEADER } from "./agents/parts.js";
import type { AgentUnitDescriptor } from "./core/unit.js";
import { DIRECT_WORK_NUDGE } from "./hooks/direct-work-nudge";
import { JSON_ERROR_REMINDER } from "./hooks/json-error-nudge";
import { VERIFY_REMINDER } from "./hooks/post-subagent-nudge";
import { SUBAGENT_PROMPT_HINT } from "./hooks/subagent-prompt";
import { buildPlugin, zookeeper } from "./opencode.js";
import { REGISTRY } from "./registry.js";
import { applyToolConfigHook, composeToolHooks } from "./testkits/config.js";
import { withModeFile } from "./testkits/mode-file.js";
import { _getBufferForTesting, _resetForTesting } from "./utils/logger.js";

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

const POLY_ZOO: Record<string, unknown> = {
  validation: { context_word_limit: 200, prompt_word_limit: 500 },
  context: {
    active_messages: 20,
    active_tokens: 20000,
    released_percent: 10,
    dedup: { min_messages: 20, threshold_context: 100000, protected_tools: [] },
    purge_errors: {
      min_messages: 20,
      threshold_context: 100000,
      protected_tools: [],
    },
    compress: {
      threshold_tokens: 2000,
      max_ranges: 8,
    },
    decompress: { max_fill_percent: 90 },
    nudge: {
      min_context: "60%",
      min_context_cap: 200000,
      max_context: "80%",
      max_context_cap: 300000,
      growth_context: "5%",
      growth_context_cap: 10000,
    },
  },
  mode: { poly: POLY_PROFILE },
};

const POLY_RAW: Record<string, unknown> = {
  agent: {
    dolphin: { mode: "primary" },
    mola: { mode: "primary" },
    beaver: { mode: "subagent" },
    lynx: { mode: "subagent" },
    spider: { mode: "subagent" },
    eagle: { mode: "subagent" },
    kiwi: { mode: "subagent" },
  },
};

function hostClient(extra: Record<string, unknown> = {}): Record<string, any> {
  return {
    config: { get: async () => ({ data: hostConfig() }) },
    session: { get: async () => ({}) },
    ...extra,
  };
}

function makePlugin(
  zooConfig: Record<string, unknown> = POLY_ZOO,
  input: Record<string, unknown> = { client: hostClient() },
): Promise<Record<string, any>> {
  return buildPlugin(input, zooConfig, POLY_RAW) as Promise<
    Record<string, any>
  >;
}

function hostConfig(
  names: readonly string[] = POLY_PROFILE.agents,
): Record<string, any> {
  const modes = POLY_RAW.agent as Record<string, { mode: string }>;
  const agent: Record<string, any> = {};
  for (const name of names) {
    agent[name] = { mode: modes[name].mode };
  }
  return { agent };
}

const PROMPT_WITH_CODE_BLOCK =
  "SUMMARY: Fix stuff\n" +
  "CONTEXT: See the block ```js\ncode\n``` around line 42\n" +
  "ACCEPTANCE: Tests pass";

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
  delete process.env.ZOO_MODE_FILE;
});

function logEvents(): Array<Record<string, unknown>> {
  return _getBufferForTesting();
}

describe("poly full profile — registration parity", () => {
  it("registers exactly the full hook key set", async () => {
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
  });

  it("registers both compress and decompress tools", async () => {
    const plugin = await makePlugin();
    assert.ok(plugin.tool, "tool key must be present");
    assert.ok(plugin.tool.compress, "compress tool must be registered");
    assert.ok(plugin.tool.decompress, "decompress tool must be registered");
    assert.equal(typeof plugin.tool.compress.execute, "function");
    assert.equal(typeof plugin.tool.decompress.execute, "function");
  });

  it("never registers todo on OpenCode: absent from the tool surface and from primary_tools", async () => {
    const plugin = await makePlugin();
    assert.equal(
      plugin.tool.todo,
      undefined,
      "the todo tool must never register on OpenCode",
    );
    assert.deepEqual(
      Object.keys(plugin.tool).sort(),
      ["compress", "decompress"],
      "the OpenCode tool surface stays free of todo",
    );

    const config = hostConfig();
    await plugin.config(config);
    assert.deepEqual(
      config.experimental.primary_tools,
      ["compress", "decompress"],
      "todo must not pollute experimental.primary_tools",
    );
    assert.ok(!config.experimental.primary_tools.includes("todo"));
  });

  it("composeToolHooks fails closed for todo with OpenCode deps (no todoStore)", () => {
    const hooks = composeToolHooks({}, {}, ["compress", "decompress", "todo"]);
    assert.deepEqual(Object.keys(hooks ?? {}).sort(), [
      "compress",
      "decompress",
    ]);
  });

  it("the config hook never appends a tool name beyond compress/decompress", async () => {
    const config: Record<string, any> = {
      experimental: { primary_tools: ["bash"] },
    };
    await applyToolConfigHook(config, [
      "todo",
      "ask",
      "subagent",
      "future-tool",
      "compress",
      "decompress",
    ]);
    assert.deepEqual(config.experimental.primary_tools, [
      "bash",
      "compress",
      "decompress",
    ]);
  });

  it("tool.execute.before runs the gate prompt judge (blocking prompt error)", async () => {
    const plugin = await makePlugin();
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { prompt: INVALID_PROMPT } },
      ),
      /Subagent prompt format error/,
    );
  });

  it("tool.execute.before runs the gate delegation judge (blocked delegation)", async () => {
    const client = hostClient({
      session: { get: async () => ({ agent: "beaver" }) },
    });
    const plugin = await makePlugin(POLY_ZOO, { client });
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "kiwi" } },
      ),
      /beaver can only delegate to lynx and spider/,
    );
    const blocked = logEvents().filter((e) => e.event === "gate_blocked");
    assert.equal(blocked.length, 1, "one gate refusal expected");
    assert.equal(blocked[0].judge, "judgeDelegationTarget");
    assert.equal("cause" in blocked[0], false, "no cause on allowlist");
  });

  it("tool.execute.before allows an allowlisted delegation (registry caller)", async () => {
    openCodeProcessState().sessionAgents.bind("s", "beaver");
    const plugin = await makePlugin();
    await plugin["tool.execute.before"](
      { tool: "task", sessionID: "s", callID: "c" },
      { args: { subagent_type: "spider" } },
    );
  });

  it("tool.execute.before allows a selected subagent", async () => {
    openCodeProcessState().sessionAgents.bind("s", "beaver");
    const plugin = await makePlugin();
    await plugin["tool.execute.before"](
      { tool: "task", sessionID: "s", callID: "c" },
      { args: { subagent_type: "lynx" } },
    );
  });

  it("tool.execute.before refuses a configured subagent the profile does not select", async () => {
    openCodeProcessState().sessionAgents.bind("s", "beaver");
    const agents = POLY_PROFILE.agents.filter((name) => name !== "lynx");
    const client = hostClient({
      config: { get: async () => ({ data: hostConfig(agents) }) },
    });
    const plugin = await buildPlugin(
      { client },
      { ...POLY_ZOO, mode: { poly: { ...POLY_PROFILE, agents } } },
      POLY_RAW,
    );
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "lynx" } },
      ),
      /未在当前 profile 的 agents 中启用/,
    );
    const blocked = logEvents().filter((e) => e.event === "gate_blocked");
    assert.equal(blocked.length, 1, "one gate refusal expected");
    assert.equal(blocked[0].cause, "not-selected");
  });

  it("tool.execute.before refuses a primary target by its role", async () => {
    openCodeProcessState().sessionAgents.bind("s", "dolphin");
    const plugin = await makePlugin();
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "mola" } },
      ),
      /不是可委派的子 agent/,
    );
    const blocked = logEvents().filter((e) => e.event === "gate_blocked");
    assert.equal(blocked.length, 1, "one gate refusal expected");
    assert.equal(blocked[0].cause, "not-a-subagent");
  });

  it("tool.execute.before refuses when the caller cannot be resolved", async () => {
    const client = hostClient({ session: { get: async () => ({}) } });
    const plugin = await makePlugin(POLY_ZOO, { client });
    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { subagent_type: "kiwi" } },
      ),
      /无法确定调用者身份/,
    );
  });

  it("tool.definition runs enhanceSubagentDefinition via the task→subagent mapping", async () => {
    const plugin = await makePlugin();
    const output = {
      description: "Launch a subagent",
      parameters: {
        type: "object",
        properties: {
          prompt: { description: "The subagent prompt", type: "string" },
        },
      },
    };
    await plugin["tool.definition"]({ toolID: "task" }, output);
    assert.equal(
      output.parameters.properties.prompt.description,
      `The subagent prompt\n\n${SUBAGENT_PROMPT_HINT}`,
    );
  });

  it("tool.execute.after runs nudgeSubagentOutput then nudgePostSubagent in order", async () => {
    const plugin = await makePlugin();
    const output: { output?: string } = {};
    await plugin["tool.execute.after"](
      {
        tool: "task",
        sessionID: "s",
        callID: "c",
        args: { prompt: PROMPT_WITH_CODE_BLOCK },
      },
      output,
    );

    const text = output.output ?? "";
    const guidanceAt = text.indexOf("--- Guidance for next time ---");
    assert.ok(guidanceAt >= 0, "guidance suffix must be appended");
    const verifyAt = text.indexOf(VERIFY_REMINDER);
    assert.ok(
      verifyAt > guidanceAt,
      "VERIFY_REMINDER must come after guidance",
    );
  });

  it("messages.transform runs context-pruning", async () => {
    const plugin = await makePlugin();
    const input = transformMessages();
    const output = { messages: input };
    await plugin["experimental.chat.messages.transform"]({}, output);

    const events = logEvents().map((e) => e.event);
    assert.ok(events.includes("refs_assigned"), "pruning handler must run");
    assert.notEqual(
      output.messages,
      input,
      "the host output holds the rendered array",
    );
    assert.match(
      String(output.messages[0].parts[0].text),
      /^\[m1\] hello$/,
      "the host output carries the rendered line ref",
    );
    assert.equal(
      input[0].parts[0].text,
      "hello",
      "the caller's array keeps its input text",
    );
  });

  it("text.complete strips leading [mN] echoes and logs the event", async () => {
    const plugin = await makePlugin();
    const output: { text: string } = { text: "[m3] [m5] hello world" };
    await plugin["experimental.text.complete"](
      { sessionID: "s4", messageID: "m", partID: "p" },
      output,
    );
    assert.equal(output.text, "hello world");

    const events = logEvents().filter((e) => e.event === "reply_ref_stripped");
    assert.equal(events.length, 1);
    assert.equal(events[0].hook, "reply-strip");
    assert.equal(events[0].level, "warn");
    assert.equal(events[0].sessionId, "s4");
    assert.equal(events[0].fragment, "[m3] [m5] hello world");
  });

  it("text.complete leaves clean replies unchanged without logging", async () => {
    const plugin = await makePlugin();
    const output: { text: string } = { text: "plain reply" };
    await plugin["experimental.text.complete"](
      { sessionID: "s5", messageID: "m", partID: "p" },
      output,
    );
    assert.equal(output.text, "plain reply");
    assert.equal(
      logEvents().filter((e) => e.event === "reply_ref_stripped").length,
      0,
    );
  });

  it("config hook injects all profile agents, skills, tools, and commands", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    await plugin.config(config);

    for (const name of POLY_PROFILE.agents) {
      assert.ok(
        typeof config.agent[name].prompt === "string",
        `agent ${name} must get a prompt`,
      );
    }
    assert.equal(config.skills.paths.length, 10);
    assert.deepEqual(config.experimental.primary_tools, [
      "compress",
      "decompress",
    ]);
    assert.deepEqual(config.command.go, {
      template: "",
      description: "Approve plan and handoff to execution",
    });
  });

  it("registers no /<agent> primary-switch commands on OpenCode", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    await plugin.config(config);
    assert.deepEqual(
      Object.keys(config.command ?? {}).sort(),
      ["go"],
      "no config-derived /<agent> switch command on OpenCode",
    );

    const result = await plugin["command.execute.before"](
      { command: "dolphin", sessionID: "s", arguments: "" },
      {},
    );
    assert.equal(result, undefined);
  });

  it("config hook injects the mode-conditional mola prompt (poly)", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    await plugin.config(config);
    assert.ok(
      config.agent.mola.prompt.includes(
        DELEGATION_LEAF_AGENTS_HEADER.trimEnd(),
      ),
      "poly mola prompt must teach delegation",
    );
  });

  it("config hook injects the mode-conditional mola prompt (mono)", async () => {
    const plugin = await makePlugin({
      ...POLY_ZOO,
      mode: { mono: { ...POLY_PROFILE, agents: ["dolphin", "mola"] } },
    });
    const config = hostConfig(["dolphin", "mola"]);
    await plugin.config(config);
    assert.ok(
      !config.agent.mola.prompt.includes("<Agents>"),
      "mono mola prompt must not contain an <Agents> section",
    );
    assert.ok(
      !config.agent.mola.prompt.includes("- **task** — delegate information"),
      "mono mola prompt must not list the task tool",
    );
  });

  it("config hook injects the mode-conditional dolphin prompt (mono)", async () => {
    const plugin = await makePlugin({
      ...POLY_ZOO,
      mode: { mono: { ...POLY_PROFILE, agents: ["dolphin", "mola"] } },
    });
    const config = hostConfig(["dolphin", "mola"]);
    await plugin.config(config);
    assert.ok(
      !config.agent.dolphin.prompt.includes("<Agents>"),
      "mono dolphin prompt must not contain an <Agents> section",
    );
    assert.ok(
      !config.agent.dolphin.prompt.includes("task("),
      "mono dolphin prompt must not teach task() delegation",
    );
  });

  it("zookeeper with the real config.toml registers the full poly profile", async () => {
    await withModeFile(JSON.stringify({ mode: "poly" }), async () => {
      const plugin = (await zookeeper({ client: hostClient() })) as Record<
        string,
        any
      >;
      const handlerNames = [
        "tool.definition",
        "tool.execute.before",
        "tool.execute.after",
        "experimental.chat.messages.transform",
        "experimental.text.complete",
        "command.execute.before",
      ];
      for (const name of handlerNames) {
        assert.equal(
          typeof plugin[name],
          "function",
          `expected hook handler "${name}" to be a function`,
        );
      }
      assert.ok(plugin.tool, "tool key must be present");
      assert.ok(plugin.tool.compress, "compress tool must be registered");
      assert.ok(plugin.tool.decompress, "decompress tool must be registered");
    });
  });
});

describe("event-key composition by enabled hook set", () => {
  function pluginWithHooks(hooks: string[]): Promise<Record<string, any>> {
    return makePlugin({
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, hooks } },
    });
  }

  it("no hooks enabled → the four shared event keys are absent", async () => {
    const plugin = await pluginWithHooks([]);
    assert.equal(plugin["tool.definition"], undefined);
    assert.equal(plugin["tool.execute.before"], undefined);
    assert.equal(plugin["tool.execute.after"], undefined);
    assert.equal(plugin["experimental.chat.messages.transform"], undefined);
    assert.equal(plugin["experimental.text.complete"], undefined);
    assert.ok(plugin.tool, "tool key gated by tools list, not hooks");
  });

  it("reply-strip only → text.complete present, no other shared keys", async () => {
    const plugin = await pluginWithHooks(["reply-strip"]);
    assert.equal(typeof plugin["experimental.text.complete"], "function");

    const output: { text: string } = { text: "[m2] gated" };
    await plugin["experimental.text.complete"](
      { sessionID: "s", messageID: "m", partID: "p" },
      output,
    );
    assert.equal(output.text, "gated");

    assert.equal(plugin["tool.definition"], undefined);
    assert.equal(plugin["tool.execute.before"], undefined);
    assert.equal(plugin["tool.execute.after"], undefined);
    assert.equal(plugin["experimental.chat.messages.transform"], undefined);
  });

  it("subagent-prompt only → definition + prompt validation, no delegation", async () => {
    const plugin = await pluginWithHooks(["subagent-prompt"]);

    assert.equal(typeof plugin["tool.definition"], "function");

    await assert.rejects(
      plugin["tool.execute.before"](
        { tool: "task", sessionID: "s", callID: "c" },
        { args: { prompt: INVALID_PROMPT } },
      ),
      /Subagent prompt format error/,
    );

    openCodeProcessState().sessionAgents.bind("s", "beaver");
    await plugin["tool.execute.before"](
      { tool: "task", sessionID: "s", callID: "c" },
      { args: { subagent_type: "kiwi" } },
    );
    assert.ok(true, "delegation validation must be skipped");
  });

  it("subagent-delegation only → delegation validation, no prompt validation", async () => {
    openCodeProcessState().sessionAgents.bind("s", "beaver");
    const plugin = await makePlugin({
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, hooks: ["subagent-delegation"] } },
    });

    assert.equal(plugin["tool.definition"], undefined);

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
  });

  it("subagent-prompt only → after runs nudgeSubagentOutput but not post-subagent", async () => {
    const plugin = await pluginWithHooks(["subagent-prompt"]);
    const output: { output?: string } = {};
    await plugin["tool.execute.after"](
      {
        tool: "task",
        sessionID: "s",
        callID: "c",
        args: { prompt: PROMPT_WITH_CODE_BLOCK },
      },
      output,
    );
    const text = output.output ?? "";
    assert.ok(text.includes("--- Guidance for next time ---"));
    assert.ok(
      !text.includes(VERIFY_REMINDER),
      "post-subagent handler must not run",
    );
  });

  it("post-subagent-nudge only → after appends VERIFY_REMINDER, no guidance", async () => {
    const plugin = await pluginWithHooks(["post-subagent-nudge"]);
    const output: { output?: string } = { output: "result" };
    await plugin["tool.execute.after"](
      { tool: "task", sessionID: "s", callID: "c" },
      output,
    );
    assert.ok(output.output?.includes(VERIFY_REMINDER));
    assert.ok(
      !output.output?.includes("--- Guidance for next time ---"),
      "subagent-prompt handler must not run",
    );
  });

  it("direct-work-nudge only → after appends the edit nudge for dolphin", async () => {
    const plugin = await pluginWithHooks(["direct-work-nudge"]);
    openCodeProcessState().sessionAgents.bind("s", "dolphin");
    const output: { output?: string } = { output: "result" };
    await plugin["tool.execute.after"](
      { tool: "edit", sessionID: "s", callID: "c" },
      output,
    );
    assert.ok(output.output?.includes(DIRECT_WORK_NUDGE));
  });

  it("json-error-nudge only → after appends the recovery reminder", async () => {
    const plugin = await pluginWithHooks(["json-error-nudge"]);
    const output: { output?: string } = {
      output: "json parse error: unexpected token",
    };
    await plugin["tool.execute.after"](
      { tool: "edit", sessionID: "s", callID: "c" },
      output,
    );
    assert.ok(output.output?.includes(JSON_ERROR_REMINDER));
  });

  it("context-pruning only → transform prunes", async () => {
    const plugin = await pluginWithHooks(["context-pruning"]);
    const output = { messages: transformMessages() };
    await plugin["experimental.chat.messages.transform"]({}, output);

    const events = logEvents().map((e) => e.event);
    assert.ok(events.includes("refs_assigned"), "pruning handler must run");
  });
});

describe("command atomic registration", () => {
  function pluginWithCommands(
    commands: string[],
  ): Promise<Record<string, any>> {
    return makePlugin({
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, commands } },
    });
  }

  it('commands=["go"] registers go only — command + handler branch', async () => {
    const plugin = await pluginWithCommands(["go"]);
    const config = hostConfig();
    await plugin.config(config);
    assert.ok(config.command.go, "go command must be registered");
    assert.equal(config.command.debug, undefined);

    await assert.rejects(
      plugin["command.execute.before"](
        { command: "go", sessionID: "s", arguments: "" },
        {},
      ),
      (err: unknown) => err === COMMAND_HANDLED,
    );
    const result = await plugin["command.execute.before"](
      { command: "switch", sessionID: "s", arguments: "" },
      {},
    );
    assert.equal(result, undefined);
  });

  it('commands=["debug"] registers debug only — command + handler branch', async () => {
    const plugin = await makePlugin({
      ...POLY_ZOO,
      autodebug: { max_wakes: 3 },
      mode: { poly: { ...POLY_PROFILE, commands: ["debug"] } },
    });
    const config = hostConfig();
    await plugin.config(config);
    assert.ok(config.command.debug, "debug command must be registered");
    assert.equal(config.command.go, undefined);

    await assert.rejects(
      plugin["command.execute.before"](
        { command: "debug", sessionID: "s", arguments: "" },
        {},
      ),
      (err: unknown) => err === COMMAND_HANDLED,
    );
    const result = await plugin["command.execute.before"](
      { command: "go", sessionID: "s", arguments: "" },
      {},
    );
    assert.equal(result, undefined);
  });

  it("no commands → no command.execute.before key, config untouched", async () => {
    const plugin = await pluginWithCommands([]);
    assert.equal(plugin["command.execute.before"], undefined);

    const config = hostConfig();
    await plugin.config(config);
    assert.equal(config.command, undefined);
  });

  it('commands=["view"] registers nothing — the pi-only view capability is absent', async () => {
    const plugin = await pluginWithCommands(["view"]);
    assert.equal(plugin["command.execute.before"], undefined);

    const config = hostConfig();
    await plugin.config(config);
    assert.equal(config.command, undefined);
  });
});

describe("tools gated by the profile tools list", () => {
  function pluginWithTools(tools: string[]): Promise<Record<string, any>> {
    return makePlugin({
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, tools } },
    });
  }

  it('tools=["compress"] registers only compress', async () => {
    const plugin = await pluginWithTools(["compress"]);
    assert.ok(plugin.tool.compress, "compress must be registered");
    assert.equal(plugin.tool.decompress, undefined);

    const config = hostConfig();
    await plugin.config(config);
    assert.deepEqual(config.experimental.primary_tools, ["compress"]);
  });

  it('tools=["decompress"] registers only decompress', async () => {
    const plugin = await pluginWithTools(["decompress"]);
    assert.equal(plugin.tool.compress, undefined);
    assert.ok(plugin.tool.decompress, "decompress must be registered");

    const config = hostConfig();
    await plugin.config(config);
    assert.deepEqual(config.experimental.primary_tools, ["decompress"]);
  });

  it("no tools → tool key absent, primary_tools untouched", async () => {
    const plugin = await pluginWithTools([]);
    assert.equal(plugin.tool, undefined);

    const config = hostConfig();
    config.experimental = { primary_tools: ["bash"] };
    await plugin.config(config);
    assert.deepEqual(config.experimental.primary_tools, ["bash"]);
  });

  it("unknown tool names are ignored", async () => {
    const plugin = await pluginWithTools(["future-tool", "compress"]);
    assert.ok(plugin.tool.compress, "known tool still registers");
    assert.equal(plugin.tool["future-tool"], undefined);
  });

  it("admits a registered tool through its session and refuses it after dispose", async () => {
    const plugin = await pluginWithTools(["decompress"]);
    const toolCtx = { sessionID: "s1", abort: new AbortController().signal };

    await assert.rejects(
      () => plugin.tool.decompress.execute(null, toolCtx),
      /参数/,
      "a live session reaches the tool body",
    );

    await plugin.dispose();

    assert.equal(
      await plugin.tool.decompress.execute(null, toolCtx),
      "",
      "a disposed plugin admits no tool call",
    );
  });
});

describe("agents gated by the profile agents list", () => {
  it("injects only the profile-listed agents", async () => {
    const plugin = await makePlugin({
      mode: { poly: { ...POLY_PROFILE, agents: ["dolphin"] } },
    });
    const config = hostConfig(["dolphin", "kiwi"]);
    await plugin.config(config);
    assert.ok(typeof config.agent.dolphin.prompt === "string");
    assert.equal(config.agent.kiwi.prompt, undefined);
  });

  it("empty agents list → no orchestrator, only the configuration closes", async () => {
    const plugin = await makePlugin({
      mode: { poly: { ...POLY_PROFILE, agents: [] } },
    });
    assert.equal(plugin.tool, undefined);
    assert.equal(plugin["tool.definition"], undefined);
    assert.equal(plugin["command.execute.before"], undefined);
    assert.equal(typeof plugin.event, "function");

    const config: Record<string, any> = { agent: { ...hostConfig().agent } };
    await plugin.config(config);
    assert.equal(config.default_agent, undefined);
    assert.equal(config.skills, undefined);
    assert.equal(config.command, undefined);
  });
});

describe("buildPlugin — host config pre-read", () => {
  const PROBE_PROFILE = {
    agents: ["dolphin", "probe"],
    skills: [],
    hooks: [],
    tools: [],
    commands: [],
  };

  const PROBE_ZOO: Record<string, unknown> = { mode: { poly: PROBE_PROFILE } };

  const PROBE_RAW: Record<string, unknown> = {
    agent: { dolphin: { mode: "primary" }, probe: { mode: "subagent" } },
  };

  const READY_HOST: Record<string, any> = {
    agent: {
      dolphin: { mode: "primary" },
      probe: { mode: "subagent" },
    },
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

  function probePlugin(client: Record<string, unknown>) {
    return buildPlugin({ client }, PROBE_ZOO, PROBE_RAW);
  }

  it("reads no host config when the profile is absent", async () => {
    let reads = 0;
    await buildPlugin(
      {
        client: {
          config: {
            get: async () => {
              reads += 1;
              return { data: READY_HOST };
            },
          },
          session: { get: async () => ({}) },
        },
      },
      {},
      PROBE_RAW,
    );

    assert.equal(reads, 0, "an empty profile reads no materialisation fact");
  });

  function invalidEntry(): Record<string, unknown> | undefined {
    return _getBufferForTesting().find((e) => e.event === "selection_invalid");
  }

  async function assertUnregistered(
    plugin: Record<string, any>,
  ): Promise<void> {
    assert.equal(typeof plugin.config, "function");
    assert.equal(typeof plugin.event, "function");
    assert.equal(plugin.tool, undefined);
    assert.equal(plugin["tool.definition"], undefined);
    assert.equal(plugin["tool.execute.before"], undefined);
    assert.equal(plugin["command.execute.before"], undefined);

    const config: Record<string, any> = {
      agent: {
        dolphin: { mode: "primary" },
        probe: { mode: "subagent" },
      },
      default_agent: "host-declared",
    };
    await plugin.config(config);
    assert.equal(config.default_agent, "host-declared");
    assert.equal(config.skills, undefined);
    assert.equal(config.command, undefined);
  }

  it("closes the configuration when the client has no config API", async () => {
    await withProbeFactory(async (runs) => {
      const plugin = (await probePlugin({})) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      assert.equal(plugin.tool, undefined);
      assert.equal(plugin["tool.definition"], undefined);
      assert.equal(invalidEntry()?.hostFact !== undefined, true);
      assert.deepEqual(
        (invalidEntry()?.hostFact as Record<string, unknown>).cause,
        "no-api",
      );
      await assertUnregistered(plugin);
    });
  });

  it("closes the configuration when the config request fails", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
        config: {
          get: async () => {
            throw new Error("instance not ready");
          },
        },
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      const fact = invalidEntry()?.hostFact as Record<string, unknown>;
      assert.equal(fact.cause, "request-failed");
      assert.equal(String(fact.detail).includes("instance not ready"), true);
      await assertUnregistered(plugin);
    });
  });

  it("closes the configuration when the config carries no data", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
        config: { get: async () => ({ error: { status: 500 } }) },
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      const fact = invalidEntry()?.hostFact as Record<string, unknown>;
      assert.equal(fact.cause, "no-data");
      assert.equal(String(fact.detail).includes("500"), true);
      await assertUnregistered(plugin);
    });
  });

  it("closes the configuration when a selected agent is not materialised", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
        config: {
          get: async () => ({
            data: { agent: { dolphin: { mode: "primary" } } },
          }),
        },
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      assert.deepEqual(invalidEntry()?.unmaterialised, ["probe"]);
      await assertUnregistered(plugin);
    });
  });

  it("closes the configuration when the host disables a selected agent", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
        config: {
          get: async () => ({
            data: {
              agent: {
                dolphin: { mode: "primary" },
                probe: { mode: "subagent", disable: true },
              },
            },
          }),
        },
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      assert.deepEqual(invalidEntry()?.unmaterialised, ["probe"]);
      await assertUnregistered(plugin);
    });
  });

  it("closes the configuration when the orchestrator is a host subagent", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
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
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      assert.equal(invalidEntry()?.cause, "not-default-agent");
      assert.equal(invalidEntry()?.orchestrator, "dolphin");
      await assertUnregistered(plugin);
    });
  });

  it("closes the configuration when the orchestrator is hidden", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
        config: {
          get: async () => ({
            data: {
              agent: {
                dolphin: { mode: "primary", hidden: true },
                probe: { mode: "subagent" },
              },
            },
          }),
        },
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 0, "no unit factory may run");
      assert.equal(invalidEntry()?.cause, "not-default-agent");
      await assertUnregistered(plugin);
    });
  });

  it("runs the factories and adopts the orchestrator when the host is ready", async () => {
    await withProbeFactory(async (runs) => {
      const client = {
        config: { get: async () => ({ data: READY_HOST }) },
      };
      const plugin = (await probePlugin(client)) as Record<string, any>;
      assert.equal(runs(), 1, "the build stage runs once");

      const config: Record<string, any> = {
        agent: {
          dolphin: { mode: "primary" },
          probe: { mode: "subagent" },
        },
        default_agent: "host-declared",
      };
      await plugin.config(config);
      assert.equal(config.default_agent, "dolphin");
    });
  });

  it("probes nothing and registers nothing for a null profile", async () => {
    let probed = 0;
    const client = {
      config: {
        get: async () => {
          probed += 1;
          return { data: READY_HOST };
        },
      },
    };
    const plugin = (await buildPlugin({ client }, {})) as Record<string, any>;
    assert.equal(probed, 0, "a disabled selection probes no host config");
    assert.equal(plugin["tool.definition"], undefined);
    assert.equal(plugin.tool, undefined);
  });
});

describe("config hook — final atomic check against the host config", () => {
  it("sets default_agent to the selection orchestrator, not the first primary", async () => {
    const plugin = await makePlugin({
      ...POLY_ZOO,
      mode: {
        poly: {
          ...POLY_PROFILE,
          agents: [
            "mola",
            "dolphin",
            ...POLY_PROFILE.agents.filter(
              (name) => name !== "mola" && name !== "dolphin",
            ),
          ],
        },
      },
    });
    const config: Record<string, any> = {
      ...hostConfig(),
      default_agent: "mola",
    };

    await plugin.config(config);

    assert.equal(config.default_agent, "dolphin");
  });

  it("accepts a host orchestrator on OpenCode's own default mode", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    config.agent.dolphin.mode = "all";

    await plugin.config(config);

    assert.equal(config.default_agent, "dolphin");
  });

  it("rejects a selection whose agents the host has not materialised", async () => {
    const plugin = await makePlugin();
    const config: Record<string, any> = {
      agent: { dolphin: { mode: "primary" } },
    };

    await assert.rejects(plugin.config(config), (err: unknown) => {
      const message = (err as Error).message;
      return message.includes("mola") && message.includes("kiwi");
    });
    assert.equal(config.default_agent, undefined);
    assert.equal(config.skills, undefined);
    assert.equal(config.agent.dolphin.prompt, undefined);
  });

  it("rejects a selected agent the host config disables", async () => {
    const plugin = await makePlugin({
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, agents: ["dolphin", "mola"] } },
    });
    const config = hostConfig(["dolphin", "mola"]);
    config.agent.mola.disable = true;

    await assert.rejects(plugin.config(config), /mola/);
    assert.equal(config.default_agent, undefined);
  });

  it("rejects an orchestrator the host marks as a subagent", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    config.agent.dolphin.mode = "subagent";

    await assert.rejects(plugin.config(config), /dolphin/);
    assert.equal(config.default_agent, undefined);
    assert.equal(config.skills, undefined);
  });

  it("rejects a hidden orchestrator", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    config.agent.dolphin.hidden = true;

    await assert.rejects(plugin.config(config), /dolphin/);
    assert.equal(config.default_agent, undefined);
  });

  it("leaves the host config alone for an invalid selection", async () => {
    const plugin = await makePlugin({
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, agents: ["mola"] } },
    });
    const config: Record<string, any> = {
      ...hostConfig(),
      default_agent: "host-declared",
    };

    await plugin.config(config);

    assert.equal(config.default_agent, "host-declared");
    assert.equal(config.skills, undefined);
    assert.equal(config.command, undefined);
    assert.equal(config.agent.dolphin.prompt, undefined);
  });

  it("preserves host agents outside the selection", async () => {
    const plugin = await makePlugin();
    const config = hostConfig();
    config.agent["user-own"] = { mode: "primary", prompt: "keep me" };

    await plugin.config(config);

    assert.deepEqual(config.agent["user-own"], {
      mode: "primary",
      prompt: "keep me",
    });
    assert.equal(
      Object.keys(config.agent).length,
      POLY_PROFILE.agents.length + 1,
    );
  });
});

describe("skills gated by the profile skills list", () => {
  it("registers only the profile-listed skills", async () => {
    const plugin = await makePlugin({
      mode: { poly: { ...POLY_PROFILE, skills: ["git-commit"] } },
    });
    const config = hostConfig();
    await plugin.config(config);
    assert.equal(config.skills.paths.length, 1);
    assert.ok(config.skills.paths[0].endsWith("git-commit"));
  });

  it("empty skills list → no skill paths", async () => {
    const plugin = await makePlugin({
      mode: { poly: { ...POLY_PROFILE, skills: [] } },
    });
    const config = hostConfig();
    await plugin.config(config);
    assert.deepEqual(config.skills.paths, []);
  });
});

describe("null profile — skip profile-driven registration", () => {
  it("buildPlugin without zoo.mode exposes only the infrastructure hooks", async () => {
    const plugin = await makePlugin({ validation: POLY_ZOO.validation });
    assert.deepEqual(
      Object.keys(plugin).sort(),
      [
        "config",
        "dispose",
        "event",
        "experimental.chat.system.transform",
      ].sort(),
    );
  });

  it("config hook performs no profile-driven registration when profile is null", async () => {
    const plugin = await makePlugin({});
    const config: Record<string, any> = {
      agent: { dolphin: {} },
      default_agent: "host-declared",
    };
    await plugin.config(config);
    assert.equal(config.agent.dolphin.prompt, undefined);
    assert.equal(config.skills, undefined);
    assert.equal(config.experimental, undefined);
    assert.equal(config.command, undefined);
    assert.equal(config.default_agent, "host-declared");
  });

  it("infrastructure hooks keep working with a null profile", async () => {
    const plugin = await makePlugin({});

    await plugin["experimental.chat.system.transform"](
      {
        sessionID: "s2",
        model: { id: "m", limit: { context: 1000, output: 100 } },
      },
      { system: [] },
    );

    await plugin.event({
      event: {
        type: "message.updated",
        properties: { info: { agent: "dolphin", sessionID: "s3" } },
      },
    });
    assert.equal(openCodeProcessState().sessionAgents.resolve("s3"), "dolphin");
  });

  it("text.complete is absent — reply-strip is profile-gated", async () => {
    const plugin = await makePlugin({});
    assert.equal(plugin["experimental.text.complete"], undefined);
  });
});

describe("experimental.chat.system.transform — model prompt variant", () => {
  const BASE = "- 有职责匹配的 agent 时，**不得**因省事自行接管其工作；";
  const GPT =
    "- 职责匹配只决定可以委派给谁，不决定一定委派或不委派；**不得**因为下一步动作更方便，或因为存在匹配的 agent，就跳过完整交付成本判断；";

  function input(modelId: string) {
    return {
      sessionID: "sess-variant",
      model: { id: modelId, limit: { context: 1000, output: 100 } },
    };
  }

  it("swaps system entries to the gpt variant and back", async () => {
    const plugin = await makePlugin();
    const output = { system: [`<Contract>\n${BASE}\n</Contract>`] };

    await plugin["experimental.chat.system.transform"](
      input("openai/gpt-5.5"),
      output,
    );
    assert.ok(output.system[0].includes(GPT));
    assert.ok(!output.system[0].includes(BASE));

    await plugin["experimental.chat.system.transform"](
      input("claude-x"),
      output,
    );
    assert.ok(output.system[0].includes(BASE));
    assert.ok(!output.system[0].includes(GPT));
  });

  it("swaps the wording when the transform names no session", async () => {
    const plugin = await makePlugin();
    const output = { system: [`<Contract>\n${BASE}\n</Contract>`] };

    await plugin["experimental.chat.system.transform"](
      {
        model: { id: "openai/gpt-5.5", limit: { context: 1000, output: 100 } },
      },
      output,
    );

    assert.ok(output.system[0].includes(GPT));
    assert.ok(!output.system[0].includes(BASE));
  });

  it("leaves entries without the variant lines untouched", async () => {
    const plugin = await makePlugin();
    const output = { system: ["plain system prompt"] };
    await plugin["experimental.chat.system.transform"](
      input("gpt-5.5"),
      output,
    );
    assert.deepEqual(output.system, ["plain system prompt"]);
  });

  it("swaps nothing when no enabled agent ships variants", async () => {
    const plugin = await makePlugin({});
    const text = `<Contract>\n${BASE}\n</Contract>`;
    const output = { system: [text] };
    await plugin["experimental.chat.system.transform"](
      input("openai/gpt-5.5"),
      output,
    );
    assert.deepEqual(output.system, [text]);
  });
});

describe("experimental.chat.system.transform — variant conflict filtering", () => {
  const DOLPHIN_BASE =
    "- 有职责匹配的 agent 时，**不得**因省事自行接管其工作；";
  const DOLPHIN_GPT =
    "- 职责匹配只决定可以委派给谁，不决定一定委派或不委派；**不得**因为下一步动作更方便，或因为存在匹配的 agent，就跳过完整交付成本判断；";
  const conflictUnit: AgentUnitDescriptor = {
    name: "conflict-agent",
    kind: "agent",
    needs: [],
    wants: [],
    uses: [],
    create() {
      return {
        kind: "agent",
        agents: [
          {
            name: "conflict-agent",
            prompt: "",
            promptVariants: [{ base: DOLPHIN_GPT, gpt: "CONFLICT_MARKER" }],
          },
        ],
      };
    },
  };

  it("drops a later overlapping variant and logs its source", async () => {
    REGISTRY.push(conflictUnit);
    try {
      const withConflict = {
        ...POLY_ZOO,
        mode: {
          poly: {
            ...POLY_PROFILE,
            agents: [...POLY_PROFILE.agents, "conflict-agent"],
          },
        },
      };
      const plugin = await makePlugin(withConflict, {
        client: hostClient({
          config: {
            get: async () => ({
              data: {
                agent: {
                  ...hostConfig().agent,
                  "conflict-agent": { mode: "subagent" },
                },
              },
            }),
          },
        }),
      });
      const output = { system: [`<Contract>\n${DOLPHIN_BASE}\n</Contract>`] };
      await plugin["experimental.chat.system.transform"](
        {
          sessionID: "sess-conflict",
          model: { id: "gpt-5.5", limit: { context: 1000, output: 100 } },
        },
        output,
      );
      assert.ok(output.system[0].includes(DOLPHIN_GPT));
      assert.ok(!output.system[0].includes("CONFLICT_MARKER"));

      const conflicts = _getBufferForTesting().filter(
        (entry) => entry.event === "conflict_dropped",
      );
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].level, "warn");
      assert.equal(conflicts[0].dropped, 1);
      assert.deepEqual(conflicts[0].sources, ["conflict-agent"]);
    } finally {
      REGISTRY.pop();
    }
  });
});
