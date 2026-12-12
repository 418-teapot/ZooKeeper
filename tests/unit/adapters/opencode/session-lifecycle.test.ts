import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "../../../../src/adapters/opencode/process.js";
import type { OpenCodeStartPublication } from "../../../../src/adapters/opencode/publisher.js";
import type { SessionMessageInfo } from "../../../../src/adapters/opencode/types.js";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../../../src/core/context/runtime.js";
import { buildPlugin } from "../../../../src/opencode.js";
import { _resetForTesting } from "../../../../src/utils/logger.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { createFakeOpenCodeContext } from "../../../testkits/opencode-v2.js";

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
  {
    schema: 2,
    op: "init",
    phases: [
      {
        name: "Default",
        tasks: [
          { content: "Wire source", status: "in_progress" },
          { content: "Update tests", status: "pending" },
        ],
      },
    ],
  },
];

const WORKED_TURN: SessionMessageInfo[] = [
  {
    id: "u1" as never,
    type: "user",
    text: "Implement the change.",
    time: { created: 1 },
  },
  {
    id: "a1" as never,
    type: "assistant",
    agent: "dolphin" as never,
    model: { providerID: "anthropic", id: "claude-sonnet-4" } as never,
    time: { created: 2 },
    content: [
      {
        type: "tool",
        id: "t1" as never,
        name: "write",
        state: {
          status: "completed",
          input: {},
          content: [{ type: "text", text: "ok" }],
        },
        time: { created: 2, ran: 2, completed: 3 },
      },
      { type: "text", text: "Implemented the change." },
    ],
  },
];

interface PromptCall {
  sessionID: string;
  id?: string | null;
  text: string;
  delivery?: "steer" | "queue" | null;
  metadata?: Record<string, unknown>;
}

async function buildTestPlugin(maxWakes = 3): Promise<{
  plugin: OpenCodeStartPublication;
  fake: ReturnType<typeof createFakeOpenCodeContext>;
  calls: PromptCall[];
  runtime: ContextRuntime;
}> {
  const calls: PromptCall[] = [];
  const runtime = createContextRuntime();
  const fake = createFakeOpenCodeContext({
    agents: { dolphin: { mode: "primary" } },
    models: [
      {
        id: "model",
        providerID: "anthropic",
        limit: { context: 1000 },
      },
    ],
    storage: {
      get: async (key) => (key.startsWith("todo/") ? ACTIVE_TODOS : undefined),
    },
    session: {
      context: async () => WORKED_TURN,
      prompt: async (input) => {
        calls.push(input);
        return {};
      },
    },
  });
  const plugin = await buildPlugin(
    fake.ctx,
    { continuation: { max_wakes: maxWakes } },
    RAW_AGENTS,
    { contextRuntime: runtime },
  );
  return { plugin, fake, calls, runtime };
}

async function bindAgent(
  fake: ReturnType<typeof createFakeOpenCodeContext>,
  sessionID: string,
  agent = "dolphin",
): Promise<void> {
  await fake.emitEvent({
    type: "session.agent.selected",
    data: { sessionID, agent },
  });
}

async function idle(
  fake: ReturnType<typeof createFakeOpenCodeContext>,
  sessionID: string,
): Promise<void> {
  await fake.emitEvent({
    type: "session.execution.succeeded",
    data: { sessionID },
  });
  await new Promise((r) => setTimeout(r, 15));
}

async function deleted(
  fake: ReturnType<typeof createFakeOpenCodeContext>,
  sessionID: string,
): Promise<void> {
  await fake.emitEvent({
    type: "session.deleted",
    data: { sessionID },
  });
}

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
});

describe("session lifetime — first observation", () => {
  it("wakes a session whose first event was not session.created", async () => {
    const { plugin, fake, calls } = await buildTestPlugin();
    try {
      await bindAgent(fake, "s1");
      await idle(fake, "s1");

      assert.equal(calls.length, 1);
      assert.equal(calls[0].sessionID, "s1");
    } finally {
      await plugin.dispose();
    }
  });

  it("creates nothing for an event without a session id", async () => {
    const { plugin, fake, calls } = await buildTestPlugin();
    try {
      await fake.emitEvent({
        type: "session.agent.selected",
        data: { agent: "x" },
      });
      await fake.emitEvent({ type: "session.execution.started", data: {} });
      await fake.emitEvent({ type: "session.execution.succeeded", data: {} });
      await fake.emitEvent({
        type: "session.execution.interrupted",
        data: {},
      });

      assert.equal(calls.length, 0);
      assert.equal(openCodeProcessState().sessionAgents.resolve(""), undefined);
    } finally {
      await plugin.dispose();
    }
  });
});

describe("session lifetime — per-session state", () => {
  it("keeps one session's abort away from its sibling", async () => {
    const { plugin, fake, calls } = await buildTestPlugin();
    try {
      await bindAgent(fake, "s1");
      await bindAgent(fake, "s2");

      await fake.emitEvent({
        type: "session.execution.interrupted",
        data: { sessionID: "s1", reason: "user" },
      });
      await idle(fake, "s2");

      assert.deepEqual(
        calls.map((call) => call.sessionID),
        ["s2"],
      );
    } finally {
      await plugin.dispose();
    }
  });

  it("keeps one session's reminder budget away from its sibling", async () => {
    const { plugin, fake, calls } = await buildTestPlugin(1);
    try {
      await bindAgent(fake, "s1");
      await bindAgent(fake, "s2");

      await idle(fake, "s1");
      await idle(fake, "s1");
      assert.equal(calls.length, 1, "s1's allowance is spent");

      await idle(fake, "s2");
      assert.deepEqual(
        calls.map((call) => call.sessionID),
        ["s1", "s2"],
      );
    } finally {
      await plugin.dispose();
    }
  });
});

describe("session lifetime — deletion", () => {
  it("stops only the deleted session", async () => {
    const { plugin, fake, calls } = await buildTestPlugin();
    try {
      await bindAgent(fake, "s1");
      await bindAgent(fake, "s2");

      await deleted(fake, "s1");
      await idle(fake, "s2");

      assert.deepEqual(
        calls.map((call) => call.sessionID),
        ["s2"],
      );
      assert.equal(
        openCodeProcessState().sessionAgents.resolve("s1"),
        undefined,
      );
      assert.equal(
        openCodeProcessState().sessionAgents.resolve("s2"),
        "dolphin",
      );
    } finally {
      await plugin.dispose();
    }
  });

  it("does not rebuild a deleted session from a late event", async () => {
    const { plugin, fake, calls } = await buildTestPlugin();
    try {
      await bindAgent(fake, "s1");
      await deleted(fake, "s1");

      await bindAgent(fake, "s1");
      await idle(fake, "s1");

      assert.equal(
        openCodeProcessState().sessionAgents.resolve("s1"),
        undefined,
      );
      assert.equal(calls.length, 0);
    } finally {
      await plugin.dispose();
    }
  });

  it("cleans the process-level records of a session it never observed", async () => {
    const { plugin, fake, runtime } = await buildTestPlugin();
    try {
      openCodeProcessState().sessionAgents.bind("ghost", "dolphin");
      runtime.setModelLimit(permitFor("ghost"), 1000, "model");

      await deleted(fake, "ghost");

      assert.equal(
        openCodeProcessState().sessionAgents.resolve("ghost"),
        undefined,
      );
      assert.equal(runtime.modelLimit("ghost"), undefined);
    } finally {
      await plugin.dispose();
    }
  });
});

describe("session lifetime — plugin dispose", () => {
  it("is exposed as the host's dispose and cleanup handle", async () => {
    const { plugin } = await buildTestPlugin();

    assert.equal(typeof plugin.dispose, "function");
    assert.equal(typeof plugin.cleanup, "function");
    await plugin.dispose();
  });

  it("stops every session and aborts the event loop", async () => {
    const { plugin, fake, calls } = await buildTestPlugin();
    await bindAgent(fake, "s1");
    await bindAgent(fake, "s2");

    await plugin.dispose();

    assert.equal(fake.isEventAborted(), true);
    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), "dolphin");
    assert.equal(openCodeProcessState().sessionAgents.resolve("s2"), "dolphin");
    await fake.emitEvent({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    });
    assert.equal(calls.length, 0, "a disposed session must not wake");
  });

  it("keeps the persisted context of a disposed session", async () => {
    const { plugin, fake, runtime } = await buildTestPlugin();
    await bindAgent(fake, "s1");
    runtime.setModelLimit(permitFor("s1"), 1000, "model");

    await plugin.dispose();

    assert.equal(runtime.modelLimit("s1"), undefined);
    assert.equal(openCodeProcessState().sessionAgents.resolve("s1"), "dolphin");
  });

  it("cleans up a resident plugin with no profile", async () => {
    const fake = createFakeOpenCodeContext();
    const plugin = await buildPlugin(fake.ctx, {});

    assert.equal(typeof plugin.dispose, "function");
    await plugin.dispose();
    assert.equal(fake.isEventAborted(), true);
  });
});

describe("session lifetime — context hook", () => {
  it("captures the model limit of a live session", async () => {
    const { plugin, fake, runtime } = await buildTestPlugin();
    try {
      const contextHook = fake.getContextHook();
      assert.ok(contextHook);

      await contextHook({
        sessionID: "s1" as never,
        agent: "dolphin" as never,
        model: { providerID: "anthropic" as never, id: "model" as never },
        system: [],
        options: {},
        tools: {},
        messages: [],
      });

      assert.deepEqual(runtime.modelLimit("s1"), {
        context: 1000,
        modelId: "model",
      });
    } finally {
      await plugin.dispose();
    }
  });
});
