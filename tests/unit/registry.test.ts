import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { Capabilities } from "../../src/core/ports/index.js";
import { planSelection } from "../../src/core/selection.js";
import { type CapabilityKey, defineSkill } from "../../src/core/unit.js";
import { discoverSkillUnits, REGISTRY } from "../../src/registry.js";
import { facts } from "../testkits/compose.js";
import { makeTmpDir } from "../testkits/tmp.js";

const DEPS: Partial<Capabilities> = {
  limits: {},
  contextConfig: {},
  directory: "/tmp/zoo",
  resolveAgent: () => undefined,
};
const ACTIVE_SET = facts();

const dirs: string[] = [];

function tmpDir(): string {
  const dir = makeTmpDir("zoo-registry-test");
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

describe("discoverSkillUnits", () => {
  it("generates sorted, data-only units from the skill subdirectories", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "zebra"));
    mkdirSync(join(dir, "alpha"));
    mkdirSync(join(dir, "mike"));

    const units = discoverSkillUnits(dir);

    assert.deepEqual(
      units.map((u) => u.name),
      ["alpha", "mike", "zebra"],
    );
    for (const unit of units) {
      assert.equal(unit.kind, "skill");
      assert.deepEqual(unit.needs, []);
      assert.deepEqual(unit.requires, []);
      assert.deepEqual(unit.create(DEPS, ACTIVE_SET), {
        kind: "skill",
        skills: [{ name: unit.name }],
      });
    }
  });

  it("uses declared skill descriptors when provided and defaults others", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "compress-usage"));
    mkdirSync(join(dir, "git-commit"));

    const declared = [
      defineSkill({
        name: "compress-usage",
        needs: [],
        requires: [{ kind: "tool", name: "compress" }],
        create: () => ({ kind: "skill", skills: [{ name: "compress-usage" }] }),
      }),
    ];

    const units = discoverSkillUnits(dir, declared);

    assert.equal(units[0]?.name, "compress-usage");
    assert.deepEqual(units[0]?.requires, [{ kind: "tool", name: "compress" }]);
    assert.equal(units[1]?.name, "git-commit");
    assert.deepEqual(units[1]?.requires, []);
  });

  it("excludes non-directory entries (plain files)", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "a-real-skill"));
    writeFileSync(join(dir, "not-a-skill.txt"), "plain file", "utf-8");

    const units = discoverSkillUnits(dir);

    assert.deepEqual(
      units.map((u) => u.name),
      ["a-real-skill"],
    );
  });

  it("follows a symbolic link that points to a real directory", () => {
    const dir = tmpDir();
    const target = join(tmpDir(), "target-skill-dir");
    mkdirSync(target);
    symlinkSync(target, join(dir, "linked-skill"), "dir");

    const units = discoverSkillUnits(dir);

    assert.deepEqual(
      units.map((u) => u.name),
      ["linked-skill"],
    );
    for (const unit of units) {
      assert.equal(unit.kind, "skill");
      assert.deepEqual(unit.needs, []);
      assert.deepEqual(unit.requires, []);
      assert.deepEqual(unit.create(DEPS, ACTIVE_SET), {
        kind: "skill",
        skills: [{ name: unit.name }],
      });
    }
  });

  it("skips a broken symbolic link and keeps the other entries", () => {
    const dir = tmpDir();
    mkdirSync(join(dir, "real-skill"));
    symlinkSync(join(dir, "no-such-target"), join(dir, "dangling-link"), "dir");

    const units = discoverSkillUnits(dir);

    assert.deepEqual(
      units.map((u) => u.name),
      ["real-skill"],
    );
  });

  it("returns an empty list when the directory does not exist", () => {
    const units = discoverSkillUnits(join(tmpDir(), "missing"));
    assert.deepEqual(units, []);
  });

  it("returns an empty list when the path is not a directory", () => {
    const dir = tmpDir();
    const file = join(dir, "file.txt");
    writeFileSync(file, "x", "utf-8");

    assert.deepEqual(discoverSkillUnits(file), []);
  });
});

describe("REGISTRY — capability declarations", () => {
  it("declares each key at most once per unit", () => {
    for (const unit of REGISTRY) {
      assert.equal(
        new Set(unit.needs).size,
        unit.needs.length,
        `${unit.name} repeats a key in needs`,
      );
      assert.equal(
        new Set(unit.wants).size,
        unit.wants.length,
        `${unit.name} repeats a key in wants`,
      );
    }
  });

  it("declares no key as both a need and a want", () => {
    for (const unit of REGISTRY) {
      const wanted = new Set(unit.wants);

      assert.deepEqual(
        unit.needs.filter((key) => wanted.has(key)),
        [],
        `${unit.name} declares one key in both lists`,
      );
    }
  });

  it("resolves every unit.requires reference in REGISTRY without self-references", () => {
    for (const unit of REGISTRY) {
      for (const ref of unit.requires) {
        assert.equal(
          ref.kind === unit.kind && ref.name === unit.name,
          false,
          `${unit.kind}:${unit.name} must not require itself`,
        );
        assert.ok(
          REGISTRY.some((u) => u.kind === ref.kind && u.name === ref.name),
          `${unit.kind}:${unit.name} requires unknown ${ref.kind}:${ref.name}`,
        );
      }
    }
  });

  it("gates compress-usage and auto-debug skills via unit requires", () => {
    const compressSkill = REGISTRY.find(
      (u) => u.kind === "skill" && u.name === "compress-usage",
    );
    const autoDebugSkill = REGISTRY.find(
      (u) => u.kind === "skill" && u.name === "auto-debug",
    );
    const gitCommitSkill = REGISTRY.find(
      (u) => u.kind === "skill" && u.name === "git-commit",
    );

    assert.deepEqual(compressSkill?.needs, []);
    assert.deepEqual(compressSkill?.requires, [
      { kind: "tool", name: "compress" },
      { kind: "tool", name: "decompress" },
    ]);
    assert.deepEqual(autoDebugSkill?.needs, []);
    assert.deepEqual(autoDebugSkill?.requires, [
      { kind: "hook", name: "auto-debug" },
    ]);
    assert.deepEqual(gitCommitSkill?.needs, []);
    assert.deepEqual(gitCommitSkill?.requires, []);

    const skillsOnlyProfile = {
      name: "poly",
      agents: [],
      skills: ["compress-usage", "auto-debug", "git-commit"],
      hooks: [],
      tools: [],
      commands: [],
    };
    const fullCaps = new Set<CapabilityKey>([
      "toolHost",
      "contextConfig",
      "contextRuntime",
      "autoDebugConfig",
      "directory",
    ]);

    const missingCompanions = planSelection({
      profile: skillsOnlyProfile,
      units: REGISTRY,
      available: fullCaps,
      agentModes: {},
    });
    assert.deepEqual(missingCompanions.report.selected, ["git-commit"]);
    assert.deepEqual(missingCompanions.report.skipped, [
      { name: "auto-debug", missing: ["hook:auto-debug"] },
      {
        name: "compress-usage",
        missing: ["tool:compress", "tool:decompress"],
      },
    ]);
    assert.deepEqual(missingCompanions.report.unknown, []);

    const pairedProfile = {
      ...skillsOnlyProfile,
      hooks: ["auto-debug"],
      tools: ["compress", "decompress"],
    };

    const missingCapabilities = planSelection({
      profile: pairedProfile,
      units: REGISTRY,
      available: new Set<CapabilityKey>(["limits"]),
      agentModes: {},
    });
    assert.deepEqual(missingCapabilities.report.selected, ["git-commit"]);
    assert.deepEqual(missingCapabilities.report.skipped, [
      { name: "auto-debug", missing: ["autoDebugConfig", "directory"] },
      {
        name: "compress",
        missing: ["toolHost", "contextConfig", "contextRuntime"],
      },
      {
        name: "decompress",
        missing: ["toolHost", "contextConfig", "contextRuntime"],
      },
      { name: "auto-debug", missing: ["hook:auto-debug"] },
      {
        name: "compress-usage",
        missing: ["tool:compress", "tool:decompress"],
      },
    ]);

    const selectedSelection = planSelection({
      profile: pairedProfile,
      units: REGISTRY,
      available: fullCaps,
      agentModes: {},
    });
    assert.deepEqual(selectedSelection.report.selected, [
      "auto-debug",
      "compress",
      "decompress",
      "auto-debug",
      "compress-usage",
      "git-commit",
    ]);
    assert.deepEqual(selectedSelection.report.skipped, []);
  });
});
