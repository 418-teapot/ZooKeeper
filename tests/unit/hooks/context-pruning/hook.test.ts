import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createV1Adapter } from "../../../../src/adapters/opencode/adapter.js";
import type {
  ContextPruningConfig,
  ModeProfile,
} from "../../../../src/core/config-types.js";
import {
  type HostAdapter,
  type HostMessage,
  project,
} from "../../../../src/core/context/lens.js";
import {
  contextPruningTransformHandler,
  handleContextPruning,
} from "../../../../src/core/context/pipeline.js";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../../../src/core/context/runtime.js";
import { contentFingerprint } from "../../../../src/core/context/spanhash.js";
import { markKey } from "../../../../src/core/context/state.js";
import { createStateStore } from "../../../../src/core/context/store.js";
import type { Capabilities } from "../../../../src/core/ports/index.js";
import type {
  ToastPayload,
  ToolHost,
} from "../../../../src/core/ports/tool-host.js";
import { unit } from "../../../../src/hooks/context-pruning/index.js";
import { REGISTRY } from "../../../../src/registry.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";
import {
  assembleForTest,
  composeForTest,
  facts,
} from "../../../testkits/compose.js";
import { permitFor } from "../../../testkits/context-runtime.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const adapter = createV1Adapter();
const storeDir = makeTmpDir("zoo-context-hook");
const store = createStateStore(storeDir);
let runtime: ContextRuntime = createContextRuntime(store);

const SESSION_IDS = [
  "sess-permit-undef",
  "sess-compress-on",
  "sess-compress-off",
  "sess-lapsed",
  "sess-toast-info",
  "sess-toast-warning",
  "sess-toast-noui",
  "sess-uncommitted-throw",
  "sess-uncommitted-write",
  "sess-pure-mock",
];

beforeEach(() => {
  runtime = createContextRuntime(store);
});

afterEach(() => {
  for (const sid of SESSION_IDS) store.delete(sid);
  _resetForTesting();
});

after(() => {
  rmSync(storeDir, { recursive: true, force: true });
});

function msg(
  role: string,
  id: string,
  text: string,
  sessionID?: string,
  tokens?: { input?: number; output?: number },
) {
  return {
    info: {
      role,
      id,
      ...(sessionID ? { sessionID } : {}),
      ...(tokens ? { tokens } : {}),
    },
    parts: [{ type: "text", text }],
  };
}

const NUDGE_LIMIT = 200_000;
const NUDGE_CFG: ContextPruningConfig = {
  activeMessages: 2,
  activeTokens: 0,
  compress: { thresholdTokens: 0 },
  nudge: {
    minContext: "60%",
    minContextCap: 200_000,
    maxContext: "80%",
    maxContextCap: 300_000,
    growthContext: "5%",
    growthContextCap: 10_000,
  },
};

function nudgeMessages(sessionID: string, input: number) {
  return [
    msg("user", "u1", "hello", sessionID),
    msg("assistant", "a1", "x".repeat(200), undefined, { input, output: 100 }),
    msg("user", "u2", "again", sessionID),
    msg("assistant", "a2", "done"),
  ];
}

describe("unit.create enablement and permit guard", () => {
  it("contributes transform handler and propagates compress tool enablement", async () => {
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: ["context-pruning"],
      tools: ["compress"],
      commands: [],
    };
    const host: ToolHost = {
      fetchHistory: async () => project([], []),
      notify: async () => {},
      toast: () => {},
    };
    const assembly = assembleForTest(profile, REGISTRY, {
      limits: {},
      contextConfig: NUDGE_CFG,
      directory: "/tmp/zoo",
      resolveAgent: () => undefined,
      adapter,
      contextRuntime: runtime,
      toolHost: host,
    });
    const selected = [...assembly.selection.report.selected];
    assert.ok(
      selected.indexOf("context-pruning") < selected.indexOf("compress"),
    );
    assert.equal(assembly.composed.transform.length, 1);

    runtime.setModelLimit(permitFor("sess-compress-on"), NUDGE_LIMIT, "m");
    await assembly.composed.transform[0].handle(
      { messages: nudgeMessages("sess-compress-on", 140_000) },
      "sess-compress-on",
      permitFor("sess-compress-on"),
    );
    const withCompress = {
      messages: nudgeMessages("sess-compress-on", 150_000),
    };
    await assembly.composed.transform[0].handle(
      withCompress,
      "sess-compress-on",
      permitFor("sess-compress-on"),
    );
    assert.equal(
      withCompress.messages[withCompress.messages.length - 1]?.info.id,
      "zoo-nudge",
    );

    const disabled = unit.create(
      {
        limits: {},
        contextConfig: NUDGE_CFG,
        directory: "/tmp/zoo",
        resolveAgent: () => undefined,
        adapter,
        contextRuntime: runtime,
      },
      facts({ tools: [] }),
    );
    runtime.setModelLimit(permitFor("sess-compress-off"), NUDGE_LIMIT, "m");
    await disabled.transform[0].handle(
      { messages: nudgeMessages("sess-compress-off", 140_000) },
      "sess-compress-off",
      permitFor("sess-compress-off"),
    );
    const noCompress = {
      messages: nudgeMessages("sess-compress-off", 150_000),
    };
    await disabled.transform[0].handle(
      noCompress,
      "sess-compress-off",
      permitFor("sess-compress-off"),
    );
    assert.equal(noCompress.messages.length, 4);
  });

  it("ignores transform calls when permit is undefined", async () => {
    const contributions = unit.create(
      {
        limits: {},
        contextConfig: {},
        directory: "/tmp/zoo",
        resolveAgent: () => undefined,
        adapter,
        contextRuntime: runtime,
      },
      facts({ tools: ["compress"] }),
    );
    const original = [msg("user", "u1", "hi", "sess-permit-undef")];
    const output = { messages: original };
    await contributions.transform[0].handle(
      output,
      "sess-permit-undef",
      undefined,
    );
    assert.equal(output.messages, original);
    assert.equal(runtime.roundView("sess-permit-undef"), undefined);
  });

  it("is skipped fail-closed when adapter/contextRuntime are undefined", () => {
    const deps: Partial<Capabilities> = {
      limits: {},
      contextConfig: {},
      directory: "/tmp/zoo",
      resolveAgent: () => undefined,
    };
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: ["context-pruning"],
      tools: [],
      commands: [],
    };
    const result = composeForTest(profile, [unit], deps);
    assert.deepEqual(result.transform, []);
    assert.deepEqual(result.report.skipped, [
      { name: "context-pruning", missing: ["adapter", "contextRuntime"] },
    ]);
  });
});

describe("pipeline wiring and boundary guards", () => {
  for (const [label, input] of [
    ["null", null],
    ["undefined", undefined],
    ["empty array", []],
  ] as const) {
    it(`is a no-op for ${label} messages`, async () => {
      const result = await contextPruningTransformHandler(
        runtime,
        permitFor("sess-lapsed"),
        adapter,
        input,
        {},
      );
      assert.deepEqual(result, input);
    });
  }

  it("is a no-op for a lapsed permit", async () => {
    const messages = [msg("user", "u1", "hi", "sess-lapsed")];
    const controller = new AbortController();
    controller.abort();
    const result = await contextPruningTransformHandler(
      runtime,
      permitFor("sess-lapsed", controller.signal),
      adapter,
      messages,
      {},
    );
    assert.equal(result, messages);
    assert.equal(runtime.roundView("sess-lapsed"), undefined);
  });

  for (const [sessionID, tokens, level, match] of [
    ["sess-toast-info", 150_000, "info", /75%/],
    ["sess-toast-warning", 180_000, "warning", /90%/],
  ] as const) {
    it(`routes ${level} nudge toast through toolHost`, async () => {
      runtime.setModelLimit(permitFor(sessionID), NUDGE_LIMIT, "test-model");
      const calls: Array<{ sessionId: string } & ToastPayload> = [];
      const toolHost: ToolHost = {
        fetchHistory: async () => project([], []),
        notify: async () => {},
        toast: (sid, t) => calls.push({ sessionId: sid, ...t }),
      };
      await handleContextPruning(
        runtime,
        permitFor(sessionID),
        { messages: nudgeMessages(sessionID, tokens - 10_000) },
        NUDGE_CFG,
        toolHost,
        true,
        adapter,
      );
      await handleContextPruning(
        runtime,
        permitFor(sessionID),
        { messages: nudgeMessages(sessionID, tokens) },
        NUDGE_CFG,
        toolHost,
        true,
        adapter,
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].sessionId, sessionID);
      assert.equal(calls[0].source, "context-pruning");
      assert.equal(calls[0].level, level);
      assert.match(calls[0].text, match);
    });
  }

  it("injects nudge without throwing when toolHost omits toast", async () => {
    const sessionID = "sess-toast-noui";
    runtime.setModelLimit(permitFor(sessionID), NUDGE_LIMIT, "test-model");
    const toolHost: ToolHost = {
      fetchHistory: async () => project([], []),
      notify: async () => {},
    };
    await handleContextPruning(
      runtime,
      permitFor(sessionID),
      { messages: nudgeMessages(sessionID, 140_000) },
      NUDGE_CFG,
      toolHost,
      true,
      adapter,
    );
    const out = { messages: nudgeMessages(sessionID, 150_000) };
    await handleContextPruning(
      runtime,
      permitFor(sessionID),
      out,
      NUDGE_CFG,
      toolHost,
      true,
      adapter,
    );
    assert.equal(out.messages[out.messages.length - 1]?.info.id, "zoo-nudge");
  });

  it("rolls back uncommitted round on materialize throw and logs handler_crashed on write failure", async () => {
    const throwSid = "sess-uncommitted-throw";
    const msgs = [msg("user", "u1", "do it", throwSid)];
    const before = structuredClone(msgs);
    const throwing: HostAdapter<unknown> = {
      ...adapter,
      materialize() {
        throw new Error("host rejected the render");
      },
    };
    await assert.rejects(
      () =>
        contextPruningTransformHandler(
          runtime,
          permitFor(throwSid),
          throwing,
          msgs,
          {},
        ),
      /host rejected the render/,
    );
    assert.deepEqual(msgs, before);
    assert.equal(runtime.roundView(throwSid), undefined);

    const writeSid = "sess-uncommitted-write";
    const lockDir = join(storeDir, `.${writeSid}.json.tmp`);
    mkdirSync(lockDir);
    try {
      const watermark = _getBufferForTesting().length;
      const out = { messages: [msg("user", "u1", "do it", writeSid)] };
      await handleContextPruning(
        runtime,
        permitFor(writeSid),
        out,
        {},
        undefined,
        false,
        adapter,
      );
      const failures = _getBufferForTesting()
        .slice(watermark)
        .filter((e) => e.event === "handler_crashed");
      assert.equal(failures.length, 1);
      assert.equal(failures[0].handler, "contextPruning");
      assert.match(String(failures[0].error), /本次修改未生效/);
      assert.equal(String(failures[0].error).includes(storeDir), false);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it("threads pure adapter returns without mutating input array", async () => {
    const sessionID = "sess-pure-mock";
    const state = runtime.read(permitFor(sessionID), (draft) => draft);
    state?.marks.set(markKey(1, 0), {
      anchorOrdinal: 1,
      regionIndex: 0,
      content: "tool output",
      contentHash: contentFingerprint("tool output"),
      contentTokens: 100,
      effective: true,
      markedAt: 1000,
    });
    interface MockMessage {
      id: string;
      sessionId: string;
      text: string;
    }
    const pureAdapter: HostAdapter<MockMessage[]> = {
      history: (msgs) =>
        project(
          msgs.map(
            (m, idx): HostMessage => ({
              role: idx % 2 === 0 ? "user" : "assistant",
              hidden: false,
              regions: [{ kind: "content", get: () => m.text }],
            }),
          ),
          [],
        ),
      applyEdits: (msgs, edits) =>
        msgs.map((m, idx) => ({
          ...m,
          text: `${edits.some((e) => e.messageOrdinal === idx) ? "[edit]" : ""}${m.text}(applied)`,
        })),
      materialize: (msgs, plan) =>
        plan.map((entry) =>
          entry.kind === "summary"
            ? { id: "summary", sessionId: sessionID, text: entry.text }
            : {
                ...msgs[entry.ordinal],
                text: `${msgs[entry.ordinal].text}(view)`,
              },
        ),
      appendUserMessage: (msgs, id, sid, text) => [
        ...msgs,
        { id, sessionId: sid, text },
      ],
    };
    const original: MockMessage[] = [
      { id: "u1", sessionId: sessionID, text: "hello" },
      { id: "a1", sessionId: sessionID, text: "tool output" },
    ];
    const snapshot = structuredClone(original);
    const result = (await contextPruningTransformHandler(
      runtime,
      permitFor(sessionID),
      pureAdapter as HostAdapter<unknown>,
      original,
      { activeMessages: 0, activeTokens: 0, dedup: {}, purgeErrors: {} },
    )) as MockMessage[];
    assert.notEqual(result, original);
    assert.deepEqual(original, snapshot);
    assert.ok(result[1].text.includes("[edit]"));
    assert.ok(result[1].text.includes("(applied)"));
    assert.ok(result[1].text.includes("(view)"));
  });
});
