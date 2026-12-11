import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capabilityBindings } from "../../../src/core/bindings.js";
import type { Capabilities } from "../../../src/core/ports/index.js";

describe("capabilityBindings — keys", () => {
  it("derives the availability keys from the supplied values", () => {
    const bindings = capabilityBindings({
      values: {
        directory: "/tmp/zoo",
        limits: {},
        resolveAgent: () => undefined,
      },
    });

    assert.deepEqual([...bindings.keys].sort(), [
      "directory",
      "limits",
      "resolveAgent",
    ]);
  });

  it("drops a value that is undefined instead of claiming the key", () => {
    const bindings = capabilityBindings({
      values: { directory: "/tmp/zoo", switchHost: undefined },
    });

    assert.deepEqual([...bindings.keys], ["directory"]);
  });

  it("is empty for empty inputs", () => {
    assert.deepEqual([...capabilityBindings({}).keys], []);
  });
});

describe("capabilityBindings — bind", () => {
  it("binds exactly the declared keys with the declared values", () => {
    const resolveAgent = () => "dolphin";
    const bindings = capabilityBindings({
      values: { directory: "/tmp/zoo", resolveAgent, limits: {} },
    });

    const bound = bindings.bind();

    assert.deepEqual(Object.keys(bound).sort(), [...bindings.keys].sort());
    assert.equal(bound.directory, "/tmp/zoo");
    assert.equal(bound.resolveAgent, resolveAgent);
  });

  it("binds a by-value handoff target", () => {
    const target = {
      create: async () => ({ id: "s", agent: "a" }),
      installAgent: () => {},
      deliver: async () => {},
      focus: () => {},
    } as unknown as Capabilities["handoffTarget"];
    const bindings = capabilityBindings({ values: { handoffTarget: target } });

    assert.equal(bindings.bind().handoffTarget, target);
  });

  it("never binds an undefined value", () => {
    const bindings = capabilityBindings({
      values: { directory: "/tmp/zoo", limits: undefined },
    });

    assert.deepEqual(Object.keys(bindings.bind()), ["directory"]);
  });

  it("binds a partial catalog, never the complete record", () => {
    const bindings = capabilityBindings({ values: { directory: "/tmp/zoo" } });

    const bound = bindings.bind();
    // @ts-expect-error
    const complete: Capabilities = bound;

    assert.equal(complete.directory, "/tmp/zoo");
  });
});
