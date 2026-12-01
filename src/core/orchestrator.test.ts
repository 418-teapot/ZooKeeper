import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ORCHESTRATOR_AGENT_NAME } from "./orchestrator.js";

describe("ORCHESTRATOR_AGENT_NAME", () => {
  it("is the dolphin agent per the system invariant", () => {
    assert.equal(ORCHESTRATOR_AGENT_NAME, "dolphin");
  });
});
