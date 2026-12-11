import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "../../../../src/adapters/opencode/process.js";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../../../src/core/context/runtime.js";
import { buildPlugin } from "../../../../src/opencode.js";
import { _resetForTesting } from "../../../../src/utils/logger.js";
import { permitFor } from "../../../testkits/context-runtime.js";

const HOST_AGENTS = { agent: { dolphin: { mode: "primary" } } };

const PROFILE = {
  agents: ["dolphin"],
  skills: [],
  hooks: ["todo-continuation"],
  tools: [],
  commands: [],
};

const RAW_AGENTS = {
  mode: "poly",
  profile: PROFILE,
  agents: { dolphin: { mode: "primary" } },
};

const ACTIVE_TODOS = [
  { content: "Wire source", status: "in_progress", priority: "high", id: "1" },
];

const WORKED_TURN = [
  {
    info: { role: "user" },
    parts: [{ type: "text", text: "Implement the change." }],
  },
  {
    info: { role: "assistant" },
    parts: [
      { type: "tool", tool: "write", state: { status: "completed" } },
      { type: "text", text: "Implemented the change." },
    ],
  },
];

type PromptCall = {
  path: { id: string };
  body: { agent?: string; messageID?: string };
};

async function buildTestPlugin(maxWakes = 3): Promise<{
  plugin: Record<string, any>;
  calls: PromptCall[];
  runtime: ContextRuntime;
}> {
  const calls: PromptCall[] = [];
  const runtime = createContextRuntime();
  const client = {
    config: { get: async () => ({ data: HOST_AGENTS }) },
    session: {
      todo: async () => ({ data: ACTIVE_TODOS }),
      messages: async () => ({ data: WORKED_TURN }),
      promptAsync: async (input: PromptCall) => {
        calls.push(input);
        return {};
      },
    },
  };
  const plugin = (await buildPlugin(
    { client },
    {
      continuation: { max_wakes: maxWakes },
    },
    RAW_AGENTS,
    { contextRuntime: runtime },
  )) as Record<string, any>;
  return { plugin, calls, runtime };
}

async function bindAgent(
  plugin: Record<string, any>,
  sessionID: string,
): Promise<void> {
  await plugin.event({
    event: {
      type: "message.updated",
      properties: { info: { agent: "dolphin", sessionID } },
    },
  });
}

async function idle(
  plugin: Record<string, any>,
  sessionID: string,
): Promise<void> {
  await plugin.event({
    event: { type: "session.idle", properties: { sessionID } },
  });
}

async function deleted(
  plugin: Record<string, any>,
  sessionID: string,
): Promise<void> {
  await plugin.event({
    event: { type: "session.deleted", properties: { info: { id: sessionID } } },
  });
}

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
});

describe("session lifetime — first observation", () => {
  it("wakes a session whose first event was not session.created", async () => {
    const { plugin, calls } = await buildTestPlugin();

    await bindAgent(plugin, "s1");
    await idle(plugin, "s1");

    assert.equal(calls.length, 1);
    assert.equal(calls[0].path.id, "s1");
  });

  it("creates nothing for an event without a session id", async () => {
    const { plugin, calls } = await buildTestPlugin();

    await plugin.event({
      event: { type: "message.updated", properties: { info: { agent: "x" } } },
    });
    await plugin.event({ event: { type: "session.idle", properties: {} } });
    await plugin.event({ event: { type: "session.error", properties: {} } });

    assert.equal(calls.length, 0);
    assert.equal(openCodeProcessState().sessionAgents.resolve(""), undefined);
  });
});

describe("session lifetime — per-session state", () => {
  it("keeps one session's abort away from its sibling", async () => {
    const { plugin, calls } = await buildTestPlugin();
    await bindAgent(plugin, "s1");
    await bindAgent(plugin, "s2");

    await plugin.event({
      event: {
        type: "session.error",
        properties: { sessionID: "s1", error: { name: "MessageAbortedError" } },
      },
    });
    await idle(plugin, "s2");

    assert.deepEqual(
      calls.map((call) => call.path.id),
      ["s2"],
    );
  });

  it("keeps one session's reminder budget away from its sibling", async () => {
    const { plugin, calls } = await buildTestPlugin(1);
    await bindAgent(plugin, "s1");
    await bindAgent(plugin, "s2");

    await idle(plugin, "s1");
    await idle(plugin, "s1");
    assert.equal(calls.length, 1, "s1's allowance is spent");

    await idle(plugin, "s2");
    assert.deepEqual(
      calls.map((call) => call.path.id),
      ["s1", "s2"],
    );
  });
});

describe("session lifetime — deletion", () => {
  it("stops only the deleted session", async () => {
    const { plugin, calls } = await buildTestPlugin();
    await bindAgent(plugin, "s1");
    await bindAgent(plugin, "s2");

    await deleted(plugin, "s1");
    await idle(plugin, "s2");

    assert.deepEqual(
      calls.map((call) => call.path.id),
      ["s2"],
    );
    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), undefined);
    assert.equal(openCodeProcessState().sessionAgents.resolve("s2"), "dolphin");
  });

  it("does not rebuild a deleted session from a late event", async () => {
    const { plugin, calls } = await buildTestPlugin();
    await bindAgent(plugin, "s1");
    await deleted(plugin, "s1");

    await plugin.event({
      event: {
        type: "message.updated",
        properties: { info: { agent: "dolphin", sessionID: "s1" } },
      },
    });
    await idle(plugin, "s1");

    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), undefined);
    assert.equal(calls.length, 0);
  });

  it("cleans the process-level records of a session it never observed", async () => {
    const { plugin, runtime } = await buildTestPlugin();
    openCodeProcessState().sessionAgents.bind("ghost", "dolphin");
    runtime.setModelLimit(permitFor("ghost"), 1000, "model");

    await deleted(plugin, "ghost");

    assert.equal(
      openCodeProcessState().sessionAgents.resolve("ghost"),
      undefined,
    );
    assert.equal(runtime.modelLimit("ghost"), undefined);
  });
});

describe("session lifetime — plugin dispose", () => {
  it("is exposed as the host's dispose hook", async () => {
    const { plugin } = await buildTestPlugin();

    assert.equal(typeof plugin.dispose, "function");
    await plugin.dispose();
  });

  it("stops every session and leaves nothing to rebuild", async () => {
    const { plugin, calls } = await buildTestPlugin();
    await bindAgent(plugin, "s1");
    await bindAgent(plugin, "s2");

    await plugin.dispose();

    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), "dolphin");
    assert.equal(openCodeProcessState().sessionAgents.resolve("s2"), "dolphin");
    await idle(plugin, "s1");
    await plugin.event({
      event: {
        type: "message.updated",
        properties: { info: { agent: "dolphin", sessionID: "s1" } },
      },
    });
    assert.equal(calls.length, 0, "a disposed session must not wake");
    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), "dolphin");
  });

  it("keeps the persisted context of a disposed session", async () => {
    const { plugin, runtime } = await buildTestPlugin();
    await bindAgent(plugin, "s1");
    runtime.setModelLimit(permitFor("s1"), 1000, "model");

    await plugin.dispose();

    assert.equal(runtime.modelLimit("s1"), undefined);
    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), "dolphin");
  });

  it("cleans up a resident plugin with no profile", async () => {
    const plugin = (await buildPlugin({ client: {} }, {})) as Record<
      string,
      any
    >;

    assert.equal(typeof plugin.dispose, "function");
    await plugin.dispose();
  });
});

describe("session lifetime — system transform", () => {
  it("captures the model limit of a live session", async () => {
    const { plugin, runtime } = await buildTestPlugin();

    await plugin["experimental.chat.system.transform"](
      {
        sessionID: "s1",
        model: { id: "model", limit: { context: 1000, output: 100 } },
      },
      { system: [] },
    );

    assert.deepEqual(runtime.modelLimit("s1"), {
      context: 1000,
      modelId: "model",
    });
  });
});
