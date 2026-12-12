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
import { history } from "../../../../../src/adapters/opencode/history.js";
import {
  type ContextController,
  type ContextControllerDeps,
  createContextController,
} from "../../../../../src/adapters/opencode/tui/controller.js";
import type { CategoryInfo } from "../../../../../src/adapters/opencode/tui/subagent.js";
import type {
  OpenCodeAssistantPart,
  OpenCodeMessage,
  OpenCodeMetadataUsage,
  OpenCodeUserPart,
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
  parts?: unknown[],
  tokens?: OpenCodeMetadataUsage,
): OpenCodeMessage {
  if (role === "user") {
    return {
      id,
      role: "user",
      content: (parts ?? []) as OpenCodeUserPart[],
    };
  }
  return {
    id,
    role: "assistant",
    content: (parts ?? []) as OpenCodeAssistantPart[],
    ...(tokens ? { metadata: { __zooUsage: tokens } } : {}),
  };
}

function toolPart(
  input: string,
  output: string,
  callId = "call_default",
  tool = "bash",
): OpenCodeAssistantPart[] {
  return [
    {
      type: "tool-call",
      id: callId,
      name: tool,
      input,
      providerExecuted: true,
    },
    {
      type: "tool-result",
      id: callId,
      name: tool,
      result: { type: "text", value: output },
      providerExecuted: true,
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
        messages: async () => ({ data: [] }),
      },
    },
    contextConfig,
    state: {},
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
  messages: OpenCodeMessage[],
): ContextControllerDeps["client"] {
  return {
    session: {
      messages: async () => ({ data: messages }),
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
  ): { messages: OpenCodeMessage[]; hash: string; summary: string } {
    const inside0 = msg("user", "u0", [textPart("a".repeat(64))]);
    const inside1 = msg("user", "u1", [textPart("b".repeat(64))]);
    const outside0 = msg("user", "u2", [textPart("x")]);
    const outside1 = msg("user", "u3", [textPart("y")]);
    const messages = [inside0, inside1, outside0, outside1];
    const view = history(messages);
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
      assert.equal(cat.tool, 22);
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
      assert.equal(cat.tool, 102);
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
      assert.equal(cat.tool, 102);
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
        { input: 5, output: 10 },
      ),
    ];

    const { deps, frame, reset } = captureDeps(fakeClient(messages));
    reset();
    const controller = createContextController(deps);
    await controller.compute(SID);

    const cat = frame.categories[0] as CategoryInfo;
    assert.equal(cat.tool, 4);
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

function storageDirListing(): string[] {
  const dir = storageDir();
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
