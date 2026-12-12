import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ZooRpcSubagentItem } from "../../../../../src/adapters/opencode/rpc.js";
import {
  formatDuration,
  subagentElapsedMs,
  subagentTokens,
} from "../../../../../src/adapters/opencode/tui/subagent.js";

describe("formatDuration", () => {
  it("formats seconds (< 60)", () => {
    assert.equal(formatDuration(12_000), "12s");
  });

  it("formats 0 seconds", () => {
    assert.equal(formatDuration(0), "0s");
  });

  it("formats minutes and seconds (≥ 60)", () => {
    assert.equal(formatDuration(125_000), "2m05s");
  });

  it("zero-pads seconds in minute format", () => {
    assert.equal(formatDuration(60_000), "1m00s");
  });

  it("formats multiple minutes with seconds", () => {
    assert.equal(formatDuration(5 * 60_000 + 7_000), "5m07s");
  });

  it('returns "—" for negative values', () => {
    assert.equal(formatDuration(-1), "—");
  });

  it('returns "—" for NaN', () => {
    assert.equal(formatDuration(NaN), "—");
  });

  it('returns "—" for Infinity', () => {
    assert.equal(formatDuration(Infinity), "—");
  });
});

describe("subagentTokens and subagentElapsedMs", () => {
  it("sums optional token fields and returns undefined when none exist", () => {
    const bare: ZooRpcSubagentItem = {
      id: "r1",
      childSessionID: "c1",
      agent: "beaver",
      description: "task",
      status: "running",
      startedAt: 1000,
    };
    const withTokens: ZooRpcSubagentItem = {
      id: "r2",
      childSessionID: "c2",
      agent: "beaver",
      description: "task",
      status: "completed",
      startedAt: 1000,
      tokensInput: 100,
      tokensOutput: 50,
      tokensCacheRead: 400,
      tokensCacheWrite: 25,
    };
    assert.equal(subagentTokens(bare), undefined);
    assert.equal(subagentTokens(withTokens), 575);
  });

  it("computes elapsed duration for running vs completed items", () => {
    const running: ZooRpcSubagentItem = {
      id: "r1",
      childSessionID: "c1",
      agent: "beaver",
      description: "task",
      status: "running",
      startedAt: 1000,
    };
    const completed: ZooRpcSubagentItem = {
      id: "r2",
      childSessionID: "c2",
      agent: "beaver",
      description: "task",
      status: "completed",
      startedAt: 1000,
      completedAt: 3500,
    };
    assert.equal(subagentElapsedMs(running, 6000), 5000);
    assert.equal(subagentElapsedMs(completed, 9000), 2500);
  });
});
