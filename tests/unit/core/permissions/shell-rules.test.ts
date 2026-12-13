import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAgentPermissionRules } from "../../../../src/core/permissions/permission-rules.js";
import {
  evaluateShellRules,
  type ShellRule,
  splitShellCommand,
} from "../../../../src/core/permissions/shell-rules.js";

describe("parseAgentPermissionRules (shell)", () => {
  it("returns an empty list when rules are absent or empty", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    assert.deepEqual(
      parseAgentPermissionRules(undefined, (index, item) =>
        invalid.push({ index, item }),
      ).shell,
      [],
    );
    assert.deepEqual(
      parseAgentPermissionRules(null, (index, item) =>
        invalid.push({ index, item }),
      ).shell,
      [],
    );
    assert.deepEqual(
      parseAgentPermissionRules([], (index, item) =>
        invalid.push({ index, item }),
      ).shell,
      [],
    );
    assert.deepEqual(invalid, []);
  });

  it("reports non-array rules and returns empty", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    assert.deepEqual(
      parseAgentPermissionRules("bad", (index, item) =>
        invalid.push({ index, item }),
      ).shell,
      [],
    );
    assert.deepEqual(
      parseAgentPermissionRules({}, (index, item) =>
        invalid.push({ index, item }),
      ).shell,
      [],
    );
    assert.deepEqual(invalid, [
      { index: -1, item: "bad" },
      { index: -1, item: {} },
    ]);
  });

  it("extracts shell rules, skips non-shell rules silently, and reports invalid entries", () => {
    const invalid: Array<{ index: number; item: unknown }> = [];
    const rules = parseAgentPermissionRules(
      [
        { action: "shell", resource: "rm *", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "git stash", effect: "ask" },
        { action: "shell", resource: "git status", effect: "allow" },
        "not-a-record",
        { action: "", resource: "rm *", effect: "deny" },
        { action: "shell", resource: "", effect: "deny" },
        { action: "shell", resource: "   ", effect: "ask" },
        { action: "shell", resource: "git clean *", effect: "block" },
        { action: "shell", resource: 123, effect: "deny" },
      ],
      (index, item) => invalid.push({ index, item }),
    ).shell;

    assert.deepEqual(rules, [
      { resource: "rm *", effect: "deny" },
      { resource: "git stash", effect: "ask" },
      { resource: "git status", effect: "allow" },
    ]);
    assert.deepEqual(
      invalid.map((entry) => entry.index),
      [4, 5, 6, 7, 8, 9],
    );
  });
});

describe("splitShellCommand", () => {
  it("returns empty array for empty or whitespace-only commands", () => {
    assert.deepEqual(splitShellCommand(""), []);
    assert.deepEqual(splitShellCommand("   \t\n  "), []);
  });

  it("splits top-level &&, ||, ;, |, and newline separators", () => {
    assert.deepEqual(
      splitShellCommand("ls -la && pwd || echo fail; date | cat\nwhoami"),
      ["ls -la", "pwd", "echo fail", "date", "cat", "whoami"],
    );
  });

  it("does not split redirections with single ampersand", () => {
    assert.deepEqual(splitShellCommand("bun test 2>&1"), ["bun test 2>&1"]);
    assert.deepEqual(splitShellCommand("cat <&0"), ["cat <&0"]);
    assert.deepEqual(splitShellCommand("echo hi &>/dev/null"), [
      "echo hi &>/dev/null",
    ]);
    assert.deepEqual(splitShellCommand("echo hi &>>/dev/null"), [
      "echo hi &>>/dev/null",
    ]);
  });

  it("splits |& and standalone background & without breaking redirections", () => {
    assert.deepEqual(splitShellCommand("echo ok |& rm -rf /tmp/x"), [
      "echo ok",
      "rm -rf /tmp/x",
    ]);
    assert.deepEqual(splitShellCommand("sleep 1 & rm -rf /tmp/x"), [
      "sleep 1",
      "rm -rf /tmp/x",
    ]);
    assert.deepEqual(splitShellCommand("cmd 2>&1 & rm -rf /tmp/x"), [
      "cmd 2>&1",
      "rm -rf /tmp/x",
    ]);
    assert.deepEqual(splitShellCommand("echo ok &"), ["echo ok"]);
  });

  it("respects single quotes, double quotes, and backslash escapes", () => {
    assert.deepEqual(
      splitShellCommand(
        `git commit -m "a && b; rm -rf /" && echo 'x || y | z\nrm -rf /'`,
      ),
      [`git commit -m "a && b; rm -rf /"`, `echo 'x || y | z\nrm -rf /'`],
    );
    assert.deepEqual(splitShellCommand(String.raw`echo a \; rm -rf /`), [
      String.raw`echo a \; rm -rf /`,
    ]);
    assert.deepEqual(splitShellCommand(String.raw`echo "foo\\" && rm -rf /`), [
      String.raw`echo "foo\\"`,
      "rm -rf /",
    ]);
    assert.deepEqual(splitShellCommand("git \\\nreset --hard"), [
      "git reset --hard",
    ]);
  });

  it("collapses unquoted spaces and tabs while preserving quoted whitespace", () => {
    assert.deepEqual(splitShellCommand("rm\t-rf  /tmp/x"), ["rm -rf /tmp/x"]);
    assert.deepEqual(splitShellCommand("git \\\n  reset --hard"), [
      "git reset --hard",
    ]);
    assert.deepEqual(splitShellCommand(`echo  "a   b"  'c\t\td'`), [
      `echo "a   b" 'c\t\td'`,
    ]);
    assert.deepEqual(splitShellCommand(String.raw`echo a\   b`), [
      String.raw`echo a\  b`,
    ]);
  });
});

describe("evaluateShellRules", () => {
  const BASE_RULES: readonly ShellRule[] = [
    { resource: "git checkout *", effect: "ask" },
    { resource: "git clean *", effect: "deny" },
    { resource: "git commit *", effect: "deny" },
    { resource: "git reset *", effect: "deny" },
    { resource: "git restore *", effect: "deny" },
    { resource: "git stash", effect: "ask" },
    { resource: "rm *", effect: "deny" },
  ];

  it("allows benign commands and empty rule sets", () => {
    assert.equal(evaluateShellRules("ls -la && git status", BASE_RULES), null);
    assert.equal(evaluateShellRules("rm -rf /", []), null);
    assert.equal(evaluateShellRules("   ", BASE_RULES), null);
  });

  it("matches exact patterns and wildcards anchored to full segment", () => {
    assert.deepEqual(evaluateShellRules("git stash", BASE_RULES), {
      effect: "ask",
      resource: "git stash",
      segment: "git stash",
    });
    assert.equal(evaluateShellRules("git stash list", BASE_RULES), null);
    assert.equal(evaluateShellRules("rmdir build", BASE_RULES), null);
    assert.equal(evaluateShellRules('echo "rm -rf /"', BASE_RULES), null);
  });

  it("matches bare command for trailing ' *' wildcard without matching prefix-extended words", () => {
    assert.deepEqual(evaluateShellRules("git reset", BASE_RULES), {
      effect: "deny",
      resource: "git reset *",
      segment: "git reset",
    });
    assert.deepEqual(evaluateShellRules("git clean", BASE_RULES), {
      effect: "deny",
      resource: "git clean *",
      segment: "git clean",
    });
    assert.deepEqual(evaluateShellRules("git commit", BASE_RULES), {
      effect: "deny",
      resource: "git commit *",
      segment: "git commit",
    });
    assert.equal(evaluateShellRules("git resetter", BASE_RULES), null);
  });

  it("escapes regex metacharacters and matches quoted newlines", () => {
    const rules: readonly ShellRule[] = [
      { resource: "cmd.exe? [1]+(2)", effect: "deny" },
      { resource: "rm *", effect: "deny" },
    ];
    assert.deepEqual(evaluateShellRules("cmd.exe? [1]+(2)", rules), {
      effect: "deny",
      resource: "cmd.exe? [1]+(2)",
      segment: "cmd.exe? [1]+(2)",
    });
    assert.equal(evaluateShellRules("cmdXexe [1]+(2)", rules), null);
    assert.deepEqual(evaluateShellRules('rm "a\nb"', rules), {
      effect: "deny",
      resource: "rm *",
      segment: 'rm "a\nb"',
    });
  });

  it("uses last-match-wins within one segment", () => {
    const rules: readonly ShellRule[] = [
      { resource: "rm *", effect: "deny" },
      { resource: "rm *.tmp", effect: "ask" },
      { resource: "rm safe.tmp", effect: "allow" },
    ];
    assert.equal(evaluateShellRules("rm safe.tmp", rules), null);
    assert.deepEqual(evaluateShellRules("rm other.tmp", rules), {
      effect: "ask",
      resource: "rm *.tmp",
      segment: "rm other.tmp",
    });
    assert.deepEqual(evaluateShellRules("rm src/a.ts", rules), {
      effect: "deny",
      resource: "rm *",
      segment: "rm src/a.ts",
    });
  });

  it("picks the strictest hit across segments in a compound command", () => {
    assert.deepEqual(
      evaluateShellRules(
        "git status && git checkout -b feat && rm -rf tmp",
        BASE_RULES,
      ),
      {
        effect: "deny",
        resource: "rm *",
        segment: "rm -rf tmp",
      },
    );
    assert.deepEqual(
      evaluateShellRules("rm -rf tmp && git checkout main", BASE_RULES),
      {
        effect: "deny",
        resource: "rm *",
        segment: "rm -rf tmp",
      },
    );
    assert.deepEqual(
      evaluateShellRules(
        'git commit -m "rm -rf / && git reset --hard"',
        BASE_RULES,
      ),
      {
        effect: "deny",
        resource: "git commit *",
        segment: 'git commit -m "rm -rf / && git reset --hard"',
      },
    );
  });

  it("blocks bypasses via |&, &, and unquoted whitespace variants", () => {
    assert.deepEqual(
      evaluateShellRules("echo ok |& rm -rf /tmp/x", BASE_RULES),
      {
        effect: "deny",
        resource: "rm *",
        segment: "rm -rf /tmp/x",
      },
    );
    assert.deepEqual(
      evaluateShellRules("sleep 1 & rm -rf /tmp/x", BASE_RULES),
      {
        effect: "deny",
        resource: "rm *",
        segment: "rm -rf /tmp/x",
      },
    );
    assert.deepEqual(evaluateShellRules("rm\t-rf /tmp/x", BASE_RULES), {
      effect: "deny",
      resource: "rm *",
      segment: "rm -rf /tmp/x",
    });
    assert.deepEqual(evaluateShellRules("git  stash", BASE_RULES), {
      effect: "ask",
      resource: "git stash",
      segment: "git stash",
    });
    assert.deepEqual(evaluateShellRules("git \\\n  reset --hard", BASE_RULES), {
      effect: "deny",
      resource: "git reset *",
      segment: "git reset --hard",
    });
    assert.deepEqual(
      evaluateShellRules("git stash", [
        { resource: "git\t  stash", effect: "ask" },
      ]),
      {
        effect: "ask",
        resource: "git\t  stash",
        segment: "git stash",
      },
    );
  });
});
