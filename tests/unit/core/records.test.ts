import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRecord } from "../../../src/core/records.js";

describe("isRecord", () => {
  it("accepts plain objects", () => {
    assert.equal(isRecord({}), true);
    assert.equal(isRecord({ a: 1 }), true);
    assert.equal(isRecord(Object.create(null)), true);
  });

  it("rejects null, arrays, and primitives", () => {
    assert.equal(isRecord(null), false);
    assert.equal(isRecord(undefined), false);
    assert.equal(isRecord([]), false);
    assert.equal(isRecord([{ a: 1 }]), false);
    assert.equal(isRecord("text"), false);
    assert.equal(isRecord(0), false);
    assert.equal(isRecord(Number.NaN), false);
    assert.equal(isRecord(true), false);
  });
});
