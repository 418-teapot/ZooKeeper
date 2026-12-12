import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { _resetOpenCodeProcessStateForTesting } from "../../../../src/adapters/opencode/process.js";
import type { ZooRpc } from "../../../../src/adapters/opencode/rpc.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import { createStateStore } from "../../../../src/core/context/store.js";
import plugin, {
  buildPlugin,
  setupOpenCodePlugin,
} from "../../../../src/opencode.js";
import { _resetForTesting } from "../../../../src/utils/logger.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function createFakeV2Context(dir: string) {
  const events: string[] = [];
  let rpcHandlers: RpcHandlers<typeof ZooRpc> | undefined;
  let contextHook: ((input: any) => Promise<void> | void) | undefined;
  let eventAborted = false;
  let storageFlushPending: (() => void) | undefined;

  const ctx = {
    location: { directory: dir },
    storage: {
      get: async () => undefined,
      set: async () => {
        await new Promise<void>((resolve) => {
          storageFlushPending = resolve;
        });
      },
      remove: async () => {},
      scan: async () => ({ items: [], next: undefined }),
    },
    session: {
      get: async () => ({ id: "ses-1", agent: "dolphin" }),
      context: async () => [],
      create: async () => ({ id: "ses-new" }),
      prompt: async () => ({}),
      synthetic: async () => ({}),
      hook: (name: string, cb: unknown) => {
        if (name === "context") {
          contextHook = cb as typeof contextHook;
        }
        return Promise.resolve({
          dispose: async () => {
            events.push("dispose:hook");
          },
        });
      },
    },
    agent: {
      transform: (cb: (editor: any) => void) => {
        cb({
          list: () => [],
          get: () => undefined,
          default: () => {},
          update: () => {},
          remove: () => {},
        });
        return Promise.resolve({
          dispose: async () => {
            events.push("dispose:agent-transform");
          },
        });
      },
    },
    skill: {
      transform: () =>
        Promise.resolve({
          dispose: async () => {
            events.push("dispose:skill-transform");
          },
        }),
    },
    tool: {
      transform: () =>
        Promise.resolve({
          dispose: async () => {
            events.push("dispose:tool-transform");
          },
        }),
      hook: () =>
        Promise.resolve({
          dispose: async () => {
            events.push("dispose:tool-hook");
          },
        }),
    },
    command: {
      transform: () =>
        Promise.resolve({
          dispose: async () => {
            events.push("dispose:command-transform");
          },
        }),
    },
    model: {
      list: async () => ({ data: [] }),
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal }) => {
        const signal = opts?.signal;
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              eventAborted = true;
              events.push("abort:event-stream");
            },
            { once: true },
          );
        }
        return {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise((resolve) => {
                if (signal?.aborted) {
                  resolve({ value: undefined, done: true });
                  return;
                }
                signal?.addEventListener(
                  "abort",
                  () => resolve({ value: undefined, done: true }),
                  { once: true },
                );
              }),
          }),
        };
      },
    },
    rpc: {
      register: async (
        _def: typeof ZooRpc,
        handlers: RpcHandlers<typeof ZooRpc>,
      ) => {
        rpcHandlers = handlers;
        return {
          events: { emit: async () => {} },
          dispose: async () => {
            events.push("dispose:rpc");
          },
        };
      },
    },
  };

  return {
    ctx,
    events,
    getContextHook: () => contextHook,
    getRpcHandlers: () => rpcHandlers,
    isEventAborted: () => eventAborted,
    resolveStorageWrite: () => storageFlushPending?.(),
  };
}

let tmpDir: string;

beforeEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
  tmpDir = makeTmpDir("zoo-v2-setup-test");
});

afterEach(() => {
  _resetForTesting();
  _resetOpenCodeProcessStateForTesting();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("OpenCode V2 plugin entry", () => {
  it("exports Plugin.define({ id: 'zookeeper', setup: setupOpenCodePlugin })", () => {
    assert.equal(plugin.id, "zookeeper");
    assert.equal(plugin.setup, setupOpenCodePlugin);
  });

  it("registers ZooRpc getSessionState and runs cleanup in V2 order", async () => {
    const fake = createFakeV2Context(tmpDir);
    const contextRuntime = createContextRuntime(createStateStore(tmpDir));

    const pub = await buildPlugin(
      fake.ctx as any,
      {},
      {
        mode: "general",
        profile: {
          agents: ["dolphin"],
          skills: [],
          hooks: [],
          tools: ["todo"],
          commands: [],
        },
        agents: { dolphin: { mode: "primary" } },
      },
      { contextRuntime, skillsDir: tmpDir },
    );

    assert.equal(typeof pub.cleanup, "function");

    const handlers = fake.getRpcHandlers();
    assert.ok(handlers);
    const contextHook = fake.getContextHook();
    assert.ok(contextHook);
    await contextHook({
      sessionID: "ses-1",
      agent: "",
      model: { providerID: "anthropic", id: "claude-sonnet" },
      system: [],
      options: {},
      tools: {},
      messages: [],
    });

    const state = await handlers.getSessionState(
      { sessionID: "ses-1" },
      { signal: new AbortController().signal, error: (() => {}) as any },
    );
    assert.deepEqual(state, {
      sessionID: "ses-1",
      mode: "general",
      agent: "dolphin",
      foldedCount: 0,
      releasedCount: 0,
      subagents: [],
      todos: [],
    });

    await pub.cleanup();
    assert.equal(fake.isEventAborted(), true);
    assert.equal(fake.events[0], "abort:event-stream");
    assert.ok(fake.events.includes("dispose:rpc"));
    assert.ok(fake.events.includes("dispose:hook"));
    assert.ok(fake.events.includes("dispose:agent-transform"));
  });
});
