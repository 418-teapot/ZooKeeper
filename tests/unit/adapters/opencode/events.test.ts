import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  type OpenCodeEventContext,
  startEventLoop,
} from "../../../../src/adapters/opencode/events.js";
import { createOpenCodeTokenCache } from "../../../../src/adapters/opencode/hooks.js";
import type { OpenCodeLifecycleOutcome } from "../../../../src/adapters/opencode/lifecycle.js";
import type { OpenCodeSessionState } from "../../../../src/adapters/opencode/services.js";
import { createOpenCodeSubagentTracker } from "../../../../src/adapters/opencode/subagent-source.js";
import { createOpenCodeTodoStore } from "../../../../src/adapters/opencode/todo-store.js";
import { createLoopEngine } from "../../../../src/core/loop/index.js";
import { SessionAgentRegistry } from "../../../../src/core/session/agent.js";
import { createRunRegistry } from "../../../../src/core/subagent/registry.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function createAsyncEventQueue() {
  const pending: Array<(result: IteratorResult<any>) => void> = [];
  const buffered: any[] = [];
  let closed = false;

  return {
    push(event: unknown) {
      if (closed) return;
      const waiter = pending.shift();
      if (waiter) {
        waiter({ value: event, done: false });
      } else {
        buffered.push(event);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      while (pending.length > 0) {
        pending.shift()?.({ value: undefined, done: true });
      }
    },
    iterable(signal?: AbortSignal): AsyncIterable<any> {
      if (signal) {
        if (signal.aborted) {
          closed = true;
        } else {
          signal.addEventListener("abort", () => this.close(), { once: true });
        }
      }
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (buffered.length > 0) {
              return Promise.resolve({ value: buffered.shift(), done: false });
            }
            if (closed) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve) => {
              pending.push(resolve);
            });
          },
          return: () => {
            this.close();
            return Promise.resolve({ value: undefined, done: true });
          },
        }),
      };
    },
  };
}

function createMemorySessionState(
  sessionID: string,
  loop?: ReturnType<ReturnType<typeof createLoopEngine>["createSession"]>,
): OpenCodeSessionState {
  let aborted = false;
  let echoID: string | undefined;
  return {
    sessionID,
    loop,
    markAborted() {
      aborted = true;
    },
    takeAborted() {
      const value = aborted;
      aborted = false;
      return value;
    },
    expectEcho(id) {
      echoID = id;
    },
    takeEcho(id) {
      if (echoID === undefined || id !== echoID) return false;
      echoID = undefined;
      return true;
    },
    clearEcho() {
      echoID = undefined;
    },
  };
}

let tmpDir: string;

beforeEach(() => {
  _resetForTesting();
  tmpDir = makeTmpDir("zoo-events-test");
  initLogger("opencode", { logDir: tmpDir });
});

afterEach(() => {
  _resetForTesting();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("startEventLoop", () => {
  it("routes session, agent, subagent, todo, abort, and execution continuation events", async () => {
    const queue = createAsyncEventQueue();
    const lifecycleEvents: unknown[] = [];
    let subscribedTypes: readonly string[] = [];
    const removedKeys: string[] = [];
    const prompts: Array<{
      sessionID: string;
      id?: string | null;
      text: string;
      delivery?: string | null;
      metadata?: Record<string, unknown>;
    }> = [];
    const stateMap = new Map<string, OpenCodeSessionState>();

    const engine = createLoopEngine([
      {
        name: "todoContinuation",
        maxWakes: 2,
        handle: async () => ({
          kind: "wake",
          text: "Continue remaining tasks.",
        }),
      },
    ]);

    const runs = createRunRegistry();
    const subagentTracker = createOpenCodeSubagentTracker({ runs });
    const tokenCache = createOpenCodeTokenCache();
    const todoStore = createOpenCodeTodoStore({
      get: async () => undefined,
      set: async () => {},
      remove: async (key) => {
        removedKeys.push(key);
      },
    });
    todoStore.set("ses-1", [
      { name: "Work", tasks: [{ content: "Task A", status: "pending" }] },
    ]);
    const sessionAgents = new SessionAgentRegistry();

    const ctx: OpenCodeEventContext = {
      event: {
        subscribe: (opts) => {
          subscribedTypes = opts?.types ?? [];
          return queue.iterable(opts?.signal) as any;
        },
      },
      session: {
        context: async () => [
          {
            id: "u1",
            type: "user",
            time: { created: 1 },
            text: "Start",
          } as any,
          {
            id: "a1",
            type: "assistant",
            time: { created: 2 },
            agent: "dolphin",
            model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
            content: [
              {
                type: "tool",
                id: "t1",
                name: "read",
                state: { status: "completed", input: {}, content: [] },
                time: { created: 2 },
              },
              { type: "text", text: "Working" },
            ],
          } as any,
        ],
        prompt: async (input) => {
          prompts.push(input);
        },
      },
    };

    const handle = startEventLoop(ctx, {
      orchestrator: "dolphin",
      sessionAgents,
      resolveAgent: (sid) => sessionAgents.resolve(sid),
      subagentTracker,
      todoStore,
      tokenCache,
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
      sessions: {
        sessionState: async (sid) => {
          if (!sid) return null;
          let state = stateMap.get(sid);
          if (!state) {
            state = createMemorySessionState(sid, engine.createSession(sid));
            stateMap.set(sid, state);
          }
          return state;
        },
        handleEvent: async (event): Promise<OpenCodeLifecycleOutcome> => {
          lifecycleEvents.push(event);
          const type = (event as { type?: string }).type;
          if (type === "session.created") {
            return { action: "start", started: true };
          }
          return { action: "none" };
        },
      },
    });

    queue.push({
      type: "session.created",
      data: { sessionID: "ses-1", agent: "dolphin" },
    });
    queue.push({
      type: "experimental.job.updated",
      data: {
        info: {
          kind: "subagent",
          id: "job-1",
          sessionID: "ses-1",
          childSessionID: "ses-child",
          agent: "lynx",
          description: "Inspect code",
          status: "running",
          time: { started: 100 },
        },
      },
    });
    queue.push({
      type: "session.step.started",
      data: {
        sessionID: "ses-child",
        assistantMessageID: "msg-c1",
        agent: "lynx",
        model: { providerID: "anthropic", id: "claude-haiku" },
        started: 110,
      },
    });
    queue.push({
      type: "session.step.ended",
      data: {
        sessionID: "ses-1",
        assistantMessageID: "a-step",
        finish: "stop",
        cost: 0,
        tokens: {
          input: 120,
          output: 30,
          reasoning: 5,
          cache: { read: 40, write: 10 },
        },
      },
    });
    queue.push({
      type: "session.step.ended",
      data: {
        sessionID: "ses-1",
        messageID: "a-legacy-step",
        finish: "stop",
        cost: 0,
        tokens: {
          input: 10,
          output: 5,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
    });
    queue.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-1" },
    });

    // Wait for async event loop processing
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(tokenCache.get("ses-1", "a-legacy-step"), undefined);
    assert.deepEqual(tokenCache.get("ses-1", "a-step"), {
      input: 120,
      output: 30,
      reasoning: 5,
      cache: { read: 40, write: 10 },
    });

    assert.equal(subscribedTypes.includes("session.idle" as any), false);
    assert.ok(subscribedTypes.includes("session.execution.started"));
    assert.ok(subscribedTypes.includes("session.execution.succeeded"));
    assert.ok(subscribedTypes.includes("session.execution.interrupted"));
    assert.ok(subscribedTypes.includes("session.execution.failed"));
    assert.equal(lifecycleEvents.length, 1);
    assert.equal(sessionAgents.resolve("ses-1"), "dolphin");
    assert.equal(subagentTracker.listForSession("ses-1").length, 1);
    assert.equal(
      subagentTracker.listForSession("ses-1")[0]?.model,
      "anthropic/claude-haiku",
    );
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.sessionID, "ses-1");
    assert.equal(prompts[0]?.text, "Continue remaining tasks.");
    assert.equal(prompts[0]?.delivery, "queue");
    assert.deepEqual(prompts[0]?.metadata, { zooContinuation: true });
    assert.ok(typeof prompts[0]?.id === "string" && prompts[0].id.length > 0);

    // Interruption triggers settle with "aborted" directly without waking
    queue.push({
      type: "session.execution.interrupted",
      data: { sessionID: "ses-1", reason: "user" },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prompts.length, 1);

    // session.execution.started clears any stale aborted flag before succeeded
    stateMap.get("ses-1")?.markAborted();
    queue.push({
      type: "session.execution.started",
      data: { sessionID: "ses-1" },
    });
    queue.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-1" },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prompts.length, 2);

    // Agent switch + session deletion cleans up including todo storage key
    queue.push({
      type: "session.agent.selected",
      data: { sessionID: "ses-1", agent: "mola" },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sessionAgents.resolve("ses-1"), "mola");

    queue.push({
      type: "session.deleted",
      data: { sessionID: "ses-1" },
    });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(lifecycleEvents.length, 2);
    assert.equal(sessionAgents.resolve("ses-1"), undefined);
    assert.equal(subagentTracker.listForSession("ses-1").length, 0);
    assert.equal(tokenCache.get("ses-1", "a-step"), undefined);
    assert.deepEqual(removedKeys, ["todo/ses-1"]);

    await handle.stop();
  });

  it("logs warning and stops gracefully when event stream throws a non-abort error", async () => {
    const ctx: OpenCodeEventContext = {
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error("stream broke")),
          }),
        }),
      },
      session: {},
    };

    const runs = createRunRegistry();
    const handle = startEventLoop(ctx, {
      sessionAgents: new SessionAgentRegistry(),
      resolveAgent: () => undefined,
      subagentTracker: createOpenCodeSubagentTracker({ runs }),
      todoStore: createOpenCodeTodoStore({
        get: async () => undefined,
        set: async () => {},
        remove: async () => {},
      }),
      runSession: {
        runSession: async (_id, work) => work(permitFor("ses-1")),
      },
      sessions: {
        sessionState: async () => null,
        handleEvent: async () => ({ action: "none" }),
      },
    });

    await handle.done;
  });

  it("enforces orchestrator gate, per-session abort isolation, echo matching, and prompt failure handling", async () => {
    const queue = createAsyncEventQueue();
    const prompts: Array<{ sessionID: string; id?: string | null }> = [];
    let resetCount = 0;
    let shouldFailPrompt = false;

    const stateMap = new Map<string, OpenCodeSessionState>();
    const engine = createLoopEngine([
      {
        name: "todoContinuation",
        maxWakes: 1,
        handle: async () => ({
          kind: "wake",
          text: "Continue.",
        }),
      },
    ]);

    const sessionAgents = new SessionAgentRegistry();
    sessionAgents.bind("ses-orch", "dolphin");
    sessionAgents.bind("ses-other", "dolphin");
    sessionAgents.bind("ses-sub", "mola");

    const ctx: OpenCodeEventContext = {
      event: {
        subscribe: (opts) => queue.iterable(opts?.signal) as any,
      },
      session: {
        context: async () => [
          {
            id: "u1",
            type: "user",
            time: { created: 1 },
            text: "Start",
          } as any,
        ],
        prompt: async (input) => {
          if (shouldFailPrompt) throw new Error("prompt rejected");
          prompts.push({ sessionID: input.sessionID, id: input.id });
        },
      },
    };

    const runs = createRunRegistry();
    const handle = startEventLoop(ctx, {
      orchestrator: "dolphin",
      sessionAgents,
      resolveAgent: (sid) => sessionAgents.resolve(sid),
      subagentTracker: createOpenCodeSubagentTracker({ runs }),
      todoStore: createOpenCodeTodoStore({
        get: async () => undefined,
        set: async () => {},
        remove: async () => {},
      }),
      runSession: {
        runSession: async (id, work) => work(permitFor(id ?? "")),
      },
      sessions: {
        sessionState: async (sid) => {
          if (!sid) return null;
          let state = stateMap.get(sid);
          if (!state) {
            const innerLoop = engine.createSession(sid);
            const trackedLoop = {
              ...innerLoop,
              reset() {
                resetCount += 1;
                innerLoop.reset();
              },
            };
            state = createMemorySessionState(sid, trackedLoop);
            stateMap.set(sid, state);
          }
          return state;
        },
        handleEvent: async () => ({ action: "none" }),
      },
    });

    // Non-orchestrator session is skipped
    queue.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-sub" },
    });
    // Failed execution on ses-orch settles as aborted (no wake) and does not block ses-other
    queue.push({
      type: "session.execution.failed",
      data: { sessionID: "ses-orch" },
    });
    queue.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-other" },
    });
    // Abort on ses-orch was consumed by failed event; next succeeded wakes
    queue.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-orch" },
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(
      prompts.map((p) => p.sessionID),
      ["ses-other", "ses-orch"],
    );

    // Matching echo ID does not reset budget; real user message resets budget
    const echoID = prompts[1]?.id;
    assert.ok(echoID);
    queue.push({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "ses-orch",
        inboxID: echoID,
        item: { type: "user", payload: {} },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resetCount, 0);

    queue.push({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "ses-orch",
        inboxID: "msg-user-real",
        item: { type: "user", payload: {} },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resetCount, 1);

    // Prompt error logs wake_inject_failed and clears echo
    shouldFailPrompt = true;
    queue.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-orch" },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      _getBufferForTesting().some((e) => e.event === "wake_inject_failed"),
    );

    await handle.stop();
  });
});
