import assert from "node:assert/strict";
import { describe, it } from "node:test";
import plugin from "../../../../../src/adapters/opencode/tui/index.js";

describe("OpenCode V2 TUI plugin entry", () => {
  it("exports a Plugin.define descriptor with id and setup", () => {
    assert.equal(plugin.id, "zookeeper-tui");
    assert.equal(typeof plugin.setup, "function");
  });
});
