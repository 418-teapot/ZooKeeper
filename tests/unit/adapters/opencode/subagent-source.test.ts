import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createOpenCodeSubagentTracker } from "../../../../src/adapters/opencode/subagent-source.js";
import { createRunRegistry } from "../../../../src/core/subagent/registry.js";

function jobEvent(info: Record<string, unknown>) {
  return {
    type: "experimental.job.updated",
    data: { info },
  };
}

function stepEndedEvent(
  sessionID: string,
  tokens: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  },
) {
  return {
    type: "session.step.ended",
    data: {
      sessionID,
      assistantMessageID: "msg-1",
      finish: "stop",
      cost: 0,
      tokens,
    },
  };
}

describe("createOpenCodeSubagentTracker", () => {
  it("tracks subagent lifecycle from experimental.job.updated and syncs RunRegistry", () => {
    const runs = createRunRegistry();
    const changes: Array<{ sessionID: string; reason: string }> = [];
    const tracker = createOpenCodeSubagentTracker({
      runs,
      onStateChange: (sessionID, reason) => {
        changes.push({ sessionID, reason });
      },
    });

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Find RPC callers",
        status: "running",
        time: { started: 1000 },
      }),
    );

    assert.deepEqual(tracker.listForSession("ses-parent"), [
      {
        id: "job-1",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Find RPC callers",
        status: "running",
        startedAt: 1000,
      },
    ]);

    const runningRun = runs.get("job-1");
    assert.equal(runningRun?.status, "running");
    assert.equal(runningRun?.agent, "lynx");
    assert.equal(runningRun?.parentSession, "ses-parent");
    assert.equal(runningRun?.childSession, "ses-child-1");
    assert.equal(runningRun?.label, "Find RPC callers");
    assert.equal(runningRun?.startedAt, 1000);

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Find RPC callers",
        status: "completed",
        time: { started: 1000, completed: 2500 },
      }),
    );

    assert.deepEqual(tracker.listForSession("ses-parent"), [
      {
        id: "job-1",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Find RPC callers",
        status: "completed",
        startedAt: 1000,
        completedAt: 2500,
      },
    ]);

    const doneRun = runs.get("job-1");
    assert.equal(doneRun?.status, "done");
    assert.equal(doneRun?.endedAt, 2500);
    assert.deepEqual(changes, [
      { sessionID: "ses-parent", reason: "subagent" },
      { sessionID: "ses-parent", reason: "subagent" },
    ]);
  });

  it("maps error and cancelled statuses and handles direct terminal events", () => {
    const runs = createRunRegistry();
    const tracker = createOpenCodeSubagentTracker({ runs });

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-err",
        sessionID: "ses-parent",
        childSessionID: "ses-child-err",
        agent: "beaver",
        description: "Patch file",
        status: "error",
        time: { started: 100, completed: 200 },
      }),
    );

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-cancel",
        sessionID: "ses-parent",
        childSessionID: "ses-child-cancel",
        agent: "spider",
        description: "Search docs",
        status: "cancelled",
        time: { started: 150, completed: 300 },
      }),
    );

    assert.equal(runs.get("job-err")?.status, "error");
    assert.equal(runs.get("job-cancel")?.status, "aborted");
    assert.deepEqual(
      tracker.listForSession("ses-parent").map((s) => [s.id, s.status]),
      [
        ["job-err", "error"],
        ["job-cancel", "cancelled"],
      ],
    );
  });

  it("does not downgrade a terminal subagent on late running events", () => {
    const runs = createRunRegistry();
    const tracker = createOpenCodeSubagentTracker({ runs });

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Scan",
        status: "completed",
        time: { started: 100, completed: 500 },
      }),
    );

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Scan",
        status: "running",
        time: { started: 100 },
      }),
    );

    const [item] = tracker.listForSession("ses-parent");
    assert.equal(item?.status, "completed");
    assert.equal(item?.completedAt, 500);
    assert.equal(runs.get("job-1")?.status, "done");
  });

  it("supports resuming a completed childSessionID with a newer startedAt while ignoring stale running events", () => {
    const runs = createRunRegistry();
    const tracker = createOpenCodeSubagentTracker({ runs });

    // Round 1
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "First pass",
        status: "running",
        time: { started: 1000 },
      }),
    );
    tracker.handleEvent(
      stepEndedEvent("ses-child-1", {
        input: 80,
        output: 20,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      }),
    );
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "First pass",
        status: "completed",
        time: { started: 1000, completed: 2500 },
      }),
    );

    // Out-of-order stale running event must still be ignored
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "First pass",
        status: "running",
        time: { started: 1000 },
      }),
    );
    assert.equal(tracker.listForSession("ses-parent")[0]?.status, "completed");

    // Round 2 resumes same childSessionID with newer startedAt
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Follow-up pass",
        status: "running",
        time: { started: 3000 },
      }),
    );

    assert.deepEqual(tracker.listForSession("ses-parent"), [
      {
        id: "job-1",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Follow-up pass",
        status: "running",
        startedAt: 3000,
      },
    ]);
    assert.equal(runs.get("job-1")?.status, "done");
    assert.equal(runs.get("job-1")?.tokens, 100);
    assert.equal(runs.get("job-1:3000")?.status, "running");
    assert.equal(runs.get("job-1:3000")?.startedAt, 3000);
    assert.equal(runs.get("job-1:3000")?.label, "Follow-up pass");

    tracker.handleEvent(
      stepEndedEvent("ses-child-1", {
        input: 40,
        output: 10,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      }),
    );
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Follow-up pass",
        status: "completed",
        time: { started: 3000, completed: 4500 },
      }),
    );

    assert.deepEqual(tracker.listForSession("ses-parent"), [
      {
        id: "job-1",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Follow-up pass",
        status: "completed",
        startedAt: 3000,
        completedAt: 4500,
        tokensInput: 40,
        tokensOutput: 10,
        tokensCacheRead: 0,
        tokensCacheWrite: 0,
      },
    ]);
    assert.equal(runs.get("job-1:3000")?.status, "done");
    assert.equal(runs.get("job-1:3000")?.endedAt, 4500);
    assert.equal(runs.get("job-1:3000")?.tokens, 50);
    assert.equal(runs.get("job-1")?.tokens, 100);
  });

  it("accumulates session.step.ended tokens for tracked child sessions and updates runs", () => {
    const runs = createRunRegistry();
    const changes: Array<{ sessionID: string; reason: string }> = [];
    const tracker = createOpenCodeSubagentTracker({
      runs,
      onStateChange: (sessionID, reason) => {
        changes.push({ sessionID, reason });
      },
    });

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Explore",
        status: "running",
        time: { started: 100 },
      }),
    );

    tracker.handleEvent(
      stepEndedEvent("ses-child-1", {
        input: 100,
        output: 40,
        reasoning: 10,
        cache: { read: 20, write: 5 },
      }),
    );

    tracker.handleEvent(
      stepEndedEvent("ses-child-1", {
        input: 50,
        output: 25,
        reasoning: 5,
        cache: { read: 10, write: 0 },
      }),
    );

    // Unrelated session step must be ignored.
    tracker.handleEvent(
      stepEndedEvent("ses-unrelated", {
        input: 999,
        output: 999,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      }),
    );

    assert.deepEqual(tracker.listForSession("ses-parent"), [
      {
        id: "job-1",
        childSessionID: "ses-child-1",
        agent: "lynx",
        description: "Explore",
        status: "running",
        startedAt: 100,
        tokensInput: 150,
        tokensOutput: 65,
        tokensCacheRead: 30,
        tokensCacheWrite: 5,
      },
    ]);
    assert.equal(runs.get("job-1")?.tokens, 265);
    assert.deepEqual(changes, [
      { sessionID: "ses-parent", reason: "subagent" },
      { sessionID: "ses-parent", reason: "subagent_tokens" },
      { sessionID: "ses-parent", reason: "subagent_tokens" },
    ]);
  });

  it("ignores non-subagent jobs, malformed events, and clears parent session index", () => {
    const runs = createRunRegistry();
    const tracker = createOpenCodeSubagentTracker({ runs });

    tracker.handleEvent(null);
    tracker.handleEvent({ type: "unknown" });
    tracker.handleEvent(
      jobEvent({
        kind: "shell",
        id: "shell-1",
        sessionID: "ses-parent",
        status: "running",
        time: { started: 100 },
      }),
    );
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "bad-1",
        sessionID: "ses-parent",
      }),
    );
    assert.deepEqual(tracker.listForSession("ses-parent"), []);

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-a",
        sessionID: "ses-a",
        childSessionID: "child-a",
        agent: "lynx",
        description: "A",
        status: "running",
        time: { started: 100 },
      }),
    );
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-b",
        sessionID: "ses-b",
        childSessionID: "child-b",
        agent: "beaver",
        description: "B",
        status: "running",
        time: { started: 200 },
      }),
    );

    const listA = tracker.listForSession("ses-a");
    listA[0].description = "mutated";
    assert.equal(tracker.listForSession("ses-a")[0]?.description, "A");

    tracker.clearSession("ses-a");
    assert.deepEqual(tracker.listForSession("ses-a"), []);
    assert.equal(tracker.listForSession("ses-b").length, 1);

    // Cleared child session no longer receives token updates.
    tracker.handleEvent(
      stepEndedEvent("child-a", {
        input: 10,
        output: 10,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      }),
    );
    assert.deepEqual(tracker.listForSession("ses-a"), []);
  });

  it("extracts model from session.step.started and error from session.execution.failed", () => {
    const runs = createRunRegistry();
    const changes: Array<{ sessionID: string; reason: string }> = [];
    const tracker = createOpenCodeSubagentTracker({
      runs,
      onStateChange: (sessionID, reason) => {
        changes.push({ sessionID, reason });
      },
    });

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-m1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-m1",
        agent: "beaver",
        description: "Edit code",
        status: "running",
        time: { started: 100 },
      }),
    );

    tracker.handleEvent({
      type: "session.step.started",
      data: {
        sessionID: "ses-child-m1",
        assistantMessageID: "msg-1",
        agent: "beaver",
        model: { providerID: "anthropic", id: "claude-sonnet-4" },
        started: 120,
      },
    });

    assert.equal(
      tracker.listForSession("ses-parent")[0]?.model,
      "anthropic/claude-sonnet-4",
    );
    assert.equal(runs.get("job-m1")?.model, "anthropic/claude-sonnet-4");

    tracker.handleEvent({
      type: "session.execution.failed",
      data: {
        sessionID: "ses-child-m1",
        error: { type: "provider_error", message: "context overflow" },
      },
    });
    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-m1",
        sessionID: "ses-parent",
        childSessionID: "ses-child-m1",
        agent: "beaver",
        description: "Edit code",
        status: "error",
        time: { started: 100, completed: 500 },
      }),
    );

    const item = tracker.listForSession("ses-parent")[0];
    assert.equal(item?.status, "error");
    assert.equal(item?.model, "anthropic/claude-sonnet-4");
    assert.equal(item?.error, "context overflow");
    assert.equal(runs.get("job-m1")?.error, "context overflow");
    assert.ok(changes.some((c) => c.reason.startsWith("subagent")));
  });

  it("ignores legacy job title/model/error fields and bare string model/error values", () => {
    const runs = createRunRegistry();
    const tracker = createOpenCodeSubagentTracker({ runs });

    tracker.handleEvent(
      jobEvent({
        kind: "subagent",
        id: "job-legacy",
        sessionID: "ses-parent",
        childSessionID: "ses-child-legacy",
        agent: "lynx",
        description: "",
        title: "Legacy title",
        model: "anthropic/legacy-model",
        error: "legacy error",
        status: "running",
        time: { started: 100 },
      }),
    );

    tracker.handleEvent({
      type: "session.step.started",
      data: {
        sessionID: "ses-child-legacy",
        model: "anthropic/bare-string",
      },
    });
    tracker.handleEvent({
      type: "session.execution.failed",
      data: {
        sessionID: "ses-child-legacy",
        error: "bare string error",
      },
    });

    assert.deepEqual(tracker.listForSession("ses-parent"), [
      {
        id: "job-legacy",
        childSessionID: "ses-child-legacy",
        agent: "lynx",
        description: "",
        status: "running",
        startedAt: 100,
      },
    ]);
  });
});
