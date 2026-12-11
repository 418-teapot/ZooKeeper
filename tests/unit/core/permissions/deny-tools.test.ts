import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractDeniedTools } from "../../../../src/core/permissions/deny-tools.js";

describe("extractDeniedTools", () => {
  it("returns an empty list for a missing or undefined table", () => {
    assert.deepEqual(extractDeniedTools(undefined), []);
  });

  it("returns an empty list for null / non-object values", () => {
    assert.deepEqual(extractDeniedTools(null), []);
    assert.deepEqual(extractDeniedTools("deny"), []);
    assert.deepEqual(extractDeniedTools(42), []);
    assert.deepEqual(extractDeniedTools(["webfetch"]), []);
  });

  it("collects top-level keys whose value is exactly 'deny'", () => {
    assert.deepEqual(
      extractDeniedTools({ webfetch: "deny", websearch: "deny" }),
      ["webfetch", "websearch"],
    );
  });

  it("sorts the collected deny keys deterministically", () => {
    assert.deepEqual(
      extractDeniedTools({ websearch: "deny", webfetch: "deny", bash: "deny" }),
      ["bash", "webfetch", "websearch"],
    );
  });

  it("ignores non-deny scalar values ('ask' / 'allow' / others)", () => {
    assert.deepEqual(
      extractDeniedTools({
        webfetch: "deny",
        edit: "ask",
        task: "allow",
        read: "something-else",
      }),
      ["webfetch"],
    );
  });

  it("does NOT treat sub-tables as tool-level denies", () => {
    assert.deepEqual(
      extractDeniedTools({
        webfetch: "deny",
        bash: { "git checkout *": "ask", "rm *": "deny" },
        edit: { "*": "deny", "**/*.md": "allow" },
        skill: { "*": "deny" },
      }),
      ["webfetch"],
    );
  });

  it("returns an empty list for an empty table", () => {
    assert.deepEqual(extractDeniedTools({}), []);
  });

  it("returns an empty list when every value is a sub-table", () => {
    assert.deepEqual(
      extractDeniedTools({
        bash: { "git commit *": "deny", "rm *": "deny" },
        edit: { "*": "deny", "**/*.md": "allow" },
        skill: { "*": "deny" },
      }),
      [],
    );
  });

  it("does not mutate the input table", () => {
    const table = { webfetch: "deny", bash: { "rm *": "deny" } };
    extractDeniedTools(table);
    assert.deepEqual(table, { webfetch: "deny", bash: { "rm *": "deny" } });
  });
});
