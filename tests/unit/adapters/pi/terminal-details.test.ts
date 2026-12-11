import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  mergeTerminalToolDetails,
  terminalToolDetails,
} from "../../../../src/adapters/pi/terminal-details.js";
import {
  createRunRegistry,
  type RunRegistry,
} from "../../../../src/core/subagent/registry.js";

let runs: RunRegistry = createRunRegistry();

beforeEach(() => {
  runs = createRunRegistry();
});

describe("terminal tool details", () => {
  it("terminal details carry only the run's sub-session path pointer", () => {
    runs.start({
      id: "call-pointer",
      agent: "beaver",
      parentSession: "sess-1",
    });
    runs.update("call-pointer", {
      sessionPath: "/home/u/.pi/agent/sessions/x/s.jsonl",
    });
    assert.deepEqual(
      terminalToolDetails("call-pointer", runs),
      { sessionPath: "/home/u/.pi/agent/sessions/x/s.jsonl" },
      "details must carry the session path pointer and nothing else",
    );
  });

  it("terminal details stay empty without a run or a path", () => {
    assert.deepEqual(terminalToolDetails("call-unknown", runs), {});
    assert.deepEqual(terminalToolDetails(undefined, runs), {});
    assert.deepEqual(terminalToolDetails(42, runs), {});
    runs.start({ id: "call-no-path", agent: "beaver", parentSession: "s" });
    assert.deepEqual(terminalToolDetails("call-no-path", runs), {});
  });

  it("the bridge's own keys win a details collision", () => {
    runs.start({ id: "call-clash", agent: "beaver", parentSession: "sess-1" });
    runs.update("call-clash", { sessionPath: "/real/run.jsonl" });
    assert.deepEqual(
      mergeTerminalToolDetails(
        "call-clash",
        {
          sessionPath: "/forged/path",
          questions: [],
        },
        runs,
      ),
      { sessionPath: "/real/run.jsonl", questions: [] },
    );
    assert.deepEqual(mergeTerminalToolDetails("call-clash", undefined, runs), {
      sessionPath: "/real/run.jsonl",
    });
    assert.deepEqual(
      mergeTerminalToolDetails("call-unknown", "nope", runs),
      {},
    );
  });

  it("terminal details carry the run's terminal outcome", () => {
    runs.start({
      id: "call-aborted",
      agent: "beaver",
      parentSession: "sess-1",
      sessionPath: "/home/u/.pi/agent/sessions/x/a.jsonl",
    });
    runs.finish("call-aborted", { status: "aborted" });
    assert.deepEqual(terminalToolDetails("call-aborted", runs), {
      sessionPath: "/home/u/.pi/agent/sessions/x/a.jsonl",
      outcome: "aborted",
    });
  });

  it("terminal details omit outcome while the run is still running", () => {
    runs.start({
      id: "call-live",
      agent: "beaver",
      parentSession: "sess-1",
      sessionPath: "/home/u/.pi/agent/sessions/x/l.jsonl",
    });
    assert.deepEqual(terminalToolDetails("call-live", runs), {
      sessionPath: "/home/u/.pi/agent/sessions/x/l.jsonl",
    });
  });
});
