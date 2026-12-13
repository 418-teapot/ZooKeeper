import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  hasTrailingSubagentMessage,
  readLatestTodosFromTranscript,
} from "../../../../src/adapters/antigravity/transcript.js";

describe("readLatestTodosFromTranscript", () => {
  let scratchDir: string;

  beforeEach(() => {
    scratchDir = mkdtempSync(join(tmpdir(), "zoo-ag-transcript-"));
  });

  afterEach(() => {
    rmSync(scratchDir, { recursive: true, force: true });
  });

  it("reads the latest update_steps call in reverse order and maps all 5 statuses", () => {
    const transcriptPath = join(scratchDir, "transcript_full.jsonl");
    const lines = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: [{ title: "Stale task", status: "pending" }],
            },
          },
        ],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "read_file", args: { Path: "a.ts" } },
          {
            name: "update_steps",
            args: {
              steps: [
                { title: "Step A", status: "pending" },
                { title: "Step B", status: "in_progress" },
                { title: "Step C", status: "done" },
                { title: "Step D", status: "skipped" },
                { title: "Step E", status: "failed" },
                { title: "Step Unknown", status: "mystery" },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }],
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf-8");

    assert.deepEqual(readLatestTodosFromTranscript(transcriptPath), [
      { content: "Step A", status: "pending" },
      { content: "Step B", status: "in_progress" },
      { content: "Step C", status: "completed" },
      { content: "Step D", status: "abandoned" },
      { content: "Step E", status: "blocked" },
    ]);
  });

  it("returns empty array for missing, empty, or malformed transcript files", () => {
    assert.deepEqual(readLatestTodosFromTranscript(""), []);
    assert.deepEqual(
      readLatestTodosFromTranscript(join(scratchDir, "missing.jsonl")),
      [],
    );

    const corruptPath = join(scratchDir, "corrupt.jsonl");
    writeFileSync(
      corruptPath,
      [
        "{bad json",
        JSON.stringify({ type: "USER_INPUT", content: "hi" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "update_steps", args: { steps: "bad" } }],
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.deepEqual(readLatestTodosFromTranscript(corruptPath), []);
  });
});

describe("hasTrailingSubagentMessage", () => {
  let scratchDir: string;

  beforeEach(() => {
    scratchDir = mkdtempSync(join(tmpdir(), "zoo-ag-subagent-msg-"));
  });

  afterEach(() => {
    rmSync(scratchDir, { recursive: true, force: true });
  });

  it("detects trailing subagent SYSTEM_MESSAGE after invoke_subagent", () => {
    const file = join(scratchDir, "transcript_full.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "USER_INPUT", content: "Do task" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "invoke_subagent", args: { TypeName: "beaver" } },
          ],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=beaver-1 content=done",
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(hasTrailingSubagentMessage(file), true);
  });

  it("ignores step-0 or parent-sent messages and messages without prior invoke_subagent", () => {
    const stepZeroParent = join(scratchDir, "step-zero-parent.jsonl");
    writeFileSync(
      stepZeroParent,
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=root-conv content=start",
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(hasTrailingSubagentMessage(stepZeroParent), false);
    assert.equal(
      hasTrailingSubagentMessage(stepZeroParent, {
        excludeSenderId: "root-conv",
      }),
      false,
    );

    const noInvoke = join(scratchDir, "no-invoke.jsonl");
    writeFileSync(
      noInvoke,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "[Message] sender=lynx-1 content=found",
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(hasTrailingSubagentMessage(noInvoke), false);

    const parentAfterInvoke = join(scratchDir, "parent-after-invoke.jsonl");
    writeFileSync(
      parentAfterInvoke,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "invoke_subagent", args: { TypeName: "lynx" } }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content:
            "[Message] timestamp=2026-01-01T00:00:00Z sender=root-conv content=followup",
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(
      hasTrailingSubagentMessage(parentAfterInvoke, {
        excludeSenderId: "root-conv",
      }),
      false,
    );

    const subagentAfterInvoke = join(scratchDir, "subagent-after-invoke.jsonl");
    writeFileSync(
      subagentAfterInvoke,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "invoke_subagent", args: { TypeName: "lynx" } }],
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content:
            "[Message] timestamp=2026-01-01T00:00:00Z sender=lynx-1 content=done",
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content:
            "[Message] timestamp=2026-01-01T00:00:01Z sender=root-conv content=note",
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(
      hasTrailingSubagentMessage(subagentAfterInvoke, {
        excludeSenderId: "root-conv",
      }),
      true,
    );
  });

  it("returns false after a subsequent PLANNER_RESPONSE, USER_INPUT, or non-sender SYSTEM_MESSAGE", () => {
    const afterPlanner = join(scratchDir, "after-planner.jsonl");
    writeFileSync(
      afterPlanner,
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "[Message] sender=lynx-1 content=found",
        }),
        JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(hasTrailingSubagentMessage(afterPlanner), false);

    const stopNotice = join(scratchDir, "stop-notice.jsonl");
    writeFileSync(
      stopNotice,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "<SYSTEM_MESSAGE>\nStop hook reminder without sender",
        }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(hasTrailingSubagentMessage(stopNotice), false);

    const afterUser = join(scratchDir, "after-user.jsonl");
    writeFileSync(
      afterUser,
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: "[Message] sender=lynx-1 content=found",
        }),
        JSON.stringify({ type: "USER_INPUT", content: "next" }),
      ].join("\n"),
      "utf-8",
    );
    assert.equal(hasTrailingSubagentMessage(afterUser), false);

    assert.equal(hasTrailingSubagentMessage(""), false);
    assert.equal(
      hasTrailingSubagentMessage(join(scratchDir, "missing.jsonl")),
      false,
    );
  });
});
