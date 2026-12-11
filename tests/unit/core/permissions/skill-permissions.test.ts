import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  filterAllowedSkills,
  isSkillAllowed,
  parseSkillPermissions,
  type SkillPermissionRule,
} from "../../../../src/core/permissions/skill-permissions.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

function warnsOf(event: string): Array<Record<string, unknown>> {
  return _getBufferForTesting().filter((e) => e.event === event);
}

describe("parseSkillPermissions", () => {
  it("returns an empty map for a null, absent, or non-object agents table", () => {
    assert.deepEqual(parseSkillPermissions(null), {});
    assert.deepEqual(parseSkillPermissions(undefined), {});
    assert.deepEqual(parseSkillPermissions({}), {});
    assert.deepEqual(parseSkillPermissions({ agents: "nope" }), {});
    assert.deepEqual(parseSkillPermissions({ agents: [] }), {});
  });

  it("omits an agent whose entry is not an object", () => {
    const result = parseSkillPermissions({ agents: { mola: "primary" } });
    assert.deepEqual(result, {});
    assert.deepEqual(warnsOf("skill_permission_invalid"), []);
  });

  it("omits an agent without a permissions.skills table (no filtering)", () => {
    const result = parseSkillPermissions({
      agents: {
        dolphin: {
          permissions: {
            rules: [{ action: "shell", resource: "rm *", effect: "deny" }],
          },
        },
      },
    });
    assert.deepEqual(result, {});
    assert.deepEqual(warnsOf("skill_permission_invalid"), []);
  });

  it("preserves declared key order of the skills table", () => {
    const result = parseSkillPermissions({
      agents: {
        mola: {
          permissions: {
            skills: {
              "*": "deny",
              "first-principles": "allow",
              "wiki-query": "allow",
            },
          },
        },
      },
    });
    assert.deepEqual(result.mola, [
      { pattern: "*", action: "deny" },
      { pattern: "first-principles", action: "allow" },
      { pattern: "wiki-query", action: "allow" },
    ]);
    assert.deepEqual(warnsOf("skill_permission_invalid"), []);
  });

  it("keeps multiple agents in the map independently", () => {
    const result = parseSkillPermissions({
      agents: {
        dolphin: { permissions: { skills: { "beaver-*": "deny" } } },
        mola: {
          permissions: { skills: { "*": "deny", "wiki-query": "allow" } },
        },
      },
    });
    assert.deepEqual(result.dolphin, [{ pattern: "beaver-*", action: "deny" }]);
    assert.deepEqual(result.mola, [
      { pattern: "*", action: "deny" },
      { pattern: "wiki-query", action: "allow" },
    ]);
  });

  it("treats ask and other non-allow/deny actions as deny", () => {
    const result = parseSkillPermissions({
      agents: {
        dolphin: { permissions: { skills: { "rm-*": "ask" } } },
      },
    });
    assert.deepEqual(result.dolphin, [{ pattern: "rm-*", action: "deny" }]);
  });

  it("skips + warns malformed (non-string) values", () => {
    const result = parseSkillPermissions({
      agents: {
        mola: {
          permissions: {
            skills: {
              "*": "deny",
              "wiki-query": "allow",
              "broken-1": 42,
              "broken-2": { nested: true },
              "broken-3": ["x"],
            },
          },
        },
      },
    });
    assert.deepEqual(result.mola, [
      { pattern: "*", action: "deny" },
      { pattern: "wiki-query", action: "allow" },
    ]);
    const warns = warnsOf("skill_permission_invalid");
    assert.equal(warns.length, 3);
    assert.deepEqual(
      warns.map((w) => w.agent),
      ["mola", "mola", "mola"],
    );
    assert.deepEqual(
      warns.map((w) => w.key),
      ["broken-1", "broken-2", "broken-3"],
    );
    assert.deepEqual(
      warns.map((w) => w.value),
      [42, { nested: true }, ["x"]],
    );
  });

  it("records an empty rule list for an empty skills table", () => {
    const result = parseSkillPermissions({
      agents: { mola: { permissions: { skills: {} } } },
    });
    assert.deepEqual(result.mola, []);
  });

  it("handles scalar skills strings and fails closed on non-record values", () => {
    const result = parseSkillPermissions({
      agents: {
        a: { permissions: { skills: "deny" } },
        b: { permissions: { skills: "allow" } },
        c: { permissions: { skills: 123 } },
      },
    });
    assert.deepEqual(result.a, [{ pattern: "*", action: "deny" }]);
    assert.deepEqual(result.b, []);
    assert.deepEqual(result.c, [{ pattern: "*", action: "deny" }]);
    assert.equal(warnsOf("skill_permission_invalid").length, 1);
  });
});

describe("isSkillAllowed — most-specific-wins", () => {
  const MOLA_RULES: Array<{ pattern: string; action: "allow" | "deny" }> = [
    { pattern: "*", action: "deny" },
    { pattern: "first-principles", action: "allow" },
    { pattern: "grill", action: "allow" },
    { pattern: "mola-plan", action: "allow" },
    { pattern: "wiki-query", action: "allow" },
  ];

  it("exact-name allow beats a catch-all deny", () => {
    assert.equal(isSkillAllowed(MOLA_RULES, "wiki-query"), true);
    assert.equal(isSkillAllowed(MOLA_RULES, "grill"), true);
  });

  it("catch-all deny blocks everything not explicitly allowed", () => {
    assert.equal(isSkillAllowed(MOLA_RULES, "beaver-tdd"), false);
    assert.equal(isSkillAllowed(MOLA_RULES, "code-review"), false);
    assert.equal(isSkillAllowed(MOLA_RULES, "git-commit"), false);
  });

  it("no match at all → default allow", () => {
    assert.equal(isSkillAllowed([], "wiki-query"), true);
    assert.equal(isSkillAllowed([], "beaver-tdd"), true);
  });

  it("exact-name deny beats a glob allow", () => {
    const rules: SkillPermissionRule[] = [
      { pattern: "beaver-*", action: "allow" },
      { pattern: "beaver-tdd", action: "deny" },
    ];
    assert.equal(isSkillAllowed(rules, "beaver-tdd"), false);
  });

  it("longer glob beats a shorter catch-all glob", () => {
    const rules: SkillPermissionRule[] = [
      { pattern: "*", action: "deny" },
      { pattern: "beaver-*", action: "allow" },
    ];
    assert.equal(isSkillAllowed(rules, "beaver-tdd"), true);
    assert.equal(isSkillAllowed(rules, "wiki-query"), false);
  });

  it("ties → first declared wins", () => {
    const rules: SkillPermissionRule[] = [
      { pattern: "beaver-*", action: "deny" },
      { pattern: "beav-*", action: "allow" },
    ];
    assert.equal(isSkillAllowed(rules, "beaver-tdd"), false);
  });

  it("dolphin-like ruleset: prefix globs denied, the rest allowed", () => {
    const DOLPHIN_RULES: Array<{ pattern: string; action: "allow" | "deny" }> =
      [
        { pattern: "beaver-*", action: "deny" },
        { pattern: "kiwi-*", action: "deny" },
        { pattern: "mola-*", action: "deny" },
      ];
    assert.equal(isSkillAllowed(DOLPHIN_RULES, "beaver-tdd"), false);
    assert.equal(isSkillAllowed(DOLPHIN_RULES, "kiwi-verify"), false);
    assert.equal(isSkillAllowed(DOLPHIN_RULES, "mola-plan"), false);
    assert.equal(isSkillAllowed(DOLPHIN_RULES, "wiki-query"), true);
    assert.equal(isSkillAllowed(DOLPHIN_RULES, "git-commit"), true);
    assert.equal(isSkillAllowed(DOLPHIN_RULES, "grill"), true);
  });

  it("mola-like ruleset: only the explicitly allowed skills pass", () => {
    assert.deepEqual(
      [
        "beaver-tdd",
        "wiki-query",
        "grill",
        "first-principles",
        "code-review",
      ].map((name) => isSkillAllowed(MOLA_RULES, name)),
      [false, true, true, true, false],
    );
  });

  it("globs support '*' wildcard only and are anchored", () => {
    const rules: SkillPermissionRule[] = [
      { pattern: "*", action: "deny" },
      { pattern: "wiki-*", action: "allow" },
    ];
    assert.equal(isSkillAllowed(rules, "wiki-query"), true);
    assert.equal(isSkillAllowed(rules, "wiki-ingest"), true);
    assert.equal(isSkillAllowed(rules, "wiki"), false);
    assert.equal(isSkillAllowed(rules, "xwiki-query"), false);
    assert.equal(isSkillAllowed(rules, "wiki-query-x"), true);
  });
});

describe("filterAllowedSkills", () => {
  const PROFILE = ["wiki-query", "beaver-tdd", "grill", "mola-plan"];

  it("returns the full list in profile order when the agent has no rules", () => {
    const kept = filterAllowedSkills(PROFILE, undefined);
    assert.deepEqual(kept, PROFILE);
    assert.notEqual(kept, PROFILE);
  });

  it("keeps every skill when the rule set is empty (default allow)", () => {
    assert.deepEqual(filterAllowedSkills(PROFILE, []), PROFILE);
  });

  it("drops skills matched by a deny glob and keeps the rest in order", () => {
    const rules: SkillPermissionRule[] = [
      { pattern: "*-*", action: "deny" },
      { pattern: "wiki-query", action: "allow" },
      { pattern: "grill", action: "allow" },
    ];
    const kept = filterAllowedSkills(PROFILE, rules);
    assert.deepEqual(kept, ["wiki-query", "grill"]);
  });

  it("catch-all deny keeps only the explicitly allowed skills", () => {
    const rules: SkillPermissionRule[] = [
      { pattern: "*", action: "deny" },
      { pattern: "mola-plan", action: "allow" },
    ];
    assert.deepEqual(filterAllowedSkills(PROFILE, rules), ["mola-plan"]);
  });
});
