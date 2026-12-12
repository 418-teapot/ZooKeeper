import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import {
  history,
  sessionMessagesToRequestMessages,
} from "../../../../../src/adapters/opencode/history.js";
import {
  type ContextController,
  type ContextControllerDeps,
  createContextController,
} from "../../../../../src/adapters/opencode/tui/controller.js";
import type { CategoryInfo } from "../../../../../src/adapters/opencode/tui/subagent.js";
import type {
  OpenCodeMetadataUsage,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "../../../../../src/adapters/opencode/types.js";
import type { ContextPruningConfig } from "../../../../../src/core/config-types.js";
import {
  computeSpanHash,
  contentFingerprint,
} from "../../../../../src/core/context/spanhash.js";

function storageDir(): string {
  return join(homedir(), ".zoo", "storage");
}

function statePath(sessionId: string): string {
  return join(storageDir(), `${sessionId}.json`);
}

function writeStateFile(sessionId: string, payload: unknown): void {
  mkdirSync(storageDir(), { recursive: true });
  const path = statePath(sessionId);
  const tmp = join(storageDir(), `.${sessionId}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tmp, path);
}

function textPart(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

function msg(
  role: "user" | "assistant",
  id: string,
  parts?: Array<{ type: "text"; text: string } | SessionMessageAssistantTool>,
  tokens?: OpenCodeMetadataUsage,
): SessionMessageInfo {
  if (role === "user") {
    const text = (parts ?? [])
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
    return {
      id,
      type: "user",
      time: { created: 0 },
      text,
    };
  }
  const content: SessionMessageAssistant["content"] =
    parts && parts.length > 0 ? parts : [{ type: "text", text: "ok" }];
  return {
    id,
    type: "assistant",
    agent: "dolphin",
    model: { providerID: "anthropic", id: "claude-sonnet" },
    time: { created: 0 },
    content,
    ...(tokens
      ? {
          tokens: {
            input: tokens.input ?? 0,
            output: tokens.output ?? 0,
            reasoning: tokens.reasoning ?? 0,
            cache: {
              read: tokens.cache?.read ?? 0,
              write: tokens.cache?.write ?? 0,
            },
          },
        }
      : {}),
  };
}

function toolPart(
  input: string,
  output: string,
  callId = "call_default",
  tool = "bash",
): SessionMessageAssistantTool[] {
  return [
    {
      type: "tool",
      id: callId,
      name: tool,
      executed: true,
      time: { created: 0 },
      state: {
        status: "completed",
        input: { cmd: input },
        content: [{ type: "text", text: output }],
      },
    },
  ];
}

interface SignalFrame {
  cache: string[];
  categories: Array<CategoryInfo | null>;
  error: boolean[];
  trendLabel: Array<string | null>;
  trend: Array<number | null>;
  cumulative: string[];
  detail: Array<unknown>;
  loaded: boolean[];
}

function captureDeps(
  client?: ContextControllerDeps["client"],
  contextConfig: ContextPruningConfig = {},
): {
  deps: ContextControllerDeps;
  frame: SignalFrame;
  reset(): void;
} {
  const frame: SignalFrame = {
    cache: [],
    categories: [],
    error: [],
    trendLabel: [],
    trend: [],
    cumulative: [],
    detail: [],
    loaded: [],
  };

  const deps: ContextControllerDeps = {
    client: client ?? {
      session: {
        context: async () => [],
      },
    },
    contextConfig,
    state: { session: { get: () => undefined } },
    setCache: (v) => {
      frame.cache.push(v);
    },
    setCategories: (v) => {
      frame.categories.push(v);
    },
    setError: (v) => {
      frame.error.push(v);
    },
    setTrendLabel: (v) => {
      frame.trendLabel.push(v);
    },
    setTrend: (v) => {
      frame.trend.push(v);
    },
    setCumulative: (v) => {
      frame.cumulative.push(v);
    },
    setDetail: (v) => {
      frame.detail.push(v);
    },
    setLoaded: (v) => {
      frame.loaded.push(v);
    },
  };

  return {
    deps,
    frame,
    reset(): void {
      frame.cache.length = 0;
      frame.categories.length = 0;
      frame.error.length = 0;
      frame.trendLabel.length = 0;
      frame.trend.length = 0;
      frame.cumulative.length = 0;
      frame.detail.length = 0;
      frame.loaded.length = 0;
    },
  };
}

function fakeClient(
  messages: SessionMessageInfo[],
): ContextControllerDeps["client"] {
  return {
    session: {
      context: async () => messages,
    },
  };
}

describe("raw view pass-through", () => {
  const SID = "tui-ctrl-raw-001";
  const statePath = join(storageDir(), `${SID}.json`);

  beforeEach(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });
  after(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });

  it("returns empty categories + '—' cache when the transcript has no assistant tokens", async () => {
    const { deps, frame, reset } = captureDeps(
      fakeClient([msg("user", "u0", [textPart("hello world")])]),
    );
    reset();
    const controller = createContextController(deps);
    await controller.compute(SID);

    assert.equal(frame.categories.length, 1);
    const cat = frame.categories[0];
    assert.ok(cat, "expected a category update from compute");
    assert.equal(cat.user, 3);
    assert.equal(cat.assistant, 0);
    assert.equal(cat.tool, 0);
    assert.equal(cat.total, 3);
    assert.equal(cat.system, 0);

    assert.deepEqual(frame.cache, ["—"]);
    assert.deepEqual(frame.trendLabel, [null]);
    assert.deepEqual(frame.trend, [null]);

    assert.equal(frame.detail.length, 1);
    const detail = frame.detail[0] as {
      cacheRead: number;
      input: number;
      output: number;
      total: number;
    };
    assert.deepEqual(detail, {
      cacheRead: 0,
      input: 0,
      output: 0,
      total: 0,
    });

    assert.deepEqual(frame.cumulative, ["—"]);

    assert.deepEqual(frame.loaded, [true]);
    assert.deepEqual(frame.error, [false]);
  });

  it("treats a missing state file the same as an empty one (no fold branch)", async () => {
    writeStateFile(SID, {
      schema: 2,
      blocks: {},
      marks: {},
      lastUpdated: new Date().toISOString(),
    });
    try {
      const { deps, frame, reset } = captureDeps(
        fakeClient([msg("user", "u0", [textPart("hello world")])]),
      );
      reset();
      const controller = createContextController(deps);
      await controller.compute(SID);

      assert.equal(frame.categories.length, 1);
      const cat = frame.categories[0];
      assert.ok(cat, "expected a category update from compute");
      assert.equal(cat.user, 3);
      assert.equal(cat.assistant, 0);
      assert.equal(cat.tool, 0);
      assert.equal(cat.total, 3);
    } finally {
      if (existsSync(statePath)) rmSync(statePath);
    }
  });
});

describe("folded view panel data", () => {
  const SID = "tui-ctrl-fold-001";
  const statePath = join(storageDir(), `${SID}.json`);

  after(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });

  function transcriptWithBlock(
    coverStart: number,
    coverEnd: number,
  ): { messages: SessionMessageInfo[]; hash: string; summary: string } {
    const inside0 = msg("user", "u0", [textPart("a".repeat(64))]);
    const inside1 = msg("user", "u1", [textPart("b".repeat(64))]);
    const outside0 = msg("user", "u2", [textPart("x")]);
    const outside1 = msg("user", "u3", [textPart("y")]);
    const messages = [inside0, inside1, outside0, outside1];
    const view = history(sessionMessagesToRequestMessages(messages));
    const hash = computeSpanHash(view, coverStart, coverEnd);
    const summary = "fold summary";
    return { messages, hash, summary };
  }

  it("panel-total is smaller than the raw total when an active block covers heavy messages", async () => {
    const rawMessages = transcriptWithBlock(0, 2).messages;
    const rawControl = captureDeps(fakeClient(rawMessages));
    rawControl.reset();
    const rawController = createContextController(rawControl.deps);
    await rawController.compute(SID);

    const rawTotal = rawControl.frame.categories[0]?.total ?? 0;
    assert.ok(rawTotal > 0, "raw total should be positive");

    const { hash, summary } = transcriptWithBlock(0, 2);
    writeStateFile(SID, {
      schema: 2,
      blocks: {
        1: {
          start: 0,
          end: 2,
          summary,
          spanHash: hash,
          active: true,
          compressedTokens: 100,
          summaryTokens: 10,
          createdAt: Date.now(),
        },
      },
      marks: {},
      lastUpdated: new Date().toISOString(),
    });

    try {
      const { deps, frame, reset } = captureDeps(fakeClient(rawMessages));
      reset();
      const controller = createContextController(deps);
      await controller.compute(SID);

      const foldedTotal = frame.categories[0]?.total ?? 0;
      assert.ok(
        foldedTotal < rawTotal,
        `folded total (${foldedTotal}) should be smaller than raw total (${rawTotal})`,
      );
      assert.equal(frame.categories.length, 1);
      assert.deepEqual(frame.loaded, [true]);
      assert.deepEqual(frame.error, [false]);
    } finally {
      if (existsSync(statePath)) rmSync(statePath);
    }
  });
});

describe("effective prune marks over storage", () => {
  const SID = "tui-ctrl-marks-001";
  const statePath = join(storageDir(), `${SID}.json`);

  const OPEN_PROTECTION: ContextPruningConfig = {
    activeMessages: 0,
    activeTokens: 0,
    compress: {},
  };

  const output = "z".repeat(400);
  const messages = [
    msg("user", "u0", [textPart("x")]),
    msg("assistant", "a0", toolPart("echo hi", output, "call_1"), {
      input: 500,
      output: 100,
    }),
  ];

  after(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });

  it("counts a pruned tool output as input plus placeholder", async () => {
    writeStateFile(SID, {
      schema: 2,
      blocks: {},
      marks: {
        "1:1": {
          anchorOrdinal: 1,
          regionIndex: 1,
          content: output,
          contentHash: contentFingerprint(output),
          effective: true,
          markedAt: 123,
        },
      },
      lastUpdated: new Date().toISOString(),
    });

    try {
      const { deps, frame, reset } = captureDeps(
        fakeClient(messages),
        OPEN_PROTECTION,
      );
      reset();
      const controller = createContextController(deps);
      await controller.compute(SID);

      assert.equal(frame.categories.length, 1);
      const cat = frame.categories[0] as CategoryInfo;
      assert.equal(cat.tool, 25);
      assert.equal(cat.total, 600);
      assert.deepEqual(frame.loaded, [true]);
      assert.deepEqual(frame.error, [false]);
    } finally {
      if (existsSync(statePath)) rmSync(statePath);
    }
  });

  it("keeps a protected effective mark's stored output", async () => {
    writeStateFile(SID, {
      schema: 2,
      blocks: {},
      marks: {
        "1:1": {
          anchorOrdinal: 1,
          regionIndex: 1,
          content: output,
          contentHash: contentFingerprint(output),
          effective: true,
          markedAt: 123,
        },
      },
      lastUpdated: new Date().toISOString(),
    });

    try {
      const { deps, frame, reset } = captureDeps(fakeClient(messages), {
        activeMessages: 1,
        activeTokens: 0,
        compress: {},
      });
      reset();
      const controller = createContextController(deps);
      await controller.compute(SID);

      const cat = frame.categories[0] as CategoryInfo;
      assert.equal(cat.tool, 105);
    } finally {
      if (existsSync(statePath)) rmSync(statePath);
    }
  });

  it("overlays no effective mark without a protection map", async () => {
    writeStateFile(SID, {
      schema: 2,
      blocks: {},
      marks: {
        "1:1": {
          anchorOrdinal: 1,
          regionIndex: 1,
          content: output,
          contentHash: contentFingerprint(output),
          effective: true,
          markedAt: 123,
        },
      },
      lastUpdated: new Date().toISOString(),
    });

    try {
      const { deps, frame, reset } = captureDeps(fakeClient(messages));
      reset();
      const controller = createContextController(deps);
      await controller.compute(SID);

      const cat = frame.categories[0] as CategoryInfo;
      assert.equal(cat.tool, 105);
    } finally {
      if (existsSync(statePath)) rmSync(statePath);
    }
  });
});

describe("category breakdown numeric shape", () => {
  const SID = "tui-ctrl-num-001";
  const statePath = join(storageDir(), `${SID}.json`);

  beforeEach(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });
  after(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });

  it("partition is exact: user + assistant + tool + system == total", async () => {
    const messages = [
      msg("user", "u0", [textPart("hello world")]),
      msg("assistant", "a0", [], { input: 5, output: 10 }),
      msg("user", "u1", [textPart("tool-call-output")]),
    ];

    const { deps, frame, reset } = captureDeps(fakeClient(messages));
    reset();
    const controller = createContextController(deps);
    await controller.compute(SID);

    assert.equal(frame.categories.length, 1);
    const cat = frame.categories[0] as CategoryInfo;
    assert.equal(typeof cat, "object");
    assert.equal(typeof cat.user, "number");
    assert.equal(typeof cat.assistant, "number");
    assert.equal(typeof cat.tool, "number");
    assert.equal(typeof cat.system, "number");
    assert.equal(typeof cat.total, "number");

    assert.equal(
      cat.user + cat.assistant + cat.tool + cat.system,
      cat.total,
      `partition broken: ${cat.user} + ${cat.assistant} + ${cat.tool} + ${cat.system} !== ${cat.total}`,
    );

    assert.equal(cat.user, 7);
    assert.equal(cat.assistant, 10);
    assert.equal(cat.tool, 0);
    assert.equal(cat.total, 19);
    assert.equal(cat.system, 2);
  });

  it("tool category sums the input+output heuristic across tool parts", async () => {
    const messages = [
      msg("user", "u0", [textPart("a")]),
      msg(
        "assistant",
        "a0",
        [
          ...toolPart("xyz", "abc", "call_1"),
          ...toolPart("xyzw", "abcd", "call_2"),
        ],
        { input: 15, output: 10 },
      ),
    ];

    const { deps, frame, reset } = captureDeps(fakeClient(messages));
    reset();
    const controller = createContextController(deps);
    await controller.compute(SID);

    const cat = frame.categories[0] as CategoryInfo;
    assert.equal(cat.tool, 10);
    assert.equal(cat.user + cat.assistant + cat.tool + cat.system, cat.total);
  });
});

describe("read-only semantics", () => {
  const SID = "tui-ctrl-ro-001";
  const statePath = join(storageDir(), `${SID}.json`);

  beforeEach(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });
  afterEach(() => {
    if (existsSync(statePath)) rmSync(statePath);
  });

  it("compute leaves a pre-existing state file's byte content unchanged", async () => {
    const contentBefore = {
      schema: 2,
      blocks: {
        1: {
          start: 0,
          end: 2,
          summary: "untouched summary",
          spanHash: "deadbeef",
          active: true,
          compressedTokens: 50,
          summaryTokens: 10,
          createdAt: 1234567890,
        },
      },
      marks: {},
      lastUpdated: "2026-01-01T00:00:00.000Z",
    };
    writeStateFile(SID, contentBefore);
    const bytesBefore = readFileSync(statePath);

    const messages = [
      msg("user", "u0", [textPart("a")]),
      msg("assistant", "a0", [], { input: 1, output: 2 }),
    ];
    const { deps, frame, reset } = captureDeps(fakeClient(messages));
    reset();
    const controller: ContextController = createContextController(deps);
    await controller.compute(SID);

    assert.deepEqual(frame.loaded, [true]);
    assert.deepEqual(frame.error, [false]);

    const bytesAfter = readFileSync(statePath);
    assert.equal(
      bytesAfter.length,
      bytesBefore.length,
      "state file length changed — store.save was called",
    );
    assert.ok(
      bytesAfter.equals(bytesBefore),
      "state file content changed — store.save was called",
    );

    const parsed = JSON.parse(bytesAfter.toString("utf8")) as {
      lastUpdated: string;
      blocks: Record<string, { summary: string; createdAt: number }>;
    };
    assert.equal(parsed.lastUpdated, contentBefore.lastUpdated);
    assert.equal(
      parsed.blocks["1"]?.summary,
      contentBefore.blocks["1"]?.summary,
    );
    assert.equal(
      parsed.blocks["1"]?.createdAt,
      contentBefore.blocks["1"]?.createdAt,
    );
  });

  it("scheduleRefresh + dispose leave the storage directory unchanged", async () => {
    const dirBefore = storageDirListing();

    const messages = [
      msg("user", "u0", [textPart("a")]),
      msg("assistant", "a0", [], { input: 1, output: 2 }),
    ];
    const { deps, frame, reset } = captureDeps(fakeClient(messages));
    reset();
    const controller = createContextController(deps);

    await controller.compute(SID);
    await controller.fetchSessionMessages(SID);
    controller.scheduleRefresh(SID);
    controller.dispose();

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2_100);
    });

    assert.deepEqual(frame.loaded, [true]);
    assert.deepEqual(frame.error, [false]);

    const dirAfter = storageDirListing();
    assert.deepEqual(dirAfter, dirBefore);
  });
});

describe("OpenCode 2 client.session.context and cumulative/trend stats", () => {
  it("calls client.session.context({ sessionID }) directly and reads state.session.get tokens", async () => {
    const requested: Array<{ sessionID: string }> = [];
    const messages: SessionMessageInfo[] = [
      msg("user", "u0", [textPart("hello")]),
      msg("assistant", "a0", [textPart("hi")], {
        input: 100,
        output: 20,
        cache: { read: 100, write: 0 },
      }),
      msg("assistant", "a1", [textPart("again")], {
        input: 50,
        output: 30,
        cache: { read: 150, write: 0 },
      }),
    ];
    const { deps, frame, reset } = captureDeps({
      session: {
        context: async (input) => {
          requested.push(input);
          return messages;
        },
      },
    });
    deps.state = {
      session: {
        get: (id: string) =>
          id === "ses-v2"
            ? {
                tokens: {
                  input: 100,
                  cache: { read: 300, write: 0 },
                },
              }
            : undefined,
      },
    };
    reset();

    const controller = createContextController(deps);
    await controller.compute("ses-v2");

    assert.deepEqual(requested, [{ sessionID: "ses-v2" }]);
    assert.deepEqual(frame.error, [false]);
    assert.deepEqual(frame.loaded, [true]);
    assert.deepEqual(frame.cache, ["75.0%"]);
    assert.deepEqual(frame.cumulative, ["75.0%"]);
    assert.deepEqual(frame.trendLabel, ["↑25.0%"]);
    assert.deepEqual(frame.trend, [25]);
    assert.deepEqual(frame.detail, [
      { cacheRead: 250, input: 150, output: 50, total: 450 },
    ]);
  });

  it("ignores legacy { data } envelope and sets error=true when client.session.context rejects", async () => {
    const wrapped = captureDeps({
      session: {
        context: async () =>
          ({
            data: [msg("user", "u0", [textPart("wrapped")])],
          }) as never,
      },
    });
    wrapped.reset();
    const wrappedCtrl = createContextController(wrapped.deps);
    assert.deepEqual(await wrappedCtrl.fetchSessionMessages("ses-wrap"), []);

    const { deps, frame, reset } = captureDeps({
      session: {
        context: async () => {
          throw new Error("context unavailable");
        },
      },
    });
    reset();

    const controller = createContextController(deps);
    await controller.compute("ses-err");

    assert.deepEqual(frame.error, [true]);
    assert.deepEqual(frame.loaded, []);
  });
});

describe("session switch debounce and cancel", () => {
  it("cancels a pending scheduleRefresh('ses-1') when compute('ses-2') runs", async () => {
    const requested: string[] = [];
    const { deps, frame, reset } = captureDeps({
      session: {
        context: async ({ sessionID }) => {
          requested.push(sessionID);
          if (sessionID === "ses-1") {
            return [
              msg("user", "u1", [textPart("one")]),
              msg("assistant", "a1", [textPart("r1")], {
                input: 10,
                output: 5,
                cache: { read: 0, write: 0 },
              }),
            ];
          }
          return [
            msg("user", "u2", [textPart("two")]),
            msg("assistant", "a2", [textPart("r2")], {
              input: 50,
              output: 10,
              cache: { read: 150, write: 0 },
            }),
          ];
        },
      },
    });
    reset();

    const controller = createContextController(deps);
    controller.scheduleRefresh("ses-1");
    await controller.compute("ses-2");

    assert.deepEqual(requested, ["ses-2"]);
    assert.deepEqual(frame.cache, ["75.0%"]);

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2_100);
    });

    assert.deepEqual(requested, ["ses-2"]);
    assert.deepEqual(frame.cache, ["75.0%"]);
  });

  it("cancel() clears pending debounce and drops in-flight compute results", async () => {
    let resolveInFlight!: (value: SessionMessageInfo[]) => void;
    const requested: string[] = [];
    const { deps, frame, reset } = captureDeps({
      session: {
        context: ({ sessionID }) => {
          requested.push(sessionID);
          if (requested.length === 1) {
            return new Promise<SessionMessageInfo[]>((resolve) => {
              resolveInFlight = resolve;
            });
          }
          return Promise.resolve([msg("user", "u2", [textPart("late")])]);
        },
      },
    });
    reset();

    const controller = createContextController(deps);
    const pending = controller.compute("ses-1");
    controller.scheduleRefresh("ses-1");
    controller.cancel();

    resolveInFlight([msg("user", "u1", [textPart("stale")])]);
    await pending;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 2_100);
    });

    assert.deepEqual(requested, ["ses-1"]);
    assert.deepEqual(frame.loaded, []);
    assert.deepEqual(frame.categories, []);
  });
});

function storageDirListing(): string[] {
  const dir = storageDir();
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
