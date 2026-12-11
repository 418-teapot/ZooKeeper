import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isActiveTodoStatus } from "../../../../src/core/todo/types.js";

describe("isActiveTodoStatus", () => {
  it("treats pending as active", () => {
    assert.equal(isActiveTodoStatus("pending"), true);
  });

  it("treats in_progress as active", () => {
    assert.equal(isActiveTodoStatus("in_progress"), true);
  });

  it("treats completed as inactive", () => {
    assert.equal(isActiveTodoStatus("completed"), false);
  });

  it("treats abandoned as inactive", () => {
    assert.equal(isActiveTodoStatus("abandoned"), false);
  });

  it("treats blocked as inactive", () => {
    assert.equal(isActiveTodoStatus("blocked"), false);
  });
});
