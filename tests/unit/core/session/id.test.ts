import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSessionID } from "../../../../src/core/session/id.js";

describe("normalizeSessionID", () => {
  it("returns non-empty strings unchanged", () => {
    assert.equal(normalizeSessionID("sess-1"), "sess-1");
    assert.equal(normalizeSessionID("  sess-2  "), "  sess-2  ");
  });

  it("returns null for empty or whitespace-only strings", () => {
    assert.equal(normalizeSessionID(""), null);
    assert.equal(normalizeSessionID("   \t\n "), null);
  });

  it("returns null for non-string values", () => {
    assert.equal(normalizeSessionID(undefined), null);
    assert.equal(normalizeSessionID(null), null);
    assert.equal(normalizeSessionID(123), null);
    assert.equal(normalizeSessionID({}), null);
  });
});
