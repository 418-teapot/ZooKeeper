import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { _resetOpenCodeProcessStateForTesting } from "../../src/adapters/opencode/process.js";
import { buildPlugin } from "../../src/opencode.js";
import { _resetForTesting } from "../../src/utils/logger.js";
import { createFakeOpenCodeContext } from "../testkits/opencode-v2.js";
import { cleanupPlanDir, writePlanFile } from "../testkits/plans.js";
import { makeTmpDir } from "../testkits/tmp.js";

afterEach(() => {
  _resetOpenCodeProcessStateForTesting();
  _resetForTesting();
});

describe("plugin wiring", () => {
  const POLY_RAW = {
    mode: "poly",
    profile: {
      agents: ["dolphin"],
      skills: [],
      hooks: [
        "subagent-prompt",
        "subagent-delegation",
        "direct-work-nudge",
        "post-subagent-nudge",
        "json-error-nudge",
        "context-pruning",
        "reply-strip",
      ],
      tools: [],
      commands: ["go"],
    },
    agents: { dolphin: { mode: "primary" } },
  };

  it("registers all profile-driven transforms and hooks when the poly profile is active", async () => {
    const registered: string[] = [];
    const fake = createFakeOpenCodeContext({
      agents: { dolphin: { mode: "primary" } },
      onAgentTransform: () => registered.push("agent:transform"),
      onToolTransform: () => registered.push("tool:transform"),
      onCommandTransform: () => registered.push("command:transform"),
      onHookRegister: (name) => registered.push(name),
    });
    const plugin = await buildPlugin(fake.ctx, {}, POLY_RAW);
    try {
      assert.equal(typeof plugin.cleanup, "function");
      assert.equal(typeof plugin.dispose, "function");
      for (const expected of [
        "agent:transform",
        "tool:transform",
        "command:transform",
        "session:context",
        "tool:execute.before",
        "tool:execute.after",
      ]) {
        assert.ok(
          registered.includes(expected),
          `expected "${expected}" to be registered`,
        );
      }
      assert.ok(fake.commands.has("go"));
      assert.ok(fake.getRpcHandlers());
      assert.equal(fake.isEventSubscribed(), true);
    } finally {
      await plugin.cleanup();
    }
  });

  it("registers only resident context, RPC, and event loop when the profile is null", async () => {
    const registered: string[] = [];
    const fake = createFakeOpenCodeContext({
      onAgentTransform: () => registered.push("agent:transform"),
      onSkillTransform: () => registered.push("skill:transform"),
      onToolTransform: () => registered.push("tool:transform"),
      onCommandTransform: () => registered.push("command:transform"),
      onHookRegister: (name) => registered.push(name),
    });
    const plugin = await buildPlugin(fake.ctx, {});
    try {
      assert.deepEqual(registered, ["session:context"]);
      assert.equal(fake.getBeforeExecuteHook(), undefined);
      assert.equal(fake.getAfterExecuteHook(), undefined);
      assert.equal(fake.commands.size, 0);
      assert.equal(fake.tools.size, 0);
      assert.ok(fake.getRpcHandlers());
      assert.equal(fake.isEventSubscribed(), true);
    } finally {
      await plugin.cleanup();
    }
  });
});

describe("plugin wiring — /go handoff executor", () => {
  function planWorkspace(): string {
    const dir = makeTmpDir("zoo-go-handoff");
    writePlanFile(
      dir,
      "demo-plan.md",
      { status: "planning-done", slug: "demo-plan" },
      "body",
    );
    return dir;
  }

  async function runGo(
    fake: ReturnType<typeof createFakeOpenCodeContext>,
    sessionID: string,
  ): Promise<void> {
    const cmd = fake.commands.get("go");
    assert.ok(cmd);
    await cmd.execute({
      sessionID: sessionID as never,
      prompt: { text: "" },
      delivery: "queue",
    });
  }

  it("creates the executor session under the selection's orchestrator", async () => {
    const dir = planWorkspace();
    const created: string[] = [];
    try {
      const fake = createFakeOpenCodeContext({
        directory: dir,
        agents: {
          dolphin: { mode: "primary" },
          mola: { mode: "primary" },
        },
        session: {
          create: async (input) => {
            if (input.agent) created.push(input.agent);
            return { id: "ses-exec" };
          },
        },
      });
      const plugin = await buildPlugin(
        fake.ctx,
        {},
        {
          mode: "poly",
          profile: {
            agents: ["mola", "dolphin"],
            skills: [],
            hooks: [],
            tools: [],
            commands: ["go"],
          },
          agents: {
            dolphin: { mode: "primary" },
            mola: { mode: "primary" },
          },
        },
      );
      try {
        await runGo(fake, "ses-parent");
        assert.deepEqual(created, ["dolphin"]);
      } finally {
        await plugin.cleanup();
      }
    } finally {
      cleanupPlanDir(dir);
    }
  });

  it("carries the selection's orchestrator through create, delivery, confirmation, and RPC focus", async () => {
    const dir = planWorkspace();
    const recorded: {
      created: string[];
      delivered: Array<{ sessionID: string; text: string }>;
    } = { created: [], delivered: [] };
    try {
      const fake = createFakeOpenCodeContext({
        directory: dir,
        agents: { dolphin: { mode: "primary" } },
        session: {
          create: async (input) => {
            if (input.agent) recorded.created.push(input.agent);
            return { id: "ses-exec" };
          },
          prompt: async (input) => {
            recorded.delivered.push({
              sessionID: input.sessionID,
              text: input.text,
            });
            return {};
          },
        },
      });
      const plugin = await buildPlugin(
        fake.ctx,
        {},
        {
          mode: "poly",
          profile: {
            agents: ["dolphin"],
            skills: [],
            hooks: [],
            tools: [],
            commands: ["go"],
          },
          agents: { dolphin: { mode: "primary" } },
        },
      );
      try {
        await runGo(fake, "ses-parent");

        assert.deepEqual(recorded.created, ["dolphin"]);
        assert.equal(recorded.delivered.length, 1);
        assert.equal(recorded.delivered[0]?.sessionID, "ses-exec");
        assert.deepEqual(fake.rpcEvents, [
          { name: "selectSession", payload: { sessionID: "ses-exec" } },
          {
            name: "toast",
            payload: {
              message: "Plan handed off to dolphin.",
              variant: "info",
              sessionID: "ses-exec",
            },
          },
        ]);
      } finally {
        await plugin.cleanup();
      }
    } finally {
      cleanupPlanDir(dir);
    }
  });

  it("keeps the plugin inert when the profile cannot provide the orchestrator", async () => {
    const dir = planWorkspace();
    const created: string[] = [];
    try {
      const fake = createFakeOpenCodeContext({
        directory: dir,
        agents: { beaver: { mode: "subagent" } },
        session: {
          create: async (input) => {
            if (input.agent) created.push(input.agent);
            return { id: "ses-exec" };
          },
        },
      });
      const plugin = await buildPlugin(
        fake.ctx,
        {},
        {
          mode: "poly",
          profile: {
            agents: ["beaver"],
            skills: [],
            hooks: [],
            tools: [],
            commands: ["go"],
          },
          agents: { beaver: { mode: "subagent" } },
        },
      );
      try {
        assert.equal(fake.commands.has("go"), false);
        assert.equal(fake.getDefaultAgent(), undefined);
        assert.ok(fake.getContextHook());
        assert.equal(fake.isEventSubscribed(), true);
        assert.deepEqual(created, []);
      } finally {
        await plugin.cleanup();
      }
    } finally {
      cleanupPlanDir(dir);
    }
  });
});
