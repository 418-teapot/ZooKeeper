import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ZooRpc } from "../../../../src/adapters/opencode/rpc.js";

describe("ZooRpc contract", () => {
  it("defines the zookeeper RPC id with empty methods and events", () => {
    assert.equal(ZooRpc.id, "zookeeper");
    assert.deepEqual(ZooRpc.methods, {});
    assert.deepEqual(ZooRpc.events, {});
  });
});
