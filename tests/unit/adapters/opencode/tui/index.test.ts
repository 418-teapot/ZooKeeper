import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ensureSolidTransformPlugin } from "@opentui/solid/bun-plugin";
import type { ZooRpcSessionState } from "../../../../../src/adapters/opencode/rpc.js";
import type { SessionMessageInfo } from "../../../../../src/adapters/opencode/types.js";
import { _resetForTesting } from "../../../../../src/utils/logger.js";
import { makeTmpDir } from "../../../../testkits/tmp.js";

ensureSolidTransformPlugin();

const { createSignal } = await import("solid-js");
const { testRender } = await import("@opentui/solid");
const { default: plugin } = await import(
  "../../../../../src/adapters/opencode/tui/index.js"
);

interface CapturedSlotClaim {
  append?: string;
  render: (input: { sessionID: string }) => unknown;
  disposed: boolean;
}

function createFakeTuiContext(opts?: {
  location?: { directory: string };
  messages?: SessionMessageInfo[];
  sessionState?: Partial<ZooRpcSessionState>;
  failRpcCreate?: boolean;
  failGetState?: boolean;
  failStorageStore?: boolean;
  storageBacking?: Map<string, Record<string, unknown>>;
  sessionTokens?: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
}) {
  const slots: CapturedSlotClaim[] = [];
  const toasts: unknown[] = [];
  const navigations: unknown[] = [];
  const rpcCalls: Array<{ input: unknown; options: unknown }> = [];
  const contextCalls: Array<{ sessionID: string }> = [];
  const storageBacking =
    opts?.storageBacking ?? new Map<string, Record<string, unknown>>();
  const rpcHandlers = new Map<
    string,
    {
      fn: (event: { type: string; data: Record<string, unknown> }) => void;
      active: boolean;
    }
  >();
  const dataHandlers = new Map<
    string,
    Array<{
      fn: (event: { type: string; data: Record<string, unknown> }) => void;
      active: boolean;
    }>
  >();

  let currentState: ZooRpcSessionState = {
    sessionID: "ses-1",
    mode: "poly",
    agent: "dolphin",
    foldedCount: 2,
    releasedCount: 1,
    subagents: [],
    todos: [],
    ...opts?.sessionState,
  };

  const context = {
    options: {},
    location: opts?.location,
    app: { version: "2.0.0", channel: "stable" },
    renderer: {},
    themeMode: "dark" as const,
    theme: {
      primary: "#89b4fa",
      text: "#cdd6f4",
      textMuted: "#6c7086",
      backgroundElement: "#313244",
      borderSubtle: "#45475a",
      success: "#a6e3a1",
      warning: "#f9e2af",
      error: "#f38ba8",
    },
    client: {
      session: {
        context: async (input: { sessionID: string }) => {
          contextCalls.push(input);
          return opts?.messages ?? [];
        },
      },
      rpc: opts?.failRpcCreate
        ? () => {
            throw new Error("rpc unavailable");
          }
        : () => ({
            getSessionState: async (input: unknown, options?: unknown) => {
              rpcCalls.push({ input, options });
              if (opts?.failGetState) {
                throw new Error("getSessionState failed");
              }
              const sid = (input as { sessionID: string }).sessionID;
              return { ...currentState, sessionID: sid };
            },
            events: {
              on: (
                name: string,
                handler: (event: {
                  type: string;
                  data: Record<string, unknown>;
                }) => void,
              ) => {
                const entry = { fn: handler, active: true };
                rpcHandlers.set(name, entry);
                return () => {
                  entry.active = false;
                };
              },
            },
          }),
    },
    data: {
      on: (
        type: string,
        handler: (event: {
          type: string;
          data: Record<string, unknown>;
        }) => void,
      ) => {
        const entry = { fn: handler, active: true };
        const list = dataHandlers.get(type) ?? [];
        list.push(entry);
        dataHandlers.set(type, list);
        return () => {
          entry.active = false;
        };
      },
      session: {
        get: () =>
          opts?.sessionTokens ? { tokens: opts.sessionTokens } : undefined,
      },
    },
    ui: {
      toast: {
        show: (options: unknown) => {
          toasts.push(options);
        },
      },
      router: {
        navigate: (destination: unknown) => {
          navigations.push(destination);
        },
        current: () => ({ type: "session", sessionID: currentState.sessionID }),
      },
      slot: (claim: {
        append?: string;
        render: (input: { sessionID: string }) => unknown;
      }) => {
        const record: CapturedSlotClaim = {
          append: claim.append,
          render: claim.render,
          disposed: false,
        };
        slots.push(record);
        return () => {
          record.disposed = true;
        };
      },
    },
    storage: {
      store: <Value extends object>(
        key: string,
        options: { readonly initial: Value },
      ) => {
        if (opts?.failStorageStore) {
          throw new Error("storage store unavailable");
        }
        let current = storageBacking.get(key) as Value | undefined;
        if (!current) {
          current = structuredClone(options.initial);
          storageBacking.set(key, current as Record<string, unknown>);
        }
        const mutate = async (mutation: (draft: Value) => void) => {
          mutation(current as Value);
          storageBacking.set(
            key,
            structuredClone(current) as Record<string, unknown>,
          );
        };
        return [current, mutate] as const;
      },
      memory: <Value extends object>(
        _key: string,
        options: { readonly initial: Value },
      ) => {
        const current = structuredClone(options.initial);
        return [
          current,
          (mutation: (draft: Value) => void) => {
            mutation(current);
          },
        ] as const;
      },
    },
  };

  return {
    context: context as any,
    slots,
    toasts,
    navigations,
    rpcCalls,
    contextCalls,
    rpcHandlers,
    dataHandlers,
    storageBacking,
    setServerState(next: Partial<ZooRpcSessionState>) {
      currentState = { ...currentState, ...next };
    },
    emitRpc(name: string, data: Record<string, unknown>) {
      const entry = rpcHandlers.get(name);
      if (entry?.active) {
        entry.fn({ type: `rpc.zookeeper.${name}`, data });
      }
    },
    emitData(type: string, data: Record<string, unknown>) {
      for (const entry of dataHandlers.get(type) ?? []) {
        if (entry.active) {
          entry.fn({ type, data });
        }
      }
    },
  };
}

function flushMicrotasks(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cellWidth(text: string): number {
  let cells = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide = (cp >= 0x1100 && cp <= 0x115f) || cp >= 0x2e80;
    cells += wide ? 2 : 1;
  }
  return cells;
}

function findTextCoords(
  frame: string,
  needle: string,
): { x: number; y: number } {
  const lines = frame.split("\n");
  for (let y = 0; y < lines.length; y++) {
    const line = lines[y];
    const idx = line.indexOf(needle);
    if (idx !== -1) {
      return { x: cellWidth(line.slice(0, idx)), y };
    }
  }
  throw new Error(
    `Text ${JSON.stringify(needle)} not found in frame:\n${frame}`,
  );
}

let tmpDir: string;
let prevRuntimeFile: string | undefined;

beforeEach(() => {
  _resetForTesting();
  prevRuntimeFile = process.env.ZOO_RUNTIME_FILE;
  tmpDir = makeTmpDir("zoo-tui-index-test");
  const runtimePath = join(tmpDir, "runtime.json");
  writeFileSync(
    runtimePath,
    JSON.stringify({
      schemaVersion: 2,
      runtime: {
        context: {
          active_messages: 4,
          active_tokens: 1000,
        },
      },
    }),
    "utf8",
  );
  process.env.ZOO_RUNTIME_FILE = runtimePath;
});

afterEach(() => {
  _resetForTesting();
  if (prevRuntimeFile === undefined) {
    delete process.env.ZOO_RUNTIME_FILE;
  } else {
    process.env.ZOO_RUNTIME_FILE = prevRuntimeFile;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("OpenCode V2 TUI plugin entry", () => {
  it("exports Plugin.define({ id: 'zookeeper-tui', setup })", () => {
    assert.equal(plugin.id, "zookeeper-tui");
    assert.equal(typeof plugin.setup, "function");
  });

  it("registers only sidebar.content slot and RPC/data listeners, and disposes everything on cleanup", async () => {
    const fake = createFakeTuiContext({ location: { directory: "/repo" } });
    const cleanup = await plugin.setup(fake.context);
    assert.equal(typeof cleanup, "function");

    assert.deepEqual(
      fake.slots.map((s) => s.append),
      ["sidebar.content"],
    );
    assert.equal(fake.rpcHandlers.get("toast")?.active, true);
    assert.equal(fake.rpcHandlers.get("selectSession")?.active, true);
    assert.equal(fake.rpcHandlers.get("stateChanged")?.active, true);
    assert.equal(
      (fake.dataHandlers.get("session.step.ended")?.length ?? 0) > 0,
      true,
    );
    assert.equal(
      (fake.dataHandlers.get("session.execution.succeeded")?.length ?? 0) > 0,
      true,
    );

    await cleanup?.();
    await cleanup?.();

    assert.equal(
      fake.slots.every((s) => s.disposed),
      true,
    );
    assert.equal(fake.rpcHandlers.get("toast")?.active, false);
    assert.equal(fake.rpcHandlers.get("selectSession")?.active, false);
    assert.equal(fake.rpcHandlers.get("stateChanged")?.active, false);
    for (const entries of fake.dataHandlers.values()) {
      for (const entry of entries) {
        assert.equal(entry.active, false);
      }
    }
  });

  it("routes toast, selectSession, and stateChanged RPC events with location passthrough", async () => {
    const fake = createFakeTuiContext({ location: { directory: "/repo" } });
    const cleanup = await plugin.setup(fake.context);

    try {
      fake.emitRpc("toast", {
        message: "Pruned 3 blocks",
        variant: "success",
        title: "ZooKeeper",
        sessionID: "ses-1",
      });
      fake.emitRpc("toast", {
        message: "Fallback variant",
        variant: "custom-unknown",
      });
      fake.emitRpc("selectSession", { sessionID: "ses-2" });
      fake.emitRpc("stateChanged", { sessionID: "ses-1", reason: "todo" });
      await flushMicrotasks();

      assert.deepEqual(fake.toasts, [
        {
          message: "Pruned 3 blocks",
          variant: "success",
          title: "ZooKeeper",
          sessionID: "ses-1",
        },
        {
          message: "Fallback variant",
          variant: "info",
        },
      ]);
      assert.deepEqual(fake.navigations, [
        { type: "session", sessionID: "ses-2" },
      ]);
      assert.deepEqual(fake.rpcCalls, [
        {
          input: { sessionID: "ses-1" },
          options: { location: { directory: "/repo" } },
        },
      ]);
    } finally {
      await cleanup?.();
    }
  });

  it("degrades safely when RPC is unavailable or runtime.json is missing", async () => {
    process.env.ZOO_RUNTIME_FILE = join(tmpDir, "missing-runtime.json");
    const fake = createFakeTuiContext({
      failRpcCreate: true,
      messages: [
        {
          id: "u1",
          type: "user",
          time: { created: 0 },
          text: "hello",
        },
      ],
    });

    const cleanup = await plugin.setup(fake.context);
    const sidebarClaim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(sidebarClaim);
    assert.equal(
      fake.slots.some((s) => s.append === "session.composer.top"),
      false,
    );

    const rendered = await testRender(
      () => sidebarClaim.render({ sessionID: "ses-1" }) as any,
      { width: 40, height: 15 },
    );
    try {
      await flushMicrotasks();
      const frame = rendered.captureCharFrame();
      assert.ok(frame.includes("ZooKeeper"));
      assert.equal(frame.includes("加载中…"), false, frame);
      assert.equal(fake.contextCalls.length, 0);
    } finally {
      rendered.renderer.destroy();
      await cleanup?.();
    }
  });

  it("renders original panel copy, borders, dividers, subagents, and todos reactively", async () => {
    const messages: SessionMessageInfo[] = [
      {
        id: "u1",
        type: "user",
        time: { created: 0 },
        text: "inspect context",
      },
      {
        id: "a1",
        type: "assistant",
        agent: "dolphin",
        model: { providerID: "anthropic", id: "claude-sonnet" },
        time: { created: 0 },
        content: [{ type: "text", text: "done" }],
        tokens: {
          input: 100,
          output: 20,
          reasoning: 0,
          cache: { read: 300, write: 0 },
        },
      },
    ];
    const fake = createFakeTuiContext({
      messages,
      sessionTokens: {
        input: 100,
        output: 20,
        reasoning: 0,
        cache: { read: 300, write: 0 },
      },
      sessionState: {
        sessionID: "ses-1",
        mode: "poly",
        agent: "dolphin",
        foldedCount: 3,
        releasedCount: 2,
        subagents: [
          {
            id: "sub-1",
            childSessionID: "ses-child-1",
            agent: "beaver",
            description: "Implement TUI",
            status: "completed",
            startedAt: 1000,
            completedAt: 13_000,
            tokensInput: 200,
            tokensOutput: 50,
          },
        ],
        todos: [
          {
            name: "Phase 0",
            tasks: [{ content: "Setup", status: "completed" }],
          },
          {
            name: "Phase 1",
            tasks: [
              { content: "Build slot", status: "in_progress" },
              {
                content: "Verify tests",
                status: "blocked",
                blocker: "need fixtures",
              },
            ],
          },
        ],
      },
    });

    const cleanup = await plugin.setup(fake.context);
    const sidebarClaim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(sidebarClaim);

    const [sessionID, setSessionID] = createSignal("ses-1");
    const sidebarSetup = await testRender(
      () =>
        sidebarClaim.render({
          get sessionID() {
            return sessionID();
          },
        }) as any,
      { width: 48, height: 42 },
    );

    try {
      await flushMicrotasks(40);
      await sidebarSetup.renderOnce();

      const sidebarFrame = sidebarSetup.captureCharFrame();
      assert.ok(sidebarFrame.includes("▾ ZooKeeper"), sidebarFrame);
      assert.equal(sidebarFrame.includes("poly · dolphin"), false);
      assert.equal(sidebarFrame.includes("折叠 3"), false);
      assert.ok(sidebarFrame.includes("▾ 缓存统计"), sidebarFrame);
      assert.ok(sidebarFrame.includes("命中率"), sidebarFrame);
      assert.ok(sidebarFrame.includes("75.0%"), sidebarFrame);
      assert.ok(sidebarFrame.includes("总命中"), sidebarFrame);
      assert.ok(sidebarFrame.includes("▾ 明细 ─"), sidebarFrame);
      assert.ok(sidebarFrame.includes("缓存读"), sidebarFrame);
      assert.ok(sidebarFrame.includes("未命中"), sidebarFrame);
      assert.ok(sidebarFrame.includes("输出"), sidebarFrame);
      assert.ok(sidebarFrame.includes("▾ 上下文分布 ─"), sidebarFrame);
      assert.ok(sidebarFrame.includes("▾ 子代理"), sidebarFrame);
      assert.ok(sidebarFrame.includes("▸ ● Implement TUI"), sidebarFrame);
      assert.equal(sidebarFrame.includes("[beaver]"), false);
      assert.ok(sidebarFrame.includes("▾ 待办"), sidebarFrame);
      assert.ok(sidebarFrame.includes("1/3"), sidebarFrame);
      assert.ok(sidebarFrame.includes("Phase 0"), sidebarFrame);
      assert.ok(sidebarFrame.includes("Phase 1"), sidebarFrame);
      assert.ok(sidebarFrame.includes("Build slot"), sidebarFrame);
      assert.ok(sidebarFrame.includes("Verify tests"), sidebarFrame);
      assert.ok(sidebarFrame.includes("need fixtures"), sidebarFrame);

      // Todo stateChanged updates the sidebar todo summary reactively
      fake.setServerState({
        todos: [
          {
            name: "Phase 1",
            tasks: [
              { content: "Build slot", status: "completed" },
              { content: "Verify tests", status: "abandoned" },
            ],
          },
        ],
      });
      fake.emitRpc("stateChanged", { sessionID: "ses-1", reason: "todo" });
      await flushMicrotasks(40);
      await sidebarSetup.renderOnce();

      const updatedSidebarFrame = sidebarSetup.captureCharFrame();
      assert.ok(updatedSidebarFrame.includes("2/2"), updatedSidebarFrame);

      // Switching sessionID triggers reactive fetch for the new session
      fake.setServerState({
        mode: "mono",
        agent: "mola",
        subagents: [
          {
            id: "sub-2",
            childSessionID: "ses-child-2",
            agent: "mola",
            description: "Inspect ses-2",
            status: "running",
            startedAt: 2000,
          },
        ],
        todos: [
          {
            name: "Next",
            tasks: [{ content: "Check ses-2", status: "pending" }],
          },
        ],
      });
      setSessionID("ses-2");
      await flushMicrotasks(40);
      await sidebarSetup.renderOnce();

      const switchedFrame = sidebarSetup.captureCharFrame();
      assert.ok(switchedFrame.includes("Inspect ses-2"), switchedFrame);
      assert.ok(switchedFrame.includes("Check ses-2"), switchedFrame);
    } finally {
      sidebarSetup.renderer.destroy();
      await cleanup?.();
    }
  });

  it("persists 6 section collapse toggles in storage.store and falls back in memory when storage is absent", async () => {
    const sharedStorage = new Map<string, Record<string, unknown>>();
    const messages: SessionMessageInfo[] = [
      { id: "u1", type: "user", time: { created: 0 }, text: "hello" },
    ];
    const fake1 = createFakeTuiContext({
      messages,
      storageBacking: sharedStorage,
      sessionState: {
        subagents: [
          {
            id: "sub-1",
            childSessionID: "ses-c1",
            agent: "lynx",
            description: "Scan repo",
            status: "completed",
            startedAt: 1000,
            completedAt: 2000,
          },
        ],
        todos: [
          {
            name: "Phase 1",
            tasks: [{ content: "Task 1", status: "pending" }],
          },
        ],
      },
    });

    const cleanup1 = await plugin.setup(fake1.context);
    const claim1 = fake1.slots.find((s) => s.append === "sidebar.content");
    assert.ok(claim1);
    const render1 = await testRender(
      () => claim1.render({ sessionID: "ses-1" }) as any,
      { width: 48, height: 40 },
    );

    try {
      await flushMicrotasks(40);
      await render1.renderOnce();

      // Detail header is rendered even when assistant token detail total is 0
      let frame = render1.captureCharFrame();
      assert.ok(frame.includes("▾ 明细 ─"), frame);

      // Collapse detail section
      const detailPos = findTextCoords(frame, "▾ 明细");
      await render1.mockMouse.click(detailPos.x + 1, detailPos.y);
      await render1.renderOnce();
      frame = render1.captureCharFrame();
      assert.ok(frame.includes("▸ 明细 ─"), frame);

      // Collapse distribution section
      const distPos = findTextCoords(frame, "▾ 上下文分布");
      await render1.mockMouse.click(distPos.x + 1, distPos.y);
      await render1.renderOnce();
      frame = render1.captureCharFrame();
      assert.ok(frame.includes("▸ 上下文分布 ─"), frame);
      assert.equal(frame.includes("用户"), false);

      // Collapse cache section
      const cachePos = findTextCoords(frame, "▾ 缓存统计");
      await render1.mockMouse.click(cachePos.x + 1, cachePos.y);
      await render1.renderOnce();
      frame = render1.captureCharFrame();
      assert.ok(frame.includes("▸ 缓存统计"), frame);
      assert.equal(frame.includes("命中率"), false);

      // Collapse subagent section
      const subPos = findTextCoords(frame, "▾ 子代理");
      await render1.mockMouse.click(subPos.x + 1, subPos.y);
      await render1.renderOnce();
      frame = render1.captureCharFrame();
      assert.ok(frame.includes("▸ 子代理"), frame);
      assert.equal(frame.includes("Scan repo"), false);

      // Collapse todo section
      const todoPos = findTextCoords(frame, "▾ 待办");
      await render1.mockMouse.click(todoPos.x + 1, todoPos.y);
      await render1.renderOnce();
      frame = render1.captureCharFrame();
      assert.ok(frame.includes("▸ 待办"), frame);
      assert.equal(frame.includes("Task 1"), false);

      // Collapse main panel
      const panelPos = findTextCoords(frame, "▾ ZooKeeper");
      await render1.mockMouse.click(panelPos.x + 1, panelPos.y);
      await render1.renderOnce();
      frame = render1.captureCharFrame();
      assert.ok(frame.includes("▸ ZooKeeper"), frame);
      assert.equal(frame.includes("缓存统计"), false);
    } finally {
      render1.renderer.destroy();
      await cleanup1?.();
    }

    // Re-create plugin with persisted storage: all 6 collapse states must restore
    const fake2 = createFakeTuiContext({
      messages,
      storageBacking: sharedStorage,
      sessionState: {
        subagents: [
          {
            id: "sub-1",
            childSessionID: "ses-c1",
            agent: "lynx",
            description: "Scan repo",
            status: "completed",
            startedAt: 1000,
            completedAt: 2000,
          },
        ],
        todos: [
          {
            name: "Phase 1",
            tasks: [{ content: "Task 1", status: "pending" }],
          },
        ],
      },
    });
    const cleanup2 = await plugin.setup(fake2.context);
    const claim2 = fake2.slots.find((s) => s.append === "sidebar.content");
    assert.ok(claim2);
    const render2 = await testRender(
      () => claim2.render({ sessionID: "ses-1" }) as any,
      { width: 48, height: 40 },
    );

    try {
      await flushMicrotasks(40);
      await render2.renderOnce();
      let frame = render2.captureCharFrame();
      assert.ok(frame.includes("▸ ZooKeeper"), frame);

      // Expand main panel: sub-sections remain collapsed from persisted state
      const panelPos = findTextCoords(frame, "▸ ZooKeeper");
      await render2.mockMouse.click(panelPos.x + 1, panelPos.y);
      await render2.renderOnce();
      frame = render2.captureCharFrame();
      assert.ok(frame.includes("▾ ZooKeeper"), frame);
      assert.ok(frame.includes("▸ 缓存统计"), frame);
      assert.ok(frame.includes("▸ 子代理"), frame);
      assert.ok(frame.includes("▸ 待办"), frame);
    } finally {
      render2.renderer.destroy();
      await cleanup2?.();
    }

    // Safe fallback when storage.store throws at runtime
    const fakeNoStorage = createFakeTuiContext({
      messages,
      failStorageStore: true,
    });
    const cleanup3 = await plugin.setup(fakeNoStorage.context);
    const claim3 = fakeNoStorage.slots.find(
      (s) => s.append === "sidebar.content",
    );
    assert.ok(claim3);
    const render3 = await testRender(
      () => claim3.render({ sessionID: "ses-1" }) as any,
      { width: 48, height: 30 },
    );
    try {
      await flushMicrotasks(40);
      await render3.renderOnce();
      let frame = render3.captureCharFrame();
      const panelPos = findTextCoords(frame, "▾ ZooKeeper");
      await render3.mockMouse.click(panelPos.x + 1, panelPos.y);
      await render3.renderOnce();
      frame = render3.captureCharFrame();
      assert.ok(frame.includes("▸ ZooKeeper"), frame);
    } finally {
      render3.renderer.destroy();
      await cleanup3?.();
    }
  });

  it("sorts subagents (running first then startedAt desc), toggles detail view, hovers/navigates to child session, and toggles todo phases", async () => {
    const messages: SessionMessageInfo[] = [
      { id: "u1", type: "user", time: { created: 0 }, text: "hi" },
    ];
    const now = Date.now();
    const fake = createFakeTuiContext({
      messages,
      sessionState: {
        subagents: [
          {
            id: "sub-done-old",
            childSessionID: "ses-done",
            agent: "lynx",
            description: "Old completed",
            status: "completed",
            startedAt: 1000,
            completedAt: 5000,
            tokensInput: 100,
          },
          {
            id: "sub-err",
            childSessionID: "ses-err",
            agent: "beaver",
            description: "Failed edit",
            status: "error",
            startedAt: 3000,
            completedAt: 9000,
            model: "anthropic/claude-sonnet-4",
            error: "patch conflict",
            tokensInput: 300,
            tokensOutput: 100,
          },
          {
            id: "sub-cancel",
            childSessionID: "ses-cancel",
            agent: "spider",
            description: "Cancelled search",
            status: "cancelled",
            startedAt: 2000,
          },
          {
            id: "sub-run-new",
            childSessionID: "ses-run",
            agent: "mola",
            description: "Active run",
            status: "running",
            startedAt: now - 4000,
            model: "openai/gpt-5",
            tokensInput: 200,
          },
          {
            id: "sub-run-dup",
            childSessionID: "ses-run",
            agent: "mola",
            description: "Older dup run",
            status: "running",
            startedAt: now - 8000,
            tokensInput: 150,
          },
        ],
        todos: [
          {
            name: "Phase 0",
            tasks: [{ content: "Setup repo", status: "completed" }],
          },
          {
            name: "Phase 1",
            tasks: [{ content: "Build UI", status: "pending" }],
          },
        ],
      },
    });

    const cleanup = await plugin.setup(fake.context);
    const claim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(claim);

    const rendered = await testRender(
      () => claim.render({ sessionID: "ses-1" }) as any,
      { width: 52, height: 48 },
    );

    try {
      await flushMicrotasks(40);
      await rendered.renderOnce();

      let frame = rendered.captureCharFrame();
      // Header summary: 1 done, 2 running, 1 aborted, 1 errored; deduplicated tokens = 100 + 400 + 0 + max(200,150) = 700
      assert.ok(frame.includes("● 1 ● 2 ● 1 ● 1 700"), frame);

      // Verify order: running (newest first) -> error (3000) -> cancelled (2000) -> completed (1000)
      const idxRunNew = frame.indexOf("Active run");
      const idxRunDup = frame.indexOf("Older dup run");
      const idxErr = frame.indexOf("Failed edit");
      const idxCancel = frame.indexOf("Cancelled search");
      const idxDone = frame.indexOf("Old completed");
      assert.ok(idxRunNew < idxRunDup, frame);
      assert.ok(idxRunDup < idxErr, frame);
      assert.ok(idxErr < idxCancel, frame);
      assert.ok(idxCancel < idxDone, frame);

      // Expand error subagent to inspect model, tokens, duration, error, and navigation link
      const errPos = findTextCoords(frame, "Failed edit");
      await rendered.mockMouse.click(errPos.x, errPos.y);
      await rendered.renderOnce();
      frame = rendered.captureCharFrame();
      assert.ok(frame.includes("▾ ● Failed edit"), frame);
      assert.ok(frame.includes("agent:  beaver"), frame);
      assert.ok(frame.includes("模型:   anthropic/claude-sonnet-4"), frame);
      assert.ok(frame.includes("上下文: 400"), frame);
      assert.ok(frame.includes("耗时:   6s"), frame);
      assert.ok(frame.includes("错误:   patch conflict"), frame);
      assert.ok(frame.includes("→ 进入会话"), frame);

      // Hover and click "→ 进入会话"
      const openPos = findTextCoords(frame, "→ 进入会话");
      await rendered.mockMouse.moveTo(openPos.x + 1, openPos.y);
      await rendered.renderOnce();
      await rendered.mockMouse.click(openPos.x + 1, openPos.y);
      assert.deepEqual(fake.navigations, [
        { type: "session", sessionID: "ses-err" },
      ]);

      // Collapse error subagent, expand cancelled subagent (omits model when absent, shows "已取消" and "—" duration)
      const errOpenPos = findTextCoords(frame, "▾ ● Failed edit");
      await rendered.mockMouse.click(errOpenPos.x, errOpenPos.y);
      await rendered.renderOnce();
      frame = rendered.captureCharFrame();
      assert.equal(frame.includes("patch conflict"), false);

      const cancelPos = findTextCoords(frame, "Cancelled search");
      await rendered.mockMouse.click(cancelPos.x, cancelPos.y);
      await rendered.renderOnce();
      frame = rendered.captureCharFrame();
      assert.ok(frame.includes("agent:  spider"), frame);
      assert.equal(frame.includes("模型:"), false);
      assert.ok(frame.includes("耗时:   —"), frame);
      assert.ok(frame.includes("状态:   已取消"), frame);

      // Todo phase folding: settled Phase 0 starts collapsed; clicking expands it
      assert.ok(frame.includes("▸ Phase 0  1/1"), frame);
      assert.equal(frame.includes("Setup repo"), false);
      const p0Pos = findTextCoords(frame, "▸ Phase 0");
      await rendered.mockMouse.click(p0Pos.x + 1, p0Pos.y);
      await rendered.renderOnce();
      frame = rendered.captureCharFrame();
      assert.ok(frame.includes("▾ Phase 0  1/1"), frame);
      assert.ok(frame.includes("Setup repo"), frame);

      // Active Phase 1 starts expanded; clicking collapses it
      assert.ok(frame.includes("▾ Phase 1  0/1"), frame);
      assert.ok(frame.includes("Build UI"), frame);
      const p1Pos = findTextCoords(frame, "▾ Phase 1");
      await rendered.mockMouse.click(p1Pos.x + 1, p1Pos.y);
      await rendered.renderOnce();
      frame = rendered.captureCharFrame();
      assert.ok(frame.includes("▸ Phase 1  0/1"), frame);
      assert.equal(frame.includes("Build UI"), false);
    } finally {
      rendered.renderer.destroy();
      await cleanup?.();
    }
  });

  it("renders error fallback when context fetch fails", async () => {
    const fake = createFakeTuiContext({});
    fake.context.client.session.context = async () => {
      throw new Error("boom");
    };
    const cleanup = await plugin.setup(fake.context);
    const claim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(claim);

    const rendered = await testRender(
      () => claim.render({ sessionID: "ses-1" }) as any,
      { width: 40, height: 12 },
    );
    try {
      await flushMicrotasks(40);
      await rendered.renderOnce();
      assert.ok(rendered.captureCharFrame().includes("数据异常"));
    } finally {
      rendered.renderer.destroy();
      await cleanup?.();
    }
  });

  it("refreshes context stats on data events and non-todo stateChanged while degrading silently on getSessionState failure", async () => {
    const fake = createFakeTuiContext({
      failGetState: true,
      messages: [
        {
          id: "u1",
          type: "user",
          time: { created: 0 },
          text: "hi",
        },
      ],
    });
    const cleanup = await plugin.setup(fake.context);
    const sidebarClaim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(sidebarClaim);

    const rendered = await testRender(
      () => sidebarClaim.render({ sessionID: "ses-1" }) as any,
      { width: 44, height: 18 },
    );

    try {
      await flushMicrotasks(30);
      assert.equal(fake.contextCalls.length, 1);

      // Todo stateChanged updates RPC state only without scheduling context refetch
      fake.emitRpc("stateChanged", { sessionID: "ses-1", reason: "todo" });
      await flushMicrotasks(20);
      assert.equal(fake.rpcCalls.length, 2);

      // Fold stateChanged and data events trigger debounced context refresh (2s)
      fake.emitRpc("stateChanged", { sessionID: "ses-1", reason: "fold" });
      fake.emitData("session.step.ended", { sessionID: "ses-1" });
      fake.emitData("session.execution.succeeded", { sessionID: "ses-1" });
      await flushMicrotasks(2100);
      assert.equal(fake.contextCalls.length, 2);
      assert.ok(rendered.captureCharFrame().includes("ZooKeeper"));
    } finally {
      rendered.renderer.destroy();
      await cleanup?.();
    }
  });

  it("ignores pre-mount data events, cancels pending refresh on unmount, and recomputes when remounting the same session", async () => {
    const fake = createFakeTuiContext({
      messages: [
        { id: "u1", type: "user", time: { created: 0 }, text: "hello" },
      ],
    });
    const cleanup = await plugin.setup(fake.context);
    const claim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(claim);

    try {
      // Background data event before SidebarPanel mounts must not schedule refresh
      fake.emitData("session.step.ended", { sessionID: "ses-bg" });
      await flushMicrotasks(2100);
      assert.equal(fake.contextCalls.length, 0);

      const render1 = await testRender(
        () => claim.render({ sessionID: "ses-1" }) as any,
        { width: 44, height: 18 },
      );
      await flushMicrotasks(30);
      assert.deepEqual(fake.contextCalls, [{ sessionID: "ses-1" }]);

      // Pending debounced refresh must be cancelled on panel unmount
      fake.emitData("session.step.ended", { sessionID: "ses-1" });
      render1.renderer.destroy();
      await flushMicrotasks(2100);
      assert.deepEqual(fake.contextCalls, [{ sessionID: "ses-1" }]);

      // Remounting the same sessionID must recompute fresh context stats
      const render2 = await testRender(
        () => claim.render({ sessionID: "ses-1" }) as any,
        { width: 44, height: 18 },
      );
      try {
        await flushMicrotasks(30);
        assert.deepEqual(fake.contextCalls, [
          { sessionID: "ses-1" },
          { sessionID: "ses-1" },
        ]);
      } finally {
        render2.renderer.destroy();
      }
    } finally {
      await cleanup?.();
    }
  });

  it("retries ensureRpcState on switch-back after transient RPC failure", async () => {
    const fake = createFakeTuiContext({
      messages: [
        { id: "u1", type: "user", time: { created: 0 }, text: "hello" },
      ],
    });
    let ses1Attempts = 0;
    const baseRpc = fake.context.client.rpc;
    fake.context.client.rpc = (def: unknown) => {
      const client = baseRpc(def);
      return {
        ...client,
        getSessionState: async (
          input: { sessionID: string },
          options?: unknown,
        ) => {
          fake.rpcCalls.push({ input, options });
          if (input.sessionID === "ses-1") {
            ses1Attempts += 1;
            if (ses1Attempts === 1) {
              throw new Error("transient rpc error");
            }
            return {
              sessionID: "ses-1",
              foldedCount: 0,
              releasedCount: 0,
              subagents: [],
              todos: [
                {
                  name: "Retry Phase",
                  tasks: [{ content: "Recovered task", status: "pending" }],
                },
              ],
            };
          }
          return {
            sessionID: input.sessionID,
            foldedCount: 0,
            releasedCount: 0,
            subagents: [],
            todos: [],
          };
        },
      };
    };

    const cleanup = await plugin.setup(fake.context);
    const claim = fake.slots.find((s) => s.append === "sidebar.content");
    assert.ok(claim);

    const [sessionID, setSessionID] = createSignal("ses-1");
    const rendered = await testRender(
      () =>
        claim.render({
          get sessionID() {
            return sessionID();
          },
        }) as any,
      { width: 48, height: 24 },
    );

    try {
      await flushMicrotasks(40);
      await rendered.renderOnce();
      assert.equal(ses1Attempts, 1);
      assert.equal(
        rendered.captureCharFrame().includes("Recovered task"),
        false,
      );

      setSessionID("ses-2");
      await flushMicrotasks(40);

      setSessionID("ses-1");
      await flushMicrotasks(40);
      await rendered.renderOnce();
      assert.equal(ses1Attempts, 2);
      assert.ok(
        rendered.captureCharFrame().includes("Recovered task"),
        rendered.captureCharFrame(),
      );
    } finally {
      rendered.renderer.destroy();
      await cleanup?.();
    }
  });
});
