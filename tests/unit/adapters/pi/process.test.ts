import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetPiProcessStateForTesting,
  createPiProcessState,
  piProcessState,
} from "../../../../src/adapters/pi/process.js";

afterEach(() => {
  _resetPiProcessStateForTesting();
});

describe("pi process owner — one owner per process", () => {
  it("answers every load of one process with the same owner", () => {
    const first = piProcessState();
    first.sessionAgents.bind("s1", "mola");
    first.runs.start({ id: "r1", agent: "lynx", parentSession: "s1" });
    first.switchOps.begin("s1");
    first.switchOps.stash({ activeTools: ["edit"] });

    const reloaded = piProcessState();

    assert.equal(reloaded, first, "a reload keeps the process owner");
    assert.equal(reloaded.sessionAgents.resolve("s1"), "mola");
    assert.equal(reloaded.runs.get("r1")?.agent, "lynx");
    reloaded.switchOps.claim("s2", { reason: "new", parentSession: "s1" });
    assert.deepEqual(reloaded.switchOps.drain("s2"), ["edit"]);
  });

  it("drops the process owner on the test reset", () => {
    const first = piProcessState();
    first.sessionAgents.bind("s1", "mola");

    _resetPiProcessStateForTesting();

    assert.notEqual(piProcessState(), first);
    assert.equal(piProcessState().sessionAgents.resolve("s1"), undefined);
  });

  it("isolates two owners' stores and switch slots", () => {
    const first = createPiProcessState();
    const second = createPiProcessState();
    first.sessionAgents.bind("s1", "mola");
    first.runs.start({ id: "r1", agent: "lynx", parentSession: "s1" });
    first.switchOps.begin("s1");
    first.switchOps.stash({ activeTools: ["edit"] });

    assert.equal(second.sessionAgents.resolve("s1"), undefined);
    assert.equal(second.runs.get("r1"), undefined);
    second.switchOps.claim("s2", { reason: "new", parentSession: "s1" });
    assert.equal(
      second.switchOps.drain("s2"),
      undefined,
      "a pending trim never crosses over",
    );
  });
});
