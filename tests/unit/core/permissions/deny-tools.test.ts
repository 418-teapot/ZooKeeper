import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractDeniedTools } from "../../../../src/core/permissions/deny-tools.js";

describe("extractDeniedTools", () => {
  it("returns an empty list for a missing or undefined permissions table", () => {
    assert.deepEqual(extractDeniedTools(undefined), []);
  });

  it("returns an empty list for null / non-object values", () => {
    assert.deepEqual(extractDeniedTools(null), []);
    assert.deepEqual(extractDeniedTools("deny"), []);
    assert.deepEqual(extractDeniedTools(42), []);
    assert.deepEqual(extractDeniedTools(["fetch"]), []);
  });

  it("returns an empty list when permissions.deny is missing or not an array", () => {
    assert.deepEqual(extractDeniedTools({}), []);
    assert.deepEqual(extractDeniedTools({ deny: "fetch" }), []);
    assert.deepEqual(extractDeniedTools({ deny: { fetch: "deny" } }), []);
    assert.deepEqual(extractDeniedTools({ deny: null }), []);
  });

  it("collects canonical verbs from permissions.deny, sorted and deduplicated", () => {
    assert.deepEqual(
      extractDeniedTools({ deny: ["websearch", "fetch", "shell", "fetch"] }),
      ["fetch", "shell", "websearch"],
    );
  });

  it("ignores non-string and empty entries inside permissions.deny", () => {
    assert.deepEqual(
      extractDeniedTools({ deny: ["edit", 42, "", null, "ask", true] }),
      ["ask", "edit"],
    );
  });

  it("ignores skills and rules layers when collecting denied verbs", () => {
    assert.deepEqual(
      extractDeniedTools({
        deny: ["fetch"],
        skills: { "*": "deny", "wiki-query": "allow" },
        rules: [{ action: "shell", resource: "rm *", effect: "deny" }],
      }),
      ["fetch"],
    );
  });

  it("returns an empty list when only skills and rules are configured", () => {
    assert.deepEqual(
      extractDeniedTools({
        skills: { "*": "deny" },
        rules: [
          { action: "shell", resource: "git commit *", effect: "deny" },
          { action: "edit", resource: "*", effect: "deny" },
        ],
      }),
      [],
    );
  });

  it("does not mutate the input permissions table or deny array", () => {
    const deny = ["websearch", "edit"];
    const table = {
      deny,
      rules: [{ action: "shell", resource: "rm *", effect: "deny" }],
    };
    extractDeniedTools(table);
    assert.deepEqual(deny, ["websearch", "edit"]);
    assert.deepEqual(table, {
      deny: ["websearch", "edit"],
      rules: [{ action: "shell", resource: "rm *", effect: "deny" }],
    });
  });
});
