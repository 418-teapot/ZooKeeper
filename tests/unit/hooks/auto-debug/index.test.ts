import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import type { ModeProfile } from "../../../../src/core/config-types.js";
import type { Capabilities } from "../../../../src/core/ports/index.js";
import { unit } from "../../../../src/hooks/auto-debug/index.js";
import {
  createCaseFixture,
  requireZdebugBinary,
} from "../../../testkits/auto-debug.js";
import { composeForTest, facts } from "../../../testkits/compose.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function makeDeps(
  partial: Record<string, unknown>,
  directory = "/ws",
): Partial<Capabilities> {
  return {
    limits: {},
    contextConfig: {},
    autoDebugConfig: { maxWakes: 3 },
    client: {},
    directory,
    resolveAgent: () => undefined,
    ...partial,
  } as unknown as Partial<Capabilities>;
}

async function settle(deps: Partial<Capabilities>) {
  const composed = unit.create(deps, facts());
  assert.equal(composed.onSettled.length, 1);
  return composed.onSettled[0].handle({
    sessionID: "s1",
    hadActivity: true,
    signal: new AbortController().signal,
  });
}

async function withZdebugInPath<T>(fn: () => Promise<T>): Promise<T> {
  const binaryDir = dirname(requireZdebugBinary());
  const origPath = process.env.PATH;
  process.env.PATH = `${binaryDir}:${origPath ?? ""}`;
  try {
    return await fn();
  } finally {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
  }
}

describe("auto-debug unit — descriptor", () => {
  it("registers under the auto-debug hook name without test-double wants", () => {
    assert.equal(unit.name, "auto-debug");
    assert.equal(unit.kind, "hook");
    assert.deepEqual(unit.needs, ["autoDebugConfig", "directory"]);
    assert.deepEqual(unit.wants, []);
  });

  it("contributes only the onSettled slot", () => {
    const composed = unit.create(makeDeps({}), facts());
    assert.deepEqual(composed.afterExec, []);
    assert.deepEqual(composed.transform, []);
    assert.deepEqual(composed.textComplete, []);
    assert.deepEqual(composed.toolDefinition, []);
    assert.deepEqual(composed.delegation, []);
    assert.equal(composed.onSettled.length, 1);
    assert.equal(composed.onSettled[0].name, "autoDebug");
    assert.equal(composed.onSettled[0].maxWakes, 3);
  });

  it("declares the parsed max_wakes as its wake allowance", () => {
    const composed = unit.create(
      makeDeps({
        autoDebugConfig: { maxWakes: 7 },
      }),
      facts(),
    );
    assert.equal(composed.onSettled[0].maxWakes, 7);
  });

  it("is skipped by the composition without a valid config", () => {
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: ["auto-debug"],
      tools: [],
      commands: [],
    };
    const result = composeForTest(
      profile,
      [unit],
      makeDeps({ autoDebugConfig: undefined }),
    );
    assert.deepEqual(result.onSettled, []);
    assert.deepEqual(result.report.skipped, [
      { name: "auto-debug", missing: ["autoDebugConfig"] },
    ]);
  });
});

describe("auto-debug unit — onSettled judgment", () => {
  it("silences no-case when no Case exists in the workspace", async () => {
    const workspace = makeTmpDir("zoo-ad-unit-empty");
    try {
      const decision = await settle(makeDeps({}, workspace));
      assert.deepEqual(decision, { kind: "silence", reason: "no-case" });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("wakes when the verification experiment is still failing", async () => {
    await withZdebugInPath(async () => {
      const fixture = await createCaseFixture({ verifyCommand: "exit 1" });
      try {
        const decision = await settle(makeDeps({}, fixture.workspace));
        assert.equal(decision.kind, "wake");
        if (decision.kind !== "wake") return;
        assert.ok(decision.text.includes("判据重跑结果"));
        assert.ok(decision.text.includes(".zoo/debug/CASE-1/summary.md"));
      } finally {
        fixture.dispose();
      }
    });
  });

  it("converges when the verification experiment passes", async () => {
    await withZdebugInPath(async () => {
      const fixture = await createCaseFixture({ verifyCommand: "exit 0" });
      try {
        const decision = await settle(makeDeps({}, fixture.workspace));
        assert.deepEqual(decision, { kind: "silence", reason: "converged" });
      } finally {
        fixture.dispose();
      }
    });
  });
});
