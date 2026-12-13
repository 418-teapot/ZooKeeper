import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModeProfile } from "../../../src/core/config-types.js";
import { derivePrimaries, planSelection } from "../../../src/core/selection.js";
import type {
  CapabilityKey,
  UnitDescriptor,
  UnitKind,
  UnitRef,
} from "../../../src/core/unit.js";

function mockUnit(
  name: string,
  kind: UnitKind,
  needs: readonly CapabilityKey[] = [],
  requires: readonly UnitRef[] = [],
): UnitDescriptor {
  return {
    name,
    kind,
    needs,
    wants: [],
    uses: [],
    requires,
    create() {
      throw new Error("the planner must never instantiate a unit");
    },
  } as UnitDescriptor;
}

const UNITS: UnitDescriptor[] = [
  mockUnit("pruning", "hook"),
  mockUnit("compress", "tool"),
  mockUnit("dolphin", "agent"),
  mockUnit("switch", "command"),
  mockUnit("mola", "agent"),
  mockUnit("beaver-tdd", "skill"),
];

const PROFILE: ModeProfile = {
  name: "poly",
  agents: ["mola", "dolphin"],
  skills: ["beaver-tdd"],
  hooks: ["pruning"],
  tools: ["compress"],
  commands: ["switch"],
};

describe("planSelection — registry order", () => {
  it("selects the enabled units in registry order, not profile order", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(
      selection.chosen.map((unit) => unit.name),
      ["pruning", "compress", "dolphin", "switch", "mola", "beaver-tdd"],
    );
    assert.deepEqual(selection.report.selected, [
      "pruning",
      "compress",
      "dolphin",
      "switch",
      "mola",
      "beaver-tdd",
    ]);
    assert.deepEqual(selection.report.skipped, []);
    assert.deepEqual(selection.report.unknown, []);
  });

  it("keeps the profile's declaration order in the category facts", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.agents, ["mola", "dolphin"]);
    assert.deepEqual(selection.tools, ["compress"]);
  });

  it("keeps no global view for a category without a consuming unit", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(Object.keys(selection).sort(), [
      "agents",
      "chosen",
      "orchestrator",
      "primaries",
      "report",
      "status",
      "tools",
    ]);
  });

  it("hands back the very descriptors the registry declares", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.equal(selection.chosen[0], UNITS[0]);
    assert.equal(selection.chosen[2], UNITS[2]);
  });
});

describe("planSelection — needs", () => {
  it("skips a unit whose needs are unavailable and records the keys", () => {
    const units = [
      mockUnit("fetch", "tool", ["htmlConverter", "truncateHead"]),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: [],
      skills: [],
      hooks: [],
      tools: ["fetch"],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(["truncateHead"]),
      agentModes: {},
    });

    assert.deepEqual(selection.chosen, []);
    assert.deepEqual(selection.report.skipped, [
      { name: "fetch", missing: ["htmlConverter"] },
    ]);
    assert.deepEqual(selection.report.selected, []);
    assert.deepEqual(selection.tools, []);
  });

  it("selects a unit whose needs are all available", () => {
    const units = [
      mockUnit("fetch", "tool", ["htmlConverter", "truncateHead"]),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: [],
      skills: [],
      hooks: [],
      tools: ["fetch"],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(["htmlConverter", "truncateHead"]),
      agentModes: {},
    });

    assert.deepEqual(selection.report.selected, ["fetch"]);
    assert.deepEqual(selection.tools, ["fetch"]);
  });

  it("drops a needs-skipped agent from the agent facts", () => {
    const units = [
      mockUnit("dolphin", "agent"),
      mockUnit("mola", "agent", ["toolHost"]),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: ["dolphin", "mola"],
      skills: [],
      hooks: [],
      tools: [],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.agents, ["dolphin"]);
    assert.deepEqual(selection.report.skipped, [
      { name: "mola", missing: ["toolHost"] },
    ]);
  });

  it("treats a want as non-blocking", () => {
    const units: UnitDescriptor[] = [
      {
        name: "custom",
        kind: "command",
        needs: [],
        wants: ["toolHost", "contextConfig"],
        uses: [],
        requires: [],
        create: () => {
          throw new Error("never called");
        },
      } as UnitDescriptor,
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: [],
      skills: [],
      hooks: [],
      tools: [],
      commands: ["custom"],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.report.selected, ["custom"]);
    assert.deepEqual(selection.report.skipped, []);
  });
});

describe("planSelection — unknown profile names", () => {
  it("records names the registry cannot resolve, per category", () => {
    const profile: ModeProfile = {
      name: "p",
      agents: ["dolphin", "ghost"],
      skills: [],
      hooks: [],
      tools: ["ghost-tool"],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.report.unknown, [
      { category: "agents", name: "ghost" },
      { category: "tools", name: "ghost-tool" },
    ]);
    assert.deepEqual(selection.agents, ["dolphin"]);
    assert.deepEqual(selection.tools, []);
  });

  it("reports a name listed under another category as unknown", () => {
    const units = [
      mockUnit("context-pruning", "hook"),
      mockUnit("compress", "tool"),
      mockUnit("dolphin", "agent"),
      mockUnit("beaver-tdd", "skill"),
      mockUnit("go", "command"),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: ["context-pruning"],
      skills: ["compress"],
      hooks: ["go"],
      tools: ["dolphin"],
      commands: ["beaver-tdd"],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.report.selected, []);
    assert.deepEqual(selection.report.unknown, [
      { category: "agents", name: "context-pruning" },
      { category: "skills", name: "compress" },
      { category: "hooks", name: "go" },
      { category: "tools", name: "dolphin" },
      { category: "commands", name: "beaver-tdd" },
    ]);
    assert.deepEqual(selection.agents, []);
    assert.deepEqual(selection.tools, []);
  });

  it("selects a name listed under its own category", () => {
    const units = [
      mockUnit("context-pruning", "hook"),
      mockUnit("compress", "tool"),
      mockUnit("dolphin", "agent"),
      mockUnit("beaver-tdd", "skill"),
      mockUnit("go", "command"),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: ["dolphin"],
      skills: ["beaver-tdd"],
      hooks: ["context-pruning"],
      tools: ["compress"],
      commands: ["go"],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.report.selected, [
      "context-pruning",
      "compress",
      "dolphin",
      "beaver-tdd",
      "go",
    ]);
    assert.deepEqual(selection.report.unknown, []);
  });
});

describe("planSelection — null profile", () => {
  it("selects nothing and reports nothing unknown", () => {
    const selection = planSelection({
      profile: null,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.chosen, []);
    assert.deepEqual(selection.report, {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    });
    assert.deepEqual(selection.agents, []);
    assert.deepEqual(selection.primaries, []);
    assert.deepEqual(selection.tools, []);
    assert.equal(selection.orchestrator, undefined);
    assert.equal(selection.status, "disabled");
  });
});

describe("planSelection — primaries", () => {
  it("derives the primaries from the selected agents in profile order", () => {
    const units = [
      mockUnit("dolphin", "agent"),
      mockUnit("mola", "agent"),
      mockUnit("beaver", "agent"),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: ["mola", "beaver", "dolphin"],
      skills: [],
      hooks: [],
      tools: [],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {
        dolphin: "primary",
        mola: "primary",
        beaver: "subagent",
      },
    });

    assert.deepEqual(selection.primaries, ["mola", "dolphin"]);
  });

  it("is empty when no selected agent is marked primary", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: { dolphin: "subagent", mola: "subagent" },
    });

    assert.deepEqual(selection.primaries, []);
  });

  it("excludes a needs-skipped agent from the primaries", () => {
    const units = [
      mockUnit("dolphin", "agent"),
      mockUnit("mola", "agent", ["toolHost"]),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: ["mola", "dolphin"],
      skills: [],
      hooks: [],
      tools: [],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: { dolphin: "primary", mola: "primary" },
    });

    assert.deepEqual(selection.agents, ["dolphin"]);
    assert.deepEqual(selection.primaries, ["dolphin"]);
  });

  it("is empty when no agent modes are configured", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.primaries, []);
  });
});

describe("planSelection — orchestrator role policy", () => {
  const ROLE_UNITS: UnitDescriptor[] = [
    mockUnit("dolphin", "agent"),
    mockUnit("mola", "agent"),
    mockUnit("beaver", "agent"),
  ];

  const ROLE_PROFILE: ModeProfile = {
    name: "p",
    agents: ["mola", "dolphin"],
    skills: [],
    hooks: [],
    tools: [],
    commands: [],
  };

  const PRIMARY_MODES = { dolphin: "primary", mola: "primary" } as const;

  it("resolves a declared orchestrator that is not the first primary", () => {
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units: ROLE_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: PRIMARY_MODES,
      orchestrator: "dolphin",
    });

    assert.equal(selection.status, "ready");
    assert.equal(selection.orchestrator, "dolphin");
    assert.deepEqual(selection.report.invalid, null);
    assert.deepEqual(selection.primaries, ["mola", "dolphin"]);
  });

  it("selects role-agnostically when the host declares no orchestrator", () => {
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units: ROLE_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: PRIMARY_MODES,
    });

    assert.equal(selection.status, "ready");
    assert.equal(selection.orchestrator, undefined);
    assert.deepEqual(selection.report.invalid, null);
  });

  it("is invalid when the orchestrator is not a declared unit", () => {
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units: ROLE_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: PRIMARY_MODES,
      orchestrator: "ghost",
    });

    assert.equal(selection.status, "invalid");
    assert.equal(selection.orchestrator, undefined);
    assert.deepEqual(selection.report.invalid, {
      orchestrator: "ghost",
      cause: "unknown-unit",
      primaries: ["mola", "dolphin"],
    });
  });

  it("is invalid when the profile does not enable the orchestrator", () => {
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units: ROLE_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: { ...PRIMARY_MODES, beaver: "primary" },
      orchestrator: "beaver",
    });

    assert.equal(selection.status, "invalid");
    assert.deepEqual(selection.report.invalid, {
      orchestrator: "beaver",
      cause: "not-enabled",
      primaries: ["mola", "dolphin"],
    });
  });

  it("is invalid when the orchestrator's own needs are missing", () => {
    const units = [
      mockUnit("mola", "agent", ["toolHost"]),
      mockUnit("dolphin", "agent"),
    ];
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: PRIMARY_MODES,
      orchestrator: "mola",
    });

    assert.equal(selection.status, "invalid");
    assert.deepEqual(selection.report.invalid, {
      orchestrator: "mola",
      cause: "needs-missing",
      primaries: ["dolphin"],
    });
    assert.equal(selection.orchestrator, undefined);
  });

  it("is invalid when the orchestrator is selected but not a primary", () => {
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units: ROLE_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: { dolphin: "primary", mola: "subagent" },
      orchestrator: "mola",
    });

    assert.equal(selection.status, "invalid");
    assert.deepEqual(selection.report.invalid, {
      orchestrator: "mola",
      cause: "not-primary",
      primaries: ["dolphin"],
    });
    assert.equal(selection.orchestrator, undefined);
  });

  it("freezes the invalid reason together with its primaries", () => {
    const selection = planSelection({
      profile: ROLE_PROFILE,
      units: ROLE_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: PRIMARY_MODES,
      orchestrator: "ghost",
    });

    const invalid = selection.report.invalid;
    assert.ok(invalid);
    assert.equal(Object.isFrozen(invalid), true);
    assert.equal(Object.isFrozen(invalid.primaries), true);
  });
});

describe("planSelection — host materialisation", () => {
  const MATERIALISED_UNITS: UnitDescriptor[] = [
    mockUnit("dolphin", "agent"),
    mockUnit("mola", "agent"),
  ];

  const TWO_AGENTS: ModeProfile = {
    name: "p",
    agents: ["dolphin", "mola"],
    skills: [],
    hooks: [],
    tools: [],
    commands: [],
  };

  const TWO_PRIMARIES = { dolphin: "primary", mola: "primary" } as const;

  it("is ready when the host materialises every selected agent", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: {
        kind: "available",
        facts: {
          agents: ["dolphin", "mola", "user-own"],
          defaultAgents: ["dolphin", "mola"],
        },
      },
    });

    assert.equal(selection.status, "ready");
    assert.equal(selection.orchestrator, "dolphin");
    assert.deepEqual(selection.report.unmaterialised, []);
    assert.deepEqual(selection.report.invalid, null);
  });

  it("is invalid when the host will not materialise a selected agent", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: {
        kind: "available",
        facts: { agents: ["dolphin"], defaultAgents: ["dolphin"] },
      },
    });

    assert.equal(selection.status, "invalid");
    assert.equal(selection.orchestrator, undefined);
    assert.deepEqual(selection.report.unmaterialised, ["mola"]);
    assert.deepEqual(selection.report.invalid, null);
  });

  it("is invalid when the host refuses the orchestrator as a default agent", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: {
        kind: "available",
        facts: { agents: ["dolphin", "mola"], defaultAgents: ["mola"] },
      },
    });

    assert.equal(selection.status, "invalid");
    assert.equal(selection.orchestrator, undefined);
    assert.deepEqual(selection.report.unmaterialised, []);
    assert.deepEqual(selection.report.invalid, {
      orchestrator: "dolphin",
      cause: "not-default-agent",
      primaries: ["dolphin", "mola"],
    });
  });

  it("stays role-agnostic without a declared orchestrator", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      materialisation: {
        kind: "available",
        facts: { agents: ["dolphin", "mola"], defaultAgents: [] },
      },
    });

    assert.equal(selection.status, "ready");
    assert.equal(selection.orchestrator, undefined);
  });

  it("leaves a null profile disabled whatever the host materialises", () => {
    const selection = planSelection({
      profile: null,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: {
        kind: "available",
        facts: { agents: [], defaultAgents: [] },
      },
    });

    assert.equal(selection.status, "disabled");
    assert.deepEqual(selection.report.unmaterialised, []);
    assert.deepEqual(selection.report.invalid, null);
  });

  it("freezes the unmaterialised list", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      materialisation: {
        kind: "available",
        facts: { agents: [], defaultAgents: [] },
      },
    });

    assert.equal(Object.isFrozen(selection.report.unmaterialised), true);
    assert.deepEqual(selection.report.unmaterialised, ["dolphin", "mola"]);
  });

  it("is invalid when the host could not answer what it materialises", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: {
        kind: "unavailable",
        cause: "no-api",
        detail: "宿主 SDK 客户端缺少 config.get",
      },
    });

    assert.equal(selection.status, "invalid");
    assert.equal(selection.orchestrator, undefined);
    assert.deepEqual(selection.report.hostFact, {
      fact: "materialisation",
      cause: "no-api",
      detail: "宿主 SDK 客户端缺少 config.get",
    });
    assert.deepEqual(selection.report.invalid, null);
    assert.deepEqual(selection.report.unmaterialised, []);
    assert.deepEqual(selection.report.selected, ["dolphin", "mola"]);
  });

  it("keeps the orchestrator cause when the host facts are unavailable", () => {
    const molaOnly: ModeProfile = { ...TWO_AGENTS, agents: ["mola"] };
    const selection = planSelection({
      profile: molaOnly,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: {
        kind: "unavailable",
        cause: "request-failed",
        detail: "instance not ready",
      },
    });

    assert.equal(selection.status, "invalid");
    assert.deepEqual(selection.report.invalid, {
      orchestrator: "dolphin",
      cause: "not-enabled",
      primaries: ["mola"],
    });
    assert.equal(selection.report.hostFact?.cause, "request-failed");
  });

  it("imposes no constraint when the host has no materialisation facts", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      orchestrator: "dolphin",
      materialisation: { kind: "not-applicable" },
    });

    assert.equal(selection.status, "ready");
    assert.equal(selection.orchestrator, "dolphin");
    assert.deepEqual(selection.report.hostFact, null);
    assert.deepEqual(selection.report.unmaterialised, []);
  });

  it("freezes the host fact together with the report", () => {
    const selection = planSelection({
      profile: TWO_AGENTS,
      units: MATERIALISED_UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: TWO_PRIMARIES,
      materialisation: {
        kind: "unavailable",
        cause: "no-data",
        detail: "宿主 config.get 未返回配置数据",
      },
    });

    assert.equal(Object.isFrozen(selection.report.hostFact), true);
    assert.throws(() => {
      (selection.report.hostFact as { detail: string }).detail = "late";
    });
  });
});

describe("planSelection — immutability", () => {
  it("freezes the selection so no late assignment can change it", () => {
    const selection = planSelection({
      profile: PROFILE,
      units: UNITS,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.equal(Object.isFrozen(selection), true);
    assert.equal(Object.isFrozen(selection.agents), true);
    assert.equal(Object.isFrozen(selection.chosen), true);
    assert.equal(Object.isFrozen(selection.report.selected), true);
    assert.throws(() => {
      (selection as unknown as { agents: string[] }).agents = [];
    });
    assert.throws(() => {
      (selection.agents as string[]).push("late");
    });
    assert.deepEqual(selection.agents, ["mola", "dolphin"]);
  });
});

describe("planSelection — requires", () => {
  it("skips a unit when a required unit is not enabled in the profile", () => {
    const units = [
      mockUnit("compress", "tool"),
      mockUnit(
        "compress-usage",
        "skill",
        [],
        [{ kind: "tool", name: "compress" }],
      ),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: [],
      skills: ["compress-usage"],
      hooks: [],
      tools: [],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.chosen, []);
    assert.deepEqual(selection.report.selected, []);
    assert.deepEqual(selection.report.skipped, [
      { name: "compress-usage", missing: ["tool:compress"] },
    ]);
    assert.deepEqual(selection.report.unknown, []);
  });

  it("skips a unit when a required unit was skipped for missing needs and drops it from facts", () => {
    const units = [
      mockUnit("helper", "tool", ["toolHost"]),
      mockUnit("worker", "agent", [], [{ kind: "tool", name: "helper" }]),
      mockUnit("companion", "tool", [], [{ kind: "agent", name: "worker" }]),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: ["worker"],
      skills: [],
      hooks: [],
      tools: ["helper", "companion"],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: { worker: "primary" },
    });

    assert.deepEqual(selection.chosen, []);
    assert.deepEqual(selection.agents, []);
    assert.deepEqual(selection.primaries, []);
    assert.deepEqual(selection.tools, []);
    assert.deepEqual(selection.report.selected, []);
    assert.deepEqual(selection.report.skipped, [
      { name: "helper", missing: ["toolHost"] },
      { name: "worker", missing: ["tool:helper"] },
      { name: "companion", missing: ["agent:worker"] },
    ]);
  });

  it("prunes transitive dependency chains regardless of registry order", () => {
    const units = [
      mockUnit("unit-a", "skill", [], [{ kind: "skill", name: "unit-b" }]),
      mockUnit("unit-b", "skill", [], [{ kind: "tool", name: "unit-c" }]),
      mockUnit("unit-c", "tool", ["toolHost"]),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: [],
      skills: ["unit-a", "unit-b"],
      hooks: [],
      tools: ["unit-c"],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.chosen, []);
    assert.deepEqual(selection.report.selected, []);
    assert.deepEqual(selection.report.skipped, [
      { name: "unit-c", missing: ["toolHost"] },
      { name: "unit-b", missing: ["tool:unit-c"] },
      { name: "unit-a", missing: ["skill:unit-b"] },
    ]);
    assert.deepEqual(selection.report.unknown, []);
  });

  it("disambiguates unit kind when hook and skill share the same name", () => {
    const units = [
      mockUnit("auto-debug", "hook"),
      mockUnit(
        "auto-debug",
        "skill",
        [],
        [{ kind: "hook", name: "auto-debug" }],
      ),
    ];

    const withoutHook = planSelection({
      profile: {
        name: "p",
        agents: [],
        skills: ["auto-debug"],
        hooks: [],
        tools: [],
        commands: [],
      },
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(withoutHook.chosen, []);
    assert.deepEqual(withoutHook.report.selected, []);
    assert.deepEqual(withoutHook.report.skipped, [
      { name: "auto-debug", missing: ["hook:auto-debug"] },
    ]);
    assert.deepEqual(withoutHook.report.unknown, []);

    const withHook = planSelection({
      profile: {
        name: "p",
        agents: [],
        skills: ["auto-debug"],
        hooks: ["auto-debug"],
        tools: [],
        commands: [],
      },
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(
      withHook.chosen.map((u) => `${u.kind}:${u.name}`),
      ["hook:auto-debug", "skill:auto-debug"],
    );
    assert.deepEqual(withHook.report.selected, ["auto-debug", "auto-debug"]);
    assert.deepEqual(withHook.report.skipped, []);
    assert.deepEqual(withHook.report.unknown, []);
  });

  it("selects a unit when all required units are enabled and present", () => {
    const units = [
      mockUnit("compress", "tool"),
      mockUnit("decompress", "tool"),
      mockUnit(
        "compress-usage",
        "skill",
        [],
        [
          { kind: "tool", name: "compress" },
          { kind: "tool", name: "decompress" },
        ],
      ),
    ];
    const profile: ModeProfile = {
      name: "p",
      agents: [],
      skills: ["compress-usage"],
      hooks: [],
      tools: ["compress", "decompress"],
      commands: [],
    };

    const selection = planSelection({
      profile,
      units,
      available: new Set<CapabilityKey>(),
      agentModes: {},
    });

    assert.deepEqual(selection.report.selected, [
      "compress",
      "decompress",
      "compress-usage",
    ]);
    assert.deepEqual(selection.report.skipped, []);
    assert.deepEqual(selection.report.unknown, []);
  });
});

describe("derivePrimaries", () => {
  it("returns an empty set for an empty agents array", () => {
    assert.deepEqual(derivePrimaries([], {}), []);
  });

  it("returns an empty set when no agent is marked primary", () => {
    assert.deepEqual(
      derivePrimaries(["alpha", "beta"], {
        alpha: "subagent",
        beta: "subagent",
      }),
      [],
    );
  });

  it("keeps a single primary and drops subagents", () => {
    assert.deepEqual(
      derivePrimaries(["alpha", "beta", "gamma"], {
        alpha: "subagent",
        beta: "primary",
        gamma: "subagent",
      }),
      ["beta"],
    );
  });

  it("keeps multiple primaries in array order", () => {
    assert.deepEqual(
      derivePrimaries(["alpha", "beta", "gamma"], {
        alpha: "primary",
        beta: "subagent",
        gamma: "primary",
      }),
      ["alpha", "gamma"],
    );
  });

  it("treats agents missing from the modes map as non-primaries", () => {
    assert.deepEqual(
      derivePrimaries(["alpha", "beta", "gamma"], { beta: "primary" }),
      ["beta"],
    );
  });
});
