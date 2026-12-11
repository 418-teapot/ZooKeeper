import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModeProfile } from "../../../../src/core/config-types.js";
import type { Capabilities } from "../../../../src/core/ports/index.js";
import { definePromptAgent } from "../../../../src/core/unit.js";
import {
  judgeDelegationTarget,
  unit,
} from "../../../../src/hooks/subagent-delegation/index.js";
import { composeForTest } from "../../../testkits/compose.js";

describe("judgeDelegationTarget — missing caller", () => {
  it("refuses when the caller cannot be resolved", () => {
    const refusal = judgeDelegationTarget({
      caller: undefined,
      target: "beaver",
    });
    assert.ok(refusal !== null, "an unknown caller must be refused");
    assert.ok(refusal.reason.includes("无法确定调用者身份"));
  });

  it("refuses when the caller is an empty string", () => {
    const refusal = judgeDelegationTarget({ caller: "", target: "beaver" });
    assert.ok(refusal !== null, "an empty caller must be refused");
    assert.ok(refusal.reason.includes("无法确定调用者身份"));
  });
});

describe("judgeDelegationTarget — missing target", () => {
  it("allows when the target is missing from the request", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "mola", target: undefined }),
      null,
    );
  });

  it("allows when the target is an empty string", () => {
    assert.equal(judgeDelegationTarget({ caller: "mola", target: "" }), null);
  });
});

const BASE_CAPS: Partial<Capabilities> = {
  limits: {},
  contextConfig: {},
  directory: "/tmp/zoo",
  resolveAgent: () => undefined,
};

const HOOK_PROFILE: ModeProfile = {
  name: "test",
  agents: [],
  skills: [],
  hooks: ["subagent-delegation"],
  tools: [],
  commands: [],
};

describe("subagent-delegation unit — capability gate", () => {
  it("skips the unit when the host cannot resolve a caller or a role map", () => {
    const result = composeForTest(HOOK_PROFILE, [unit], BASE_CAPS);
    assert.equal(result.gate, null);
    assert.deepEqual(result.report.skipped, [
      {
        name: "subagent-delegation",
        missing: ["resolveCallerAgent", "agentModes"],
      },
    ]);
  });

  it("skips the unit when the host declares no agent-mode map", () => {
    const result = composeForTest(HOOK_PROFILE, [unit], {
      ...BASE_CAPS,
      resolveCallerAgent: async () => "beaver",
    });
    assert.equal(result.gate, null);
    assert.deepEqual(result.report.skipped, [
      { name: "subagent-delegation", missing: ["agentModes"] },
    ]);
  });

  it("composes the judge when the host provides the caller resolver", () => {
    const result = composeForTest(HOOK_PROFILE, [unit], {
      ...BASE_CAPS,
      agentModes: { beaver: "subagent", kiwi: "subagent" },
      resolveCallerAgent: async () => "beaver",
    });
    assert.deepEqual(result.report.skipped, []);
    assert.equal(result.gateNeedsCaller, true);
    const refusal = result.gate?.({ caller: "beaver", target: "kiwi" });
    assert.ok(refusal !== null && refusal !== undefined);
    assert.ok(refusal.reason.includes("not allowed"));
  });
});

const GATE_MODES = {
  dolphin: "primary",
  mola: "primary",
  beaver: "subagent",
  lynx: "subagent",
  spider: "subagent",
} as const;

const SELECTED_PROFILE: ModeProfile = {
  ...HOOK_PROFILE,
  agents: ["dolphin", "mola", "beaver", "lynx"],
};

const AGENT_UNITS = ["dolphin", "mola", "beaver", "lynx", "spider"].map(
  (name) => definePromptAgent(name, "prompt"),
);

function selectedGate() {
  const result = composeForTest(
    SELECTED_PROFILE,
    [unit, ...AGENT_UNITS],
    {
      ...BASE_CAPS,
      agentModes: GATE_MODES,
      resolveCallerAgent: async () => "beaver",
    },
    GATE_MODES,
  );
  assert.deepEqual(result.report.skipped, []);
  assert.ok(result.gate !== null, "the judge must compose");
  return result.gate;
}

describe("composed gate — selected targets", () => {
  it("refuses a configured subagent the profile does not select", () => {
    const refusal = selectedGate()({ caller: "dolphin", target: "spider" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("spider"));
    assert.ok(refusal.reason.includes("未在当前 profile 的 agents 中启用"));
  });

  it("allows a selected subagent for an unrestricted caller", () => {
    assert.equal(selectedGate()({ caller: "dolphin", target: "beaver" }), null);
  });

  it("refuses a selected primary as a target", () => {
    const refusal = selectedGate()({ caller: "dolphin", target: "mola" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("不是可委派的子 agent"));
  });

  it("keeps the allowlist refusal for a restricted caller", () => {
    const refusal = selectedGate()({ caller: "mola", target: "beaver" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("mola can only delegate to"));
  });

  it("allows a restricted caller a selected allowlisted target", () => {
    assert.equal(selectedGate()({ caller: "mola", target: "lynx" }), null);
  });

  it("keeps refusing an unresolved caller", () => {
    const refusal = selectedGate()({ caller: undefined, target: "beaver" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("无法确定调用者身份"));
  });

  it("keeps allowing a missing target", () => {
    assert.equal(selectedGate()({ caller: "dolphin" }), null);
  });
});

describe("composed gate — structured refusal cause", () => {
  it("carries the target-role cause for a configured primary", () => {
    const refusal = selectedGate()({ caller: "dolphin", target: "mola" });
    assert.equal(refusal?.cause, "not-a-subagent");
  });

  it("carries the target-role cause for an unselected subagent", () => {
    const refusal = selectedGate()({ caller: "dolphin", target: "spider" });
    assert.equal(refusal?.cause, "not-selected");
  });

  it("leaves the allowlist refusal without a cause", () => {
    const refusal = selectedGate()({ caller: "mola", target: "beaver" });
    assert.ok(refusal !== null);
    assert.equal(refusal.cause, undefined);
  });
});

describe("judgeDelegationTarget — mola allowlisted", () => {
  it("allows mola to delegate to lynx", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "mola", target: "lynx" }),
      null,
    );
  });

  it("allows mola to delegate to spider", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "mola", target: "spider" }),
      null,
    );
  });
});

describe("judgeDelegationTarget — mola blocked", () => {
  it("blocks mola delegating to beaver", () => {
    const refusal = judgeDelegationTarget({ caller: "mola", target: "beaver" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("mola can only delegate to lynx"));
    assert.ok(refusal.reason.includes("beaver"));
    assert.ok(refusal.reason.includes("not allowed"));
  });

  it("blocks mola delegating to eagle", () => {
    const refusal = judgeDelegationTarget({ caller: "mola", target: "eagle" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("eagle"));
  });

  it("blocks mola delegating to kiwi", () => {
    const refusal = judgeDelegationTarget({ caller: "mola", target: "kiwi" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("kiwi"));
  });

  it("refusal lists the allowed targets", () => {
    const refusal = judgeDelegationTarget({ caller: "mola", target: "beaver" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("Allowed targets:"));
    assert.ok(refusal.reason.includes("lynx"));
    assert.ok(refusal.reason.includes("spider"));
  });

  it("refusal includes caller-specific guidance", () => {
    const refusal = judgeDelegationTarget({ caller: "mola", target: "beaver" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("plan TODOs"));
    assert.ok(refusal.reason.includes("execution belongs to dolphin"));
  });
});

describe("judgeDelegationTarget — beaver allowlisted", () => {
  it("allows beaver to delegate to lynx", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "beaver", target: "lynx" }),
      null,
    );
  });

  it("allows beaver to delegate to spider", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "beaver", target: "spider" }),
      null,
    );
  });
});

describe("judgeDelegationTarget — beaver blocked", () => {
  it("blocks beaver delegating to dolphin", () => {
    const refusal = judgeDelegationTarget({
      caller: "beaver",
      target: "dolphin",
    });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("beaver can only delegate to lynx"));
    assert.ok(refusal.reason.includes("dolphin"));
  });

  it("blocks beaver delegating to mola", () => {
    const refusal = judgeDelegationTarget({ caller: "beaver", target: "mola" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("mola"));
  });

  it("blocks beaver delegating to eagle", () => {
    const refusal = judgeDelegationTarget({
      caller: "beaver",
      target: "eagle",
    });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("eagle"));
  });

  it("blocks beaver delegating to kiwi", () => {
    const refusal = judgeDelegationTarget({ caller: "beaver", target: "kiwi" });
    assert.ok(refusal !== null);
    assert.ok(refusal.reason.includes("kiwi"));
  });
});

describe("judgeDelegationTarget — dolphin unrestricted", () => {
  it("allows dolphin to delegate to beaver", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "dolphin", target: "beaver" }),
      null,
    );
  });

  it("allows dolphin to delegate to eagle", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "dolphin", target: "eagle" }),
      null,
    );
  });

  it("allows dolphin to delegate to lynx", () => {
    assert.equal(
      judgeDelegationTarget({ caller: "dolphin", target: "lynx" }),
      null,
    );
  });
});
