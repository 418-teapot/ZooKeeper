import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseModeProfile } from "../../../src/core/config-parse.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

const POLY_PROFILE = {
  agents: ["dolphin", "mola", "beaver", "lynx", "spider", "eagle", "kiwi"],
  skills: [
    "beaver-tdd",
    "code-review",
    "git-commit",
    "grill",
    "kiwi-distill",
    "kiwi-verify",
    "mola-plan",
    "wiki-ingest",
    "wiki-query",
    "wiki-verify",
  ],
  hooks: [
    "subagent-prompt",
    "subagent-delegation",
    "direct-work-nudge",
    "post-subagent-nudge",
    "json-error-nudge",
    "context-pruning",
  ],
  tools: ["compress", "decompress"],
  commands: ["go", "custom"],
};

function warnsOf(event: string): Array<Record<string, unknown>> {
  return _getBufferForTesting().filter((e) => e.event === event);
}

describe("parseModeProfile — absent or malformed runtime mode/profile", () => {
  it("returns null + warn when rawConfig is null, undefined, or non-object", () => {
    for (const raw of [null, undefined, "poly", ["poly"]]) {
      _resetForTesting();
      assert.equal(parseModeProfile(raw), null);
      assert.equal(warnsOf("mode_config_invalid").length, 1);
    }
  });

  it("returns null + warn when mode is absent, blank, or non-string", () => {
    for (const raw of [
      {},
      { runtime: { validation: {} } },
      { mode: null, profile: POLY_PROFILE },
      { mode: "", profile: POLY_PROFILE },
      { mode: "   ", profile: POLY_PROFILE },
      { mode: 42, profile: POLY_PROFILE },
    ]) {
      _resetForTesting();
      assert.equal(parseModeProfile(raw), null);
      const warns = warnsOf("mode_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "mode");
    }
  });

  it("returns null + warn when profile is absent or not an object", () => {
    for (const raw of [
      { mode: "poly" },
      { mode: "poly", profile: null },
      { mode: "poly", profile: "all" },
      { mode: "poly", profile: ["dolphin"] },
    ]) {
      _resetForTesting();
      assert.equal(parseModeProfile(raw), null);
      const warns = warnsOf("mode_config_invalid");
      assert.equal(warns.length, 1);
      assert.equal(warns[0].key, "profile");
    }
  });
});

describe("parseModeProfile — valid runtime mode & profile", () => {
  it("parses a full profile with all five category lists", () => {
    const result = parseModeProfile({ mode: "poly", profile: POLY_PROFILE });
    assert.ok(result !== null);
    assert.equal(result.name, "poly");
    assert.deepEqual(result.agents, POLY_PROFILE.agents);
    assert.deepEqual(result.skills, POLY_PROFILE.skills);
    assert.deepEqual(result.hooks, POLY_PROFILE.hooks);
    assert.deepEqual(result.tools, POLY_PROFILE.tools);
    assert.deepEqual(result.commands, POLY_PROFILE.commands);
    assert.equal(warnsOf("mode_config_invalid").length, 0);
  });

  it("treats absent categories as empty lists — no default lists", () => {
    const result = parseModeProfile({
      mode: "lite",
      profile: { agents: ["dolphin"] },
    });
    assert.ok(result !== null);
    assert.equal(result.name, "lite");
    assert.deepEqual(result.agents, ["dolphin"]);
    assert.deepEqual(result.skills, []);
    assert.deepEqual(result.hooks, []);
    assert.deepEqual(result.tools, []);
    assert.deepEqual(result.commands, []);
  });

  it("accepts explicitly empty category arrays", () => {
    const result = parseModeProfile({
      mode: "poly",
      profile: { ...POLY_PROFILE, tools: [] },
    });
    assert.ok(result !== null);
    assert.deepEqual(result.tools, []);
  });

  it("ignores unknown keys inside the profile", () => {
    const result = parseModeProfile({
      mode: "poly",
      profile: { ...POLY_PROFILE, future_key: ["x"] },
    });
    assert.ok(result !== null);
    assert.equal(result.name, "poly");
    assert.equal(warnsOf("mode_config_invalid").length, 0);
  });
});

describe("parseModeProfile — invalid categories", () => {
  it("returns null + warn when a category is not an array", () => {
    assert.equal(
      parseModeProfile({
        mode: "poly",
        profile: { ...POLY_PROFILE, tools: "all" },
      }),
      null,
    );
    const warns = warnsOf("mode_config_invalid");
    assert.equal(
      warns.length,
      1,
      "whole-profile discard logs exactly one warn",
    );
    assert.equal(warns[0].key, "tools");
    assert.equal(warns[0].value, "all");
  });

  it("returns null + warn when a category is null or an object", () => {
    assert.equal(
      parseModeProfile({
        mode: "poly",
        profile: { ...POLY_PROFILE, skills: null },
      }),
      null,
    );
    assert.equal(warnsOf("mode_config_invalid").length, 1);

    _resetForTesting();
    assert.equal(
      parseModeProfile({
        mode: "poly",
        profile: { ...POLY_PROFILE, hooks: { task: true } },
      }),
      null,
    );
    assert.equal(warnsOf("mode_config_invalid").length, 1);
  });

  it("returns null + warn when a category array holds a non-string element", () => {
    assert.equal(
      parseModeProfile({
        mode: "poly",
        profile: { ...POLY_PROFILE, agents: ["dolphin", 42] },
      }),
      null,
    );
    const warns = warnsOf("mode_config_invalid");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].key, "agents");
  });
});
