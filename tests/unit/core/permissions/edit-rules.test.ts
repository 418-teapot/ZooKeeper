import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type EditRule,
  evaluateEditRules,
} from "../../../../src/core/permissions/edit-rules.js";
import { parseAgentPermissionRules } from "../../../../src/core/permissions/permission-rules.js";

describe("parseAgentPermissionRules", () => {
  it("returns empty lists when rules are absent or empty", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    const onInvalid = (index: number, item: unknown) =>
      invalid.push({ index, item });

    assert.deepEqual(parseAgentPermissionRules(undefined, onInvalid), {
      shell: [],
      edit: [],
    });
    assert.deepEqual(parseAgentPermissionRules(null, onInvalid), {
      shell: [],
      edit: [],
    });
    assert.deepEqual(parseAgentPermissionRules([], onInvalid), {
      shell: [],
      edit: [],
    });
    assert.deepEqual(invalid, []);
  });

  it("reports non-array rules once", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    assert.deepEqual(
      parseAgentPermissionRules("bad", (index, item) =>
        invalid.push({ index, item }),
      ),
      { shell: [], edit: [] },
    );
    assert.deepEqual(invalid, [{ index: -1, item: "bad" }]);
  });

  it("extracts shell and edit rules in a single pass without duplicate warnings", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    const parsed = parseAgentPermissionRules(
      [
        { action: "shell", resource: "rm *", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "edit", resource: "**/*.md", effect: "allow" },
        { action: "fetch", resource: "*", effect: "allow" },
        "not-a-record",
        { action: "", resource: "*", effect: "deny" },
        { action: "edit", resource: "   ", effect: "deny" },
        { action: "edit", resource: "*.ts", effect: "block" },
        { action: "shell", resource: 123, effect: "ask" },
      ],
      (index, item) => invalid.push({ index, item }),
    );

    assert.deepEqual(parsed, {
      shell: [{ resource: "rm *", effect: "deny" }],
      edit: [
        { resource: "*", effect: "deny" },
        { resource: "**/*.md", effect: "allow" },
      ],
    });
    assert.deepEqual(
      invalid.map((entry) => entry.index),
      [4, 5, 6, 7, 8],
    );
  });

  it("reports whitespace-only action as invalid", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    const parsed = parseAgentPermissionRules(
      [{ action: "   \t ", resource: "*", effect: "deny" }],
      (index, item) => invalid.push({ index, item }),
    );
    assert.deepEqual(parsed, { shell: [], edit: [] });
    assert.deepEqual(invalid, [
      { index: 0, item: { action: "   \t ", resource: "*", effect: "deny" } },
    ]);
  });
});

describe("evaluateEditRules", () => {
  const MOLA_RULES: readonly EditRule[] = [
    { resource: "*", effect: "deny" },
    { resource: "**/*.md", effect: "allow" },
  ];

  it("returns null for empty rule sets or empty paths", () => {
    assert.equal(evaluateEditRules("src/app.ts", []), null);
    assert.equal(evaluateEditRules("", MOLA_RULES), null);
    assert.equal(evaluateEditRules("   ", MOLA_RULES), null);
  });

  it("enforces mola deny-all except markdown across relative, nested, and absolute paths", () => {
    assert.equal(evaluateEditRules("README.md", MOLA_RULES), null);
    assert.equal(evaluateEditRules(".zoo/plans/spec.md", MOLA_RULES), null);
    assert.equal(evaluateEditRules("/abs/path/a.md", MOLA_RULES), null);
    assert.equal(
      evaluateEditRules("/repo/.zoo/plans/a.md", MOLA_RULES, "/repo"),
      null,
    );
    assert.equal(
      evaluateEditRules("/repo/README.md", MOLA_RULES, "/repo/"),
      null,
    );

    assert.deepEqual(evaluateEditRules("src/app.ts", MOLA_RULES), {
      effect: "deny",
      resource: "*",
      path: "src/app.ts",
    });
    assert.deepEqual(evaluateEditRules("README.md.bak", MOLA_RULES), {
      effect: "deny",
      resource: "*",
      path: "README.md.bak",
    });
    assert.deepEqual(
      evaluateEditRules("/repo/src/app.ts", MOLA_RULES, "/repo"),
      {
        effect: "deny",
        resource: "*",
        path: "src/app.ts",
      },
    );
    assert.deepEqual(
      evaluateEditRules("/repo/README.md.bak", MOLA_RULES, "/repo"),
      {
        effect: "deny",
        resource: "*",
        path: "README.md.bak",
      },
    );
  });

  it("evaluates paths outside cwd against normalized targetPath", () => {
    const rules: readonly EditRule[] = [
      { resource: "src/*.ts", effect: "ask" },
      { resource: "/outside/**", effect: "deny" },
    ];
    assert.equal(evaluateEditRules("/repo2/src/app.ts", rules, "/repo"), null);
    assert.deepEqual(
      evaluateEditRules("/repo/../outside/secret.txt", rules, "/repo"),
      {
        effect: "deny",
        resource: "/outside/**",
        path: "/outside/secret.txt",
      },
    );
    assert.deepEqual(evaluateEditRules("/other/app.ts", MOLA_RULES, "/repo"), {
      effect: "deny",
      resource: "*",
      path: "/other/app.ts",
    });
  });

  it("distinguishes single-segment * from recursive ** and escapes regex metacharacters", () => {
    const rules: readonly EditRule[] = [
      { resource: ".zoo/plans/*.md", effect: "ask" },
      { resource: "src/**/*.ts", effect: "deny" },
      { resource: "foo+bar(1).[ts]", effect: "deny" },
    ];
    assert.deepEqual(
      evaluateEditRules("/repo/.zoo/plans/spec.md", rules, "/repo"),
      {
        effect: "ask",
        resource: ".zoo/plans/*.md",
        path: ".zoo/plans/spec.md",
      },
    );
    assert.equal(
      evaluateEditRules("/repo/.zoo/plans/nested/spec.md", rules, "/repo"),
      null,
    );
    assert.deepEqual(evaluateEditRules("src/index.ts", rules), {
      effect: "deny",
      resource: "src/**/*.ts",
      path: "src/index.ts",
    });
    assert.deepEqual(evaluateEditRules("src/core/a/b.ts", rules), {
      effect: "deny",
      resource: "src/**/*.ts",
      path: "src/core/a/b.ts",
    });
    assert.deepEqual(evaluateEditRules("foo+bar(1).[ts]", rules), {
      effect: "deny",
      resource: "foo+bar(1).[ts]",
      path: "foo+bar(1).[ts]",
    });
    assert.equal(evaluateEditRules("fooXbar(1).[ts]", rules), null);
  });

  it("applies last-match-wins across deny, ask, and allow", () => {
    const rules: readonly EditRule[] = [
      { resource: "*", effect: "deny" },
      { resource: "src/**", effect: "ask" },
      { resource: "src/safe.ts", effect: "allow" },
    ];
    assert.equal(evaluateEditRules("src/safe.ts", rules), null);
    assert.deepEqual(evaluateEditRules("src/other.ts", rules), {
      effect: "ask",
      resource: "src/**",
      path: "src/other.ts",
    });
    assert.deepEqual(evaluateEditRules("lib/x.ts", rules), {
      effect: "deny",
      resource: "*",
      path: "lib/x.ts",
    });
  });

  it("resolves relative target paths against absolute cwd before matching rules", () => {
    assert.deepEqual(
      evaluateEditRules(
        "../repo/src/app.ts",
        [{ resource: "src/**", effect: "deny" }],
        "/repo",
      ),
      {
        effect: "deny",
        resource: "src/**",
        path: "src/app.ts",
      },
    );
    assert.deepEqual(
      evaluateEditRules(
        "../outside/secret.txt",
        [{ resource: "/outside/**", effect: "deny" }],
        "/repo",
      ),
      {
        effect: "deny",
        resource: "/outside/**",
        path: "/outside/secret.txt",
      },
    );
    assert.deepEqual(
      evaluateEditRules(
        "src/app.ts",
        [{ resource: "/repo/src/**", effect: "deny" }],
        "/repo",
      ),
      {
        effect: "deny",
        resource: "/repo/src/**",
        path: "/repo/src/app.ts",
      },
    );
  });

  it("handles root / in cwd without double slashes", () => {
    assert.deepEqual(
      evaluateEditRules("/a.ts", [{ resource: "a.ts", effect: "deny" }], "/"),
      {
        effect: "deny",
        resource: "a.ts",
        path: "a.ts",
      },
    );
  });
});
