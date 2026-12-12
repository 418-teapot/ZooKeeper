import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  _resetOpenCodeProcessStateForTesting,
  openCodeProcessState,
} from "../../../../src/adapters/opencode/process.js";
import {
  createOpenCodeRuntime,
  type OpenCodePluginContext,
} from "../../../../src/adapters/opencode/publisher.js";
import { createConfigScope } from "../../../../src/core/config-snapshot.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import { MAIN_ORIGIN, startRuntime } from "../../../../src/core/runtime.js";
import { buildPlugin } from "../../../../src/opencode.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
  log,
} from "../../../../src/utils/logger.js";
import { POLY_RAW, POLY_RUNTIME } from "../../../testkits/config.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { createFakeOpenCodeContext } from "../../../testkits/opencode-v2.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
});

function polyFake(
  overrides?: Parameters<typeof createOpenCodeRuntime>[0]["overrides"],
  ctxPatch?: Partial<OpenCodePluginContext>,
) {
  const fake = createFakeOpenCodeContext({
    agents: { dolphin: { mode: "primary" } },
  });
  const pluginInput: OpenCodePluginContext = {
    ...fake.ctx,
    ...ctxPatch,
  };
  const owner = createOpenCodeRuntime({
    process: openCodeProcessState(),
    scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
    pluginInput,
    ...(overrides === undefined ? {} : { overrides }),
  });
  return { fake, owner };
}

describe("createOpenCodeRuntime — prepare", () => {
  const PUBLICATION_KEYS = ["cleanup", "dispose"];

  it("delivers V2 cleanup/dispose handles and registers transforms, hooks, RPC, and events", async () => {
    const { fake, owner } = polyFake();
    const publication = await owner.publisher.publish(
      await owner.publisher.prepare(),
    );
    try {
      assert.deepEqual(Object.keys(publication).sort(), PUBLICATION_KEYS);
      assert.equal(fake.getDefaultAgent(), "dolphin");
      assert.ok(typeof fake.agents.get("dolphin")?.system === "string");
      assert.ok(fake.tools.has("compress"));
      assert.ok(fake.tools.has("decompress"));
      assert.ok(fake.getContextHook());
      assert.ok(fake.getRpcHandlers());
      assert.equal(fake.isEventSubscribed(), true);
    } finally {
      await publication.dispose();
    }

    const fakeEntry = createFakeOpenCodeContext({
      agents: { dolphin: { mode: "primary" } },
    });
    const entryPub = await buildPlugin(fakeEntry.ctx, POLY_RUNTIME, POLY_RAW);
    try {
      assert.deepEqual(Object.keys(entryPub).sort(), PUBLICATION_KEYS);
    } finally {
      await entryPub.cleanup();
    }
  });

  it("stops event stream and disposes registrations on cleanup", async () => {
    const { fake, owner } = polyFake();
    const prepared = await owner.publisher.prepare();

    await prepared.cleanup();
    assert.equal(fake.isEventAborted(), true);
    assert.ok(fake.events.includes("abort:event-stream"));
    assert.ok(fake.events.includes("dispose:rpc"));
    assert.ok(fake.events.includes("dispose:agent-transform"));
    assert.ok(fake.events.includes("dispose:tool-transform"));
  });

  it("fails before starting event loop when registration throws", async () => {
    const { fake, owner } = polyFake(undefined, {
      rpc: {
        register: async () => {
          throw new Error("rpc registration failed");
        },
      },
    });

    await assert.rejects(owner.publisher.prepare(), /rpc registration failed/);
    assert.equal(fake.isEventSubscribed(), false);
  });

  it("reads getSessionState without allocating a session scope for unknown sessionIDs", async () => {
    let getCalls = 0;
    const releasedSessions: string[] = [];
    const contextRuntime = createContextRuntime();
    const origRelease = contextRuntime.release.bind(contextRuntime);
    contextRuntime.release = (sessionID: string) => {
      releasedSessions.push(sessionID);
      origRelease(sessionID);
    };

    const procState = openCodeProcessState();
    procState.sessionAgents.bind("ses-cached", "beaver");
    const fake = createFakeOpenCodeContext({
      agents: { dolphin: { mode: "primary" } },
      session: {
        get: async () => {
          getCalls += 1;
          return { agent: "dolphin" };
        },
      },
    });
    const owner = createOpenCodeRuntime({
      process: procState,
      scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
      pluginInput: fake.ctx,
      overrides: { contextRuntime },
    });
    const pub = await owner.publisher.publish(await owner.publisher.prepare());
    try {
      const handlers = fake.getRpcHandlers();
      assert.ok(handlers);
      const rpcCtx = {
        signal: new AbortController().signal,
        error: (() => {}) as any,
      };

      const unknownState = await handlers.getSessionState(
        { sessionID: "ses-unknown" },
        rpcCtx,
      );
      assert.deepEqual(unknownState, {
        sessionID: "ses-unknown",
        mode: "poly",
        foldedCount: 0,
        releasedCount: 0,
        subagents: [],
        todos: [],
      });
      assert.equal(getCalls, 0);

      // Verify querying ses-unknown did not cache an empty entry in memory:
      // persisting a snapshot later is visible without invalidation.
      const sampleTodos = [
        {
          name: "Phase 1",
          tasks: [{ content: "Persisted task", status: "in_progress" }],
        },
      ];
      fake.storageMap.set("todo/ses-persisted", {
        op: "init",
        phases: sampleTodos,
      });
      const persistedState = await handlers.getSessionState(
        { sessionID: "ses-persisted" },
        rpcCtx,
      );
      assert.deepEqual(persistedState, {
        sessionID: "ses-persisted",
        mode: "poly",
        foldedCount: 0,
        releasedCount: 0,
        subagents: [],
        todos: sampleTodos,
      });
      assert.equal(getCalls, 0);

      fake.storageMap.set("todo/ses-unknown", {
        op: "init",
        phases: sampleTodos,
      });
      const unknownAfterPersist = await handlers.getSessionState(
        { sessionID: "ses-unknown" },
        rpcCtx,
      );
      assert.deepEqual(
        (unknownAfterPersist as { todos: unknown }).todos,
        sampleTodos,
      );
      assert.equal(getCalls, 0);

      const cachedState = await handlers.getSessionState(
        { sessionID: "ses-cached" },
        rpcCtx,
      );
      assert.deepEqual(cachedState, {
        sessionID: "ses-cached",
        mode: "poly",
        agent: "beaver",
        foldedCount: 0,
        releasedCount: 0,
        subagents: [],
        todos: [],
      });
      assert.equal(getCalls, 0);

      // Start one real session via context hook and fold a block
      const contextHook = fake.getContextHook();
      assert.ok(contextHook);
      await contextHook({
        sessionID: "ses-live" as never,
        agent: "dolphin" as never,
        model: {
          providerID: "anthropic" as never,
          id: "claude-sonnet" as never,
        },
        system: [],
        options: {},
        tools: {},
        messages: [],
      });
      await contextRuntime.commit(permitFor("ses-live"), (state) => {
        state.blocks.set(1, {
          start: 0,
          end: 2,
          summary: "folded",
          spanHash: "abcd1234",
          status: "active",
          compressedTokens: 100,
          summaryTokens: 20,
          createdAt: 1000,
        });
      });

      const liveState = await handlers.getSessionState(
        { sessionID: "ses-live" },
        rpcCtx,
      );
      assert.deepEqual(liveState, {
        sessionID: "ses-live",
        mode: "poly",
        agent: "dolphin",
        foldedCount: 1,
        releasedCount: 0,
        subagents: [],
        todos: [],
      });
    } finally {
      await pub.dispose();
    }

    assert.deepEqual(releasedSessions, ["ses-live"]);
  });

  it("populates assistant usage cache from session.step.ended for context-pruning and clears on session.deleted", async () => {
    let contextFetchCount = 0;
    const contextRuntime = createContextRuntime();
    const fake = createFakeOpenCodeContext({
      agents: { dolphin: { mode: "primary" } },
      models: [
        {
          id: "claude-sonnet-4-5",
          providerID: "anthropic",
          limit: { context: 100_000 },
        },
      ],
      session: {
        context: async () => {
          contextFetchCount += 1;
          return [];
        },
      },
    });
    const runtimeConfig = {
      context: {
        ...(POLY_RUNTIME.context as Record<string, unknown>),
        active_messages: 1,
        active_tokens: 10,
        released_percent: 5,
        compress: {
          threshold_tokens: 50,
          max_ranges: 8,
        },
        nudge: {
          min_context: "50%",
          min_context_cap: 100_000,
          max_context: "75%",
          max_context_cap: 100_000,
          growth_context: "20%",
          growth_context_cap: 100_000,
        },
      },
    };
    const rawConfig = {
      mode: "poly",
      profile: {
        agents: ["dolphin"],
        hooks: ["context-pruning"],
        tools: ["compress", "decompress"],
      },
      agents: { dolphin: { mode: "primary" } },
    };

    const pub = await buildPlugin(fake.ctx, runtimeConfig, rawConfig, {
      contextRuntime,
    });
    try {
      await fake.emitEvent({
        type: "session.created",
        data: { sessionID: "ses-step", agent: "dolphin" },
      });
      await fake.emitEvent({
        type: "session.step.ended",
        data: {
          sessionID: "ses-step",
          assistantMessageID: "a-step-1",
          finish: "stop",
          cost: 0,
          tokens: {
            input: 55_000,
            output: 5_000,
            reasoning: 0,
            cache: { read: 10_000, write: 0 },
          },
        },
      });

      await contextRuntime.commit(permitFor("ses-step"), (state) => {
        state.nudges = { lastNudgeTokens: 45_000 };
        state.marks.set("call-1", {
          anchorOrdinal: 2,
          regionIndex: 0,
          content: "large output".repeat(40),
          contentTokens: 4_000,
          effective: false,
          markedAt: 1000,
        });
      });

      const contextHook = fake.getContextHook();
      assert.ok(contextHook);
      const event: Parameters<NonNullable<typeof contextHook>>[0] = {
        sessionID: "ses-step" as never,
        agent: "dolphin" as never,
        model: {
          providerID: "anthropic" as never,
          id: "claude-sonnet-4-5" as never,
        },
        system: [],
        options: {},
        tools: {},
        messages: [
          { role: "user", content: [{ type: "text", text: "Go" }] } as any,
          {
            id: "a-step-1",
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Detailed analysis of module state and execution trace. ".repeat(
                  10,
                ),
              },
            ],
          } as any,
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                id: "call-1",
                name: "read",
                result: { type: "text", value: "large output".repeat(40) },
              },
            ],
          } as any,
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "Next question with enough characters to fill the active token window.",
              },
            ],
          } as any,
        ],
      };

      await contextHook(event);

      assert.equal(contextFetchCount, 0);
      assert.ok(
        event.messages.some((m) => (m as { id?: string }).id === "zoo-nudge"),
      );
      assert.equal(
        contextRuntime.read(
          permitFor("ses-step"),
          (s) => s.marks.get("call-1")?.effective,
        ),
        true,
      );

      // session.deleted clears cached tokens; subsequent contextHook falls back to session.context
      await fake.emitEvent({
        type: "session.deleted",
        data: { sessionID: "ses-step" },
      });
      await contextHook({
        ...event,
        messages: [
          {
            id: "a-step-1",
            role: "assistant",
            content: [{ type: "text", text: "Analyzed" }],
          } as any,
        ],
      });
      // Since session was deleted, runSession returns undefined before contextHook runs transform,
      // so contextFetchCount stays 0 and deleted session stays clean.
      assert.equal(contextFetchCount, 0);
    } finally {
      await pub.dispose();
    }
  });
});

describe("createOpenCodeRuntime — the runtime owner", () => {
  it("hands the publication the runtime's own close handle", async () => {
    const { owner } = polyFake();

    const handle = await startRuntime({
      scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
      origin: MAIN_ORIGIN,
      createRuntime: () => owner,
    });

    assert.deepEqual(handle.origin, { kind: "main" });
    assert.deepEqual(await handle.publication.dispose(), { errors: [] });
    assert.deepEqual(await handle.stop(), { errors: [] });
    assert.deepEqual(await handle.stop(), { errors: [] }, "the close repeats");
  });

  it("closes the runtime when prepare fails", async () => {
    const { owner } = polyFake(undefined, {
      rpc: {
        register: async () => {
          throw new Error("rpc registration failed");
        },
      },
    });

    await assert.rejects(
      startRuntime({
        scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      }),
      /rpc registration failed/,
    );

    await assert.rejects(owner.publisher.prepare(), /已停止/);
  });

  it("flushes cleanup_failed warnings and buffered logs on dispose", async () => {
    const logDir = makeTmpDir("zoo-opencode-dispose-log");
    try {
      initLogger("opencode", { logDir });
      const contextRuntime = createContextRuntime();
      contextRuntime.release = () => {
        throw new Error("release boom");
      };
      const { fake, owner } = polyFake({ contextRuntime });
      const handle = await startRuntime({
        scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      });

      const contextHook = fake.getContextHook();
      assert.ok(contextHook);
      await contextHook({
        sessionID: "s1" as never,
        agent: "dolphin" as never,
        model: {
          providerID: "anthropic" as never,
          id: "claude-sonnet" as never,
        },
        system: [],
        options: {},
        tools: {},
        messages: [],
      });
      log.warn({ hook: "config", event: "early_warn" });

      const report = await handle.publication.dispose();

      assert.equal(report.errors.length, 1);
      assert.equal(_getBufferForTesting().length, 0);
      const shardPath = path.join(logDir, "opencode-s1.log");
      assert.ok(fs.existsSync(shardPath), "session shard must be flushed");
      const entries = fs
        .readFileSync(shardPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(entries.some((entry) => entry.event === "early_warn"));
      assert.ok(
        entries.some(
          (entry) =>
            entry.event === "cleanup_failed" &&
            entry.sessionId === "s1" &&
            entry.service === "sessionResources",
        ),
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("flushes sessionless buffered logs to opencode.log when dispose runs without a session", async () => {
    const logDir = makeTmpDir("zoo-opencode-dispose-host-log");
    try {
      initLogger("opencode", { logDir });
      const { owner } = polyFake();
      const handle = await startRuntime({
        scope: createConfigScope(POLY_RUNTIME, POLY_RAW),
        origin: MAIN_ORIGIN,
        createRuntime: () => owner,
      });
      log.warn({ hook: "config", event: "startup_warn" });

      await handle.publication.dispose();

      assert.equal(_getBufferForTesting().length, 0);
      const hostPath = path.join(logDir, "opencode.log");
      assert.ok(fs.existsSync(hostPath), "host fallback log must be flushed");
      const entries = fs
        .readFileSync(hostPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ["plugin_init", "startup_warn"],
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
