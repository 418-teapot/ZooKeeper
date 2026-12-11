import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  extractSubagentRuns,
  type PiHistoryEntry,
  rebuildSubagentRuns,
} from "../../../../src/adapters/pi/subagent-scan.js";
import {
  createRunRegistry,
  type RunRegistry,
} from "../../../../src/core/subagent/registry.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const _tmpDirs: string[] = [];

function makeFixtureDir(): string {
  const dir = makeTmpDir("zoo-subagent-scan");
  _tmpDirs.push(dir);
  return dir;
}

let _loggerDir: string;

let runs: RunRegistry = createRunRegistry();

beforeEach(() => {
  _resetForTesting();
  runs = createRunRegistry();
  _loggerDir = makeFixtureDir();
  initLogger("pi", { logDir: _loggerDir });
});

afterEach(() => {
  _resetForTesting();
  for (const dir of _tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function sessionFileText(sessionId: string, entries: PiHistoryEntry[]): string {
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-08-31T00:00:00.000Z",
    cwd: "/tmp",
  };
  const lines = [JSON.stringify(header)];
  for (const entry of entries) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: "msg",
        parentId: null,
        timestamp: "2026-08-31T00:00:00.000Z",
        message: entry.message,
      }),
    );
  }
  return lines.join("\n");
}

function writeSessionFile(
  dir: string,
  name: string,
  sessionId: string,
  entries: PiHistoryEntry[],
): string {
  const path = join(dir, name);
  writeFileSync(path, sessionFileText(sessionId, entries), "utf-8");
  return path;
}

function detailsPayload(sessionPath?: string): Record<string, unknown> {
  return sessionPath === undefined ? {} : { sessionPath };
}

function legacyDetailsPayload(facts: {
  runId?: string;
  childSession?: string;
  sessionPath?: string;
}): Record<string, unknown> {
  return {
    agent: "beaver",
    output: "ok",
    done: true,
    result: { kind: "ok", text: "ok" },
    ...facts,
  };
}

function scanWarns(): Array<Record<string, unknown>> {
  return _getBufferForTesting().filter((e) => e.hook === "subagent-scan");
}

function writeChildSessionWithStopReason(
  dir: string,
  name: string,
  sessionId: string,
  stopReason: string,
): string {
  const record = (message: Record<string, unknown>): string =>
    JSON.stringify({
      type: "message",
      id: "msg",
      parentId: null,
      timestamp: "2026-08-31T00:00:00.000Z",
      message,
    });
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-08-31T00:00:00.000Z",
      cwd: "/tmp",
    }),
    record({ role: "user", content: [{ type: "text", text: "go" }] }),
    record({
      role: "assistant",
      content: [{ type: "text", text: "working" }],
      stopReason: "toolUse",
    }),
    record({
      role: "toolResult",
      toolCallId: "mid",
      toolName: "read",
      content: [],
      isError: false,
    }),
    record({
      role: "assistant",
      content: [{ type: "text", text: "partial work" }],
      stopReason,
    }),
  ];
  const path = join(dir, name);
  writeFileSync(path, lines.join("\n"), "utf-8");
  return path;
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { type: "toolCall", id, name, arguments: args };
}

function assistantEntry(blocks: unknown[], timestamp?: number) {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "delegating…" }, ...blocks],
      ...(timestamp !== undefined ? { timestamp } : {}),
    },
  } as PiHistoryEntry;
}

function toolResultEntry(
  toolCallId: string,
  toolName: string,
  content: unknown[],
  overrides: { isError?: boolean; timestamp?: number; details?: unknown } = {},
) {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content,
      isError: overrides.isError ?? false,
      ...(overrides.timestamp !== undefined
        ? { timestamp: overrides.timestamp }
        : {}),
      ...(overrides.details !== undefined
        ? { details: overrides.details }
        : {}),
    },
  } as PiHistoryEntry;
}

describe("extractSubagentRuns — scan pi history for subagent calls", () => {
  it("maps a completed subagent call to a done run with agent/label/times", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [
            toolCall("call-1", "subagent", {
              agent: "beaver",
              description: "实现任务",
              prompt: "do it",
            }),
          ],
          1000,
        ),
        toolResultEntry("call-1", "subagent", [{ type: "text", text: "done" }]),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    const run = runs[0];
    assert.deepEqual(run, {
      id: "call-1",
      agent: "beaver",
      parentSession: "sess-1",
      status: "done",
      startedAt: 1000,
      endedAt: 1000,
      label: "实现任务",
    });
    assert.equal(run.error, undefined, "a done run carries no error");
  });

  it("maps an errored subagent call to an error run with the error text", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-2", "subagent", { agent: "spider" })],
          200,
        ),
        toolResultEntry(
          "call-2",
          "subagent",
          [{ type: "text", text: "exploded: network down" }],
          { isError: true },
        ),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "error");
    assert.equal(runs[0]?.error, "exploded: network down");
    assert.equal(runs[0]?.endedAt, 200);
  });

  it("maps an in-flight subagent call (no toolResult) to an aborted run", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-3", "subagent", { agent: "lynx" })],
          300,
        ),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "aborted");
    assert.equal(runs[0]?.startedAt, 300);
    assert.equal(
      runs[0]?.endedAt,
      300,
      "an interrupted run's endedAt falls back to its startedAt",
    );
    assert.equal(runs[0]?.error, undefined);
  });

  it("falls back to Date.now() for timestamps when the history carries none", () => {
    const before = Date.now();
    const runs = extractSubagentRuns(
      [
        assistantEntry([toolCall("call-4", "subagent", { agent: "mola" })]),
        toolResultEntry("call-4", "subagent", [{ type: "text", text: "ok" }]),
      ],
      "sess-1",
    );
    const after = Date.now();

    assert.equal(runs.length, 1);
    assert.ok(
      runs[0]?.startedAt !== undefined &&
        runs[0].startedAt >= before &&
        runs[0].startedAt <= after,
      "startedAt must fall back to the current time",
    );
    assert.equal(runs[0]?.endedAt, runs[0]?.startedAt);
  });

  it("ignores non-subagent tool calls and toolCall blocks without an id", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry([
          toolCall("call-5", "bash", { command: "ls" }),
          toolCall("call-6", "subagent", { agent: "eagle" }),
          { type: "toolCall", name: "subagent", arguments: { agent: "kiwi" } },
        ]),
        toolResultEntry("call-5", "bash", [{ type: "text", text: "ok" }]),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.id, "call-6");
    assert.equal(runs[0]?.agent, "eagle");
  });

  it("scopes all runs to the given parent session", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry([toolCall("call-7", "subagent", { agent: "beaver" })]),
        toolResultEntry("call-7", "subagent", [{ type: "text", text: "ok" }]),
      ],
      "sess-other",
    );
    assert.equal(runs[0]?.parentSession, "sess-other");
  });

  it("carries sessionPath from the reduced details payload", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-8", "subagent", { agent: "beaver" })],
          100,
        ),
        toolResultEntry("call-8", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload("/tmp/child-ses-8.jsonl"),
        }),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.id, "call-8");
    assert.equal(runs[0]?.sessionPath, "/tmp/child-ses-8.jsonl");
    assert.equal(runs[0]?.childSession, undefined);
    assert.equal(runs[0]?.status, "done");
  });

  it("carries a legacy details childSession when the file predates the reduction", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-8b", "subagent", { agent: "beaver" })],
          100,
        ),
        toolResultEntry("call-8b", "subagent", [{ type: "text", text: "ok" }], {
          details: legacyDetailsPayload({
            runId: "call-8b",
            childSession: "child-ses-8",
            sessionPath: "/tmp/child-ses-8.jsonl",
          }),
        }),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.childSession, "child-ses-8");
    assert.equal(runs[0]?.sessionPath, "/tmp/child-ses-8.jsonl");
  });

  it("uses the tool-call id as the run id even when legacy details carry a runId", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-9", "subagent", { agent: "lynx" })],
          200,
        ),
        toolResultEntry("call-9", "subagent", [{ type: "text", text: "ok" }], {
          details: legacyDetailsPayload({ runId: "other-run-9" }),
        }),
      ],
      "sess-1",
    );

    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.id, "call-9", "the tool-call id is the run id");
  });

  it("leaves the run id and session pointers absent when details is ill-shaped", () => {
    for (const details of [undefined, {}, "oops", 42, []]) {
      const runs = extractSubagentRuns(
        [
          assistantEntry([toolCall("call-10", "subagent", { agent: "mola" })]),
          toolResultEntry(
            "call-10",
            "subagent",
            [{ type: "text", text: "ok" }],
            { details },
          ),
        ],
        "sess-1",
      );
      assert.equal(runs.length, 1, `details=${String(details)}`);
      assert.equal(runs[0]?.id, "call-10");
      assert.equal(runs[0]?.childSession, undefined);
      assert.equal(runs[0]?.sessionPath, undefined);
    }
  });
});

describe("rebuildSubagentRuns — write scanned runs into the registry", () => {
  it("writes done and error runs into the registry for the session", () => {
    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("r1", "subagent", { agent: "beaver" })], 10),
        toolResultEntry("r1", "subagent", [{ type: "text", text: "ok" }]),
        assistantEntry([toolCall("r2", "subagent", { agent: "spider" })], 20),
        toolResultEntry("r2", "subagent", [{ type: "text", text: "boom" }], {
          isError: true,
        }),
      ],
      "sess-1",
      runs,
    );

    const seen = runs.topLevel("sess-1");
    assert.deepEqual(
      seen.map((r) => r.id),
      ["r1", "r2"],
    );
    assert.equal(seen[0]?.status, "done");
    assert.equal(seen[1]?.status, "error");
    assert.equal(seen[1]?.error, "boom");
  });

  it("writes interrupted runs as aborted with endedAt set", () => {
    rebuildSubagentRuns(
      [assistantEntry([toolCall("r1", "subagent", { agent: "lynx" })], 100)],
      "sess-1",
      runs,
    );
    const run = runs.get("r1");
    assert.equal(run?.status, "aborted");
    assert.equal(run?.endedAt, 100);
  });

  it("does not clobber an existing terminal entry on re-scan (idempotent)", () => {
    runs.start({
      id: "r1",
      agent: "beaver",
      parentSession: "sess-1",
      startedAt: 10,
    });
    runs.finish("r1", {
      status: "done",
      sessionPath: "/home/u/.pi/agent/sessions/x/s.jsonl",
    });
    const frozen = runs.get("r1");

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("r1", "subagent", { agent: "beaver" })], 10),
        toolResultEntry("r1", "subagent", [{ type: "text", text: "ok" }]),
      ],
      "sess-1",
      runs,
    );
    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("r1", "subagent", { agent: "beaver" })], 10),
        toolResultEntry("r1", "subagent", [{ type: "text", text: "ok" }]),
      ],
      "sess-1",
      runs,
    );

    const run = runs.get("r1");
    assert.equal(run?.status, "done");
    assert.equal(run?.sessionPath, "/home/u/.pi/agent/sessions/x/s.jsonl");
    assert.equal(runs.topLevel("sess-1").length, 1, "no duplicate entries");
    assert.equal(run?.endedAt, frozen?.endedAt, "terminal fields stay frozen");
  });

  it("publishes one terminal change per restored run and none on a re-scan", () => {
    const history = [
      assistantEntry([toolCall("r1", "subagent", { agent: "beaver" })], 10),
      toolResultEntry("r1", "subagent", [{ type: "text", text: "ok" }]),
      assistantEntry([toolCall("r2", "subagent", { agent: "spider" })], 20),
      toolResultEntry("r2", "subagent", [{ type: "text", text: "boom" }], {
        isError: true,
      }),
    ];
    const changes: Array<{
      runId: string;
      parentSession: string;
      status?: string;
    }> = [];
    const off = runs.subscribe((change) => {
      changes.push({ ...change, status: runs.get(change.runId)?.status });
    });
    rebuildSubagentRuns(history, "sess-1", runs);
    off();

    assert.deepEqual(
      changes,
      [
        { runId: "r1", parentSession: "sess-1", status: "done" },
        { runId: "r2", parentSession: "sess-1", status: "error" },
      ],
      "a restored run publishes exactly one already-terminal change",
    );

    let rescanned = 0;
    const offRescan = runs.subscribe(() => {
      rescanned += 1;
    });
    rebuildSubagentRuns(history, "sess-1", runs);
    offRescan();
    assert.equal(rescanned, 0, "a re-scan publishes nothing");
  });

  it("preserves an existing running entry when a scan reports it aborted", () => {
    runs.start({
      id: "r1",
      agent: "lynx",
      parentSession: "sess-1",
      startedAt: 10,
    });
    rebuildSubagentRuns(
      [assistantEntry([toolCall("r1", "subagent", { agent: "lynx" })], 10)],
      "sess-1",
      runs,
    );
    assert.equal(runs.get("r1")?.status, "running", "live run stays running");
  });
});

describe("rebuildSubagentRuns — recursive nested delegation rebuild", () => {
  it("rebuilds a single-level nested run (beaver → lynx)", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions", "cwd");
    mkdirSync(sessionsRoot, { recursive: true });

    const lynxPath = writeSessionFile(
      sessionsRoot,
      "child-ses-1.jsonl",
      "child-ses-1",
      [
        assistantEntry([toolCall("n1", "subagent", { agent: "lynx" })], 500),
        toolResultEntry("n1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ],
    );

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(lynxPath),
        }),
      ],
      "main",
      runs,
      { sessionsRoot: join(root, "sessions") },
    );

    const parent = runs.get("p1");
    assert.equal(parent?.status, "done");
    assert.equal(
      parent?.childSession,
      "child-ses-1",
      "the child session id is recovered from the sub-session file header",
    );
    assert.equal(parent?.sessionPath, lynxPath);

    const child = runs.get("n1");
    assert.equal(child?.status, "done");
    assert.equal(child?.agent, "lynx");
    assert.equal(child?.parentSession, "child-ses-1");
    assert.deepEqual(
      runs.childrenOf("p1").map((c) => c.id),
      ["n1"],
    );
    assert.deepEqual(
      runs.topLevel("main").map((r) => r.id),
      ["p1"],
    );
  });

  it("attaches nested children on a rebuild after a restart from sessionPath-only details", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions", "cwd");
    mkdirSync(sessionsRoot, { recursive: true });

    const lynxPath = writeSessionFile(
      sessionsRoot,
      "child-ses-1.jsonl",
      "child-ses-1",
      [
        assistantEntry([toolCall("n1", "subagent", { agent: "lynx" })], 500),
        toolResultEntry("n1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ],
    );
    const history = [
      assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
      toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(lynxPath),
      }),
    ];

    rebuildSubagentRuns(history, "main", runs, { sessionsRoot });
    runs = createRunRegistry();
    assert.equal(runs.get("p1"), undefined, "the wipe emptied the registry");
    rebuildSubagentRuns(history, "main", runs, { sessionsRoot });

    assert.equal(runs.get("p1")?.childSession, "child-ses-1");
    assert.deepEqual(
      runs.childrenOf("p1").map((c) => c.id),
      ["n1"],
      "the nested child re-attaches to its parent after the rescan",
    );
    assert.deepEqual(
      runs.topLevel("main").map((r) => r.id),
      ["p1"],
      "the nested child is not promoted to a top-level run",
    );
  });

  it("locates the nested session file by a legacy childSession when sessionPath is absent", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    const cwdDir = join(sessionsRoot, "cwd");
    mkdirSync(cwdDir, { recursive: true });

    writeSessionFile(cwdDir, "child-ses-1.jsonl", "child-ses-1", [
      assistantEntry([toolCall("n1", "subagent", { agent: "lynx" })], 500),
      toolResultEntry("n1", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(),
      }),
    ]);

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: legacyDetailsPayload({ childSession: "child-ses-1" }),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    const parent = runs.get("p1");
    assert.equal(parent?.childSession, "child-ses-1");
    assert.equal(parent?.sessionPath, undefined);
    assert.equal(runs.get("n1")?.status, "done");
    assert.equal(runs.get("n1")?.parentSession, "child-ses-1");
    assert.deepEqual(
      runs.childrenOf("p1").map((c) => c.id),
      ["n1"],
    );
  });

  it("prefers a persisted childSession over the sub-session file's header id", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    const mismatched = writeSessionFile(
      sessionsRoot,
      "child-ses-1.jsonl",
      "header-says-this",
      [
        assistantEntry([toolCall("n1", "subagent", { agent: "lynx" })], 500),
        toolResultEntry("n1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ],
    );
    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: legacyDetailsPayload({
            childSession: "persisted-child-1",
            sessionPath: mismatched,
          }),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    assert.equal(runs.get("p1")?.childSession, "persisted-child-1");
    assert.equal(runs.get("n1")?.parentSession, "persisted-child-1");
    assert.deepEqual(
      runs.childrenOf("p1").map((c) => c.id),
      ["n1"],
    );
  });

  it("sweeps the sessions root at most once across many pointer-less runs", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    const cwdDir = join(sessionsRoot, "cwd");
    mkdirSync(cwdDir, { recursive: true });

    const childIds = ["child-a", "child-b", "child-c"];
    for (const id of childIds) {
      writeSessionFile(cwdDir, `${id}.jsonl`, id, [
        assistantEntry(
          [toolCall(`r-${id}`, "subagent", { agent: "lynx" })],
          500,
        ),
        toolResultEntry(`r-${id}`, "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ]);
    }

    let rootScans = 0;
    let dirScans = 0;
    const indexIO = {
      readdirSync: (dir: string): string[] => {
        if (dir === sessionsRoot) {
          rootScans += 1;
          return ["cwd"];
        }
        dirScans += 1;
        return childIds.map((id) => `${id}.jsonl`);
      },
      readFileSync: (path: string, _encoding: "utf-8"): string => {
        const header =
          childIds.find((id) => path.endsWith(`/${id}.jsonl`)) ?? "";
        return JSON.stringify({
          type: "session",
          version: 3,
          id: header,
          timestamp: "2026-08-31T00:00:00.000Z",
          cwd: "/tmp",
        });
      },
    };

    const history = childIds.flatMap((id, i) => [
      assistantEntry(
        [toolCall(`p${i}`, "subagent", { agent: "beaver" })],
        i * 100,
      ),
      toolResultEntry(`p${i}`, "subagent", [{ type: "text", text: "ok" }], {
        details: legacyDetailsPayload({ childSession: id }),
      }),
    ]);
    rebuildSubagentRuns(history, "main", runs, { sessionsRoot, indexIO });

    for (const id of childIds) {
      assert.equal(runs.get(`r-${id}`)?.status, "done", `${id} rebuilt`);
      assert.deepEqual(
        runs.childrenOf(`p${childIds.indexOf(id)}`).map((c) => c.id),
        [`r-${id}`],
      );
    }
    assert.equal(
      rootScans,
      1,
      `the sessions root must be swept exactly once (got ${rootScans})`,
    );
    assert.equal(
      dirScans,
      1,
      `the cwd dir must be read exactly once (got ${dirScans})`,
    );
  });

  it("rebuilds a two-level nested chain (beaver → lynx → spider)", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    const cwdDir = join(sessionsRoot, "cwd");
    mkdirSync(cwdDir, { recursive: true });

    const spiderPath = writeSessionFile(
      cwdDir,
      "child-ses-2.jsonl",
      "child-ses-2",
      [
        assistantEntry([toolCall("g2", "subagent", { agent: "spider" })], 900),
        toolResultEntry("g2", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ],
    );

    writeSessionFile(cwdDir, "child-ses-1.jsonl", "child-ses-1", [
      assistantEntry([toolCall("n1", "subagent", { agent: "lynx" })], 500),
      toolResultEntry("n1", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(spiderPath),
      }),
    ]);

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(join(cwdDir, "child-ses-1.jsonl")),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    assert.equal(runs.get("p1")?.childSession, "child-ses-1");
    const middle = runs.get("n1");
    assert.equal(middle?.status, "done");
    assert.equal(middle?.agent, "lynx");
    assert.equal(middle?.childSession, "child-ses-2");
    assert.equal(middle?.parentSession, "child-ses-1");
    const leaf = runs.get("g2");
    assert.equal(leaf?.status, "done");
    assert.equal(leaf?.agent, "spider");
    assert.equal(leaf?.parentSession, "child-ses-2");

    assert.deepEqual(
      runs.childrenOf("p1").map((c) => c.id),
      ["n1"],
    );
    assert.deepEqual(
      runs.childrenOf("n1").map((c) => c.id),
      ["g2"],
    );
  });

  it("rebuilds the top-level run but skips the nested branch when details is missing", () => {
    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ],
      "main",
      runs,
      { sessionsRoot: join(makeFixtureDir(), "sessions") },
    );

    const run = runs.get("p1");
    assert.equal(run?.status, "done");
    assert.equal(run?.childSession, undefined);
    assert.equal(run?.sessionPath, undefined);
    assert.equal(runs.childrenOf("p1").length, 0);
  });

  it("tolerates a missing / unreadable sub-session file (warn, skip branch)", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(join(sessionsRoot, "nonexistent.jsonl")),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    assert.equal(runs.get("p1")?.status, "done");
    assert.equal(
      runs.get("p1")?.childSession,
      undefined,
      "an unreadable file yields no child-session id",
    );
    assert.equal(runs.childrenOf("p1").length, 0);

    const warns = scanWarns().filter(
      (e) => e.event === "nested_session_unreadable",
    );
    assert.ok(warns.length >= 1, "expected a nested_session_unreadable warn");
    assert.equal(warns[0]?.runId, "p1");
  });

  it("detects a session cycle (A → B → A back-reference) and stops the branch", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    const aPath = join(sessionsRoot, "sess-a.jsonl");
    const bPath = writeSessionFile(sessionsRoot, "sess-b.jsonl", "sess-b", [
      assistantEntry([toolCall("rb", "subagent", { agent: "spider" })], 900),
      toolResultEntry("rb", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(aPath),
      }),
    ]);
    writeSessionFile(sessionsRoot, "sess-a.jsonl", "sess-a", [
      assistantEntry([toolCall("ra", "subagent", { agent: "lynx" })], 500),
      toolResultEntry("ra", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(bPath),
      }),
    ]);

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(aPath),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    assert.equal(runs.get("p1")?.status, "done");
    assert.equal(runs.get("ra")?.status, "done");
    assert.equal(runs.get("rb")?.status, "done", "level-2 run rebuilt");
    assert.deepEqual(
      runs.childrenOf("p1").map((c) => c.id),
      ["ra"],
    );
    assert.deepEqual(
      runs.childrenOf("ra").map((c) => c.id),
      ["rb"],
    );

    const cycleWarns = scanWarns().filter(
      (e) => e.event === "nested_session_cycle",
    );
    assert.ok(cycleWarns.length >= 1, "expected a nested_session_cycle warn");
    assert.equal(cycleWarns[0]?.childSession, "sess-a");
  });

  it("detects a direct self-loop from the main session (main → main)", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    const mainPath = join(sessionsRoot, "sess-main.jsonl");
    writeSessionFile(sessionsRoot, "sess-main.jsonl", "main", [
      assistantEntry([toolCall("rm", "subagent", { agent: "beaver" })], 900),
      toolResultEntry("rm", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(mainPath),
      }),
    ]);

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(mainPath),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    assert.equal(runs.get("p1")?.status, "done");
    assert.equal(runs.get("rm"), undefined);
    const cycleWarns = scanWarns().filter(
      (e) => e.event === "nested_session_cycle",
    );
    assert.equal(cycleWarns.length, 1);
    assert.equal(cycleWarns[0]?.childSession, "main");
  });

  it("scans a deep acyclic chain with no depth limit (12 levels)", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    const CHAIN_DEPTH = 12;
    const pathOf = (i: number) => join(sessionsRoot, `lvl${i}.jsonl`);
    for (let i = 0; i < CHAIN_DEPTH; i++) {
      const pointer =
        i === CHAIN_DEPTH - 1
          ? detailsPayload()
          : detailsPayload(pathOf(i + 1));
      writeSessionFile(sessionsRoot, `lvl${i}.jsonl`, `lvl${i}`, [
        assistantEntry(
          [toolCall(`r${i}`, "subagent", { agent: "beaver" })],
          1000 + i,
        ),
        toolResultEntry(`r${i}`, "subagent", [{ type: "text", text: "ok" }], {
          details: pointer,
        }),
      ]);
    }

    rebuildSubagentRuns(
      [
        assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
        toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(pathOf(0)),
        }),
      ],
      "main",
      runs,
      { sessionsRoot },
    );

    assert.equal(runs.get("p1")?.status, "done");
    let parent = "p1";
    for (let i = 0; i < CHAIN_DEPTH; i++) {
      assert.equal(
        runs.get(`r${i}`)?.status,
        "done",
        `chain level ${i} run rebuilt (no depth cap)`,
      );
      assert.equal(
        runs.get(`r${i}`)?.parentSession,
        `lvl${i}`,
        `chain level ${i} scoped to its parent's child session`,
      );
      assert.deepEqual(
        runs.childrenOf(parent).map((c) => c.id),
        [`r${i}`],
        `chain level ${i} attaches to its parent`,
      );
      parent = `r${i}`;
    }
    assert.equal(runs.childrenOf(parent).length, 0, "the leaf has no children");
    const cycleWarns = scanWarns().filter(
      (e) => e.event === "nested_session_cycle",
    );
    assert.equal(cycleWarns.length, 0);
  });

  it("re-scanning the same history is idempotent for nested runs", () => {
    const root = makeFixtureDir();
    const sessionsRoot = join(root, "sessions");
    mkdirSync(sessionsRoot, { recursive: true });

    const lynxPath = writeSessionFile(
      sessionsRoot,
      "child-ses-1.jsonl",
      "child-ses-1",
      [
        assistantEntry([toolCall("n1", "subagent", { agent: "lynx" })], 500),
        toolResultEntry("n1", "subagent", [{ type: "text", text: "ok" }], {
          details: detailsPayload(),
        }),
      ],
    );
    const history = [
      assistantEntry([toolCall("p1", "subagent", { agent: "beaver" })], 100),
      toolResultEntry("p1", "subagent", [{ type: "text", text: "ok" }], {
        details: detailsPayload(lynxPath),
      }),
    ];

    rebuildSubagentRuns(history, "main", runs, { sessionsRoot });
    const frozenParent = runs.get("p1");
    const frozenChild = runs.get("n1");
    rebuildSubagentRuns(history, "main", runs, { sessionsRoot });
    rebuildSubagentRuns(history, "main", runs, { sessionsRoot });

    assert.equal(runs.topLevel("main").length, 1, "no duplicate top runs");
    assert.equal(runs.childrenOf("p1").length, 1, "no duplicate nested runs");
    assert.equal(runs.get("p1")?.endedAt, frozenParent?.endedAt);
    assert.equal(runs.get("n1")?.endedAt, frozenChild?.endedAt);
  });
});

describe("terminal status recovery — persisted outcome / child stopReason", () => {
  it("rebuilds a user-aborted run from the child session's terminal stopReason", () => {
    const dir = makeFixtureDir();
    const childPath = writeChildSessionWithStopReason(
      dir,
      "child-abort.jsonl",
      "child-abort",
      "aborted",
    );
    const history = [
      assistantEntry(
        [toolCall("call-abort", "subagent", { agent: "beaver" })],
        100,
      ),
      toolResultEntry(
        "call-abort",
        "subagent",
        [{ type: "text", text: "interrupted" }],
        { isError: false, details: detailsPayload(childPath) },
      ),
    ];

    const scanned = extractSubagentRuns(history, "sess-1");
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0]?.status, "aborted");
    assert.equal(
      scanned[0]?.error,
      undefined,
      "an aborted run carries no error",
    );

    rebuildSubagentRuns(history, "sess-rebuild", runs);
    assert.equal(runs.get("call-abort")?.status, "aborted");
  });

  it("trusts the persisted details.outcome without reading the sub-session file", () => {
    for (const outcome of ["done", "error", "aborted"] as const) {
      const runs = extractSubagentRuns(
        [
          assistantEntry(
            [toolCall(`call-${outcome}`, "subagent", { agent: "mola" })],
            100,
          ),
          toolResultEntry(
            `call-${outcome}`,
            "subagent",
            [{ type: "text", text: "ok" }],
            {
              isError: false,
              details: { sessionPath: "/nonexistent/child.jsonl", outcome },
            },
          ),
        ],
        "sess-1",
      );
      assert.equal(
        runs[0]?.status,
        outcome,
        `details.outcome=${outcome} decides the status`,
      );
    }
  });

  it("recovers aborted via stopReason when details.outcome is not a legal terminal string", () => {
    const dir = makeFixtureDir();
    const childPath = writeChildSessionWithStopReason(
      dir,
      "child-abort-2.jsonl",
      "child-abort-2",
      "aborted",
    );
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-illegal", "subagent", { agent: "lynx" })],
          100,
        ),
        toolResultEntry(
          "call-illegal",
          "subagent",
          [{ type: "text", text: "ok" }],
          {
            isError: false,
            details: { sessionPath: childPath, outcome: "cancelled" },
          },
        ),
      ],
      "sess-1",
    );
    assert.equal(runs[0]?.status, "aborted");
  });

  it("keeps done for a child session whose terminal stopReason is not aborted", () => {
    const dir = makeFixtureDir();
    const childPath = writeChildSessionWithStopReason(
      dir,
      "child-stop.jsonl",
      "child-stop",
      "stop",
    );
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-stop", "subagent", { agent: "spider" })],
          100,
        ),
        toolResultEntry(
          "call-stop",
          "subagent",
          [{ type: "text", text: "ok" }],
          { isError: false, details: detailsPayload(childPath) },
        ),
      ],
      "sess-1",
    );
    assert.equal(runs[0]?.status, "done");
  });

  it("falls back to the isError binary when the child session is missing", () => {
    const runs = extractSubagentRuns(
      [
        assistantEntry(
          [toolCall("call-missing", "subagent", { agent: "eagle" })],
          100,
        ),
        toolResultEntry(
          "call-missing",
          "subagent",
          [{ type: "text", text: "ok" }],
          {
            isError: false,
            details: detailsPayload("/nonexistent/child.jsonl"),
          },
        ),
      ],
      "sess-1",
    );
    assert.equal(runs[0]?.status, "done");
  });
});

void ((): PiHistoryEntry => assistantEntry([]))();
