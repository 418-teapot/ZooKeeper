import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  defineCompositionService,
  type HostCapabilities,
} from "../../../src/core/compose.js";
import {
  type ConfigSnapshot,
  createConfigScope,
  type ProcessScope,
} from "../../../src/core/config-snapshot.js";
import {
  createLifecycleKernel,
  defineExtensionService,
} from "../../../src/core/lifecycle/index.js";
import type {
  HostMaterialisation,
  Selection,
} from "../../../src/core/selection.js";
import type { UnitDescriptor } from "../../../src/core/unit.js";

const ROLE = "probe";

function probeAgent(runs: string[]): UnitDescriptor {
  return {
    name: ROLE,
    kind: "agent",
    needs: ["limits"],
    wants: [],
    uses: [],
    requires: [],
    create: () => {
      runs.push(ROLE);
      return { kind: "agent", agents: [{ name: ROLE, prompt: "probe" }] };
    },
  };
}

const NEEDY: UnitDescriptor = {
  name: ROLE,
  kind: "agent",
  needs: ["agentPermissions"],
  wants: [],
  uses: [],
  requires: [],
  create: () => {
    throw new Error("a skipped unit must never run its factory");
  },
};

function scopeOf(
  zoo: Record<string, unknown>,
  raw: Record<string, unknown>,
): ProcessScope<ConfigSnapshot> {
  return createConfigScope(zoo, raw);
}

const RUNTIME = {};

const RAW = {
  mode: "poly",
  profile: { agents: [ROLE], skills: [] },
  agents: { [ROLE]: { mode: "primary" } },
};

function capabilitiesOf(provision: HostCapabilities) {
  return defineExtensionService({
    name: "capabilities",
    deps: [],
    create: () => provision,
  });
}

async function compose(
  provision: HostCapabilities,
  options: {
    scope: ProcessScope<ConfigSnapshot>;
    units?: readonly UnitDescriptor[];
    orchestrator?: string;
  },
) {
  const capabilities = capabilitiesOf(provision);
  const composition = defineCompositionService({
    capabilities,
    scope: options.scope,
    units: options.units ?? [probeAgent([])],
    ...(options.orchestrator === undefined
      ? {}
      : { orchestrator: options.orchestrator }),
  });
  const kernel = createLifecycleKernel({
    extension: [capabilities, composition],
    session: [],
  });
  const extension = await kernel.ensureExtension();
  assert.ok(extension);
  return extension.services.composition;
}

describe("composition service — ready selection", () => {
  it("composes the scope's profile over the host capabilities", async () => {
    const scope = scopeOf(RUNTIME, RAW);
    const assembly = await compose(
      { values: { limits: { contextWordLimit: 200, promptWordLimit: 500 } } },
      { scope, orchestrator: ROLE },
    );

    assert.equal(assembly.selection.status, "ready");
    assert.equal(assembly.selection.orchestrator, ROLE);
    assert.deepEqual(
      assembly.composed.agents.map((agent) => agent.name),
      [ROLE],
    );
  });

  it("adopts the selection it composed", async () => {
    const adopted: Selection[] = [];
    const scope = scopeOf(RUNTIME, RAW);

    await compose(
      {
        values: { limits: { contextWordLimit: 200, promptWordLimit: 500 } },
        adopt: (selection) => adopted.push(selection),
      },
      { scope, orchestrator: ROLE },
    );

    assert.equal(adopted.length, 1, "one adoption per composition");
    assert.equal(adopted[0].orchestrator, ROLE);
    assert.equal(adopted[0].status, "ready");
  });
});

describe("composition service — closed selections", () => {
  it("instantiates nothing when the scope declares no profile", async () => {
    const runs: string[] = [];
    const adopted: Selection[] = [];
    const scope = scopeOf({}, { agents: RAW.agents });

    const assembly = await compose(
      { values: {}, adopt: (selection) => adopted.push(selection) },
      { scope, units: [probeAgent(runs)], orchestrator: ROLE },
    );

    assert.equal(assembly.selection.status, "disabled");
    assert.deepEqual(assembly.composed.agents, []);
    assert.deepEqual(runs, [], "no factory may run for a disabled profile");
    assert.equal(adopted[0].orchestrator, undefined);
  });

  it("instantiates nothing when the declared role is not a primary", async () => {
    const runs: string[] = [];
    const adopted: Selection[] = [];
    const scope = scopeOf(RUNTIME, {
      mode: RAW.mode,
      profile: RAW.profile,
      agents: { [ROLE]: { mode: "subagent" } },
    });

    const assembly = await compose(
      {
        values: { limits: { contextWordLimit: 200, promptWordLimit: 500 } },
        adopt: (selection) => adopted.push(selection),
      },
      { scope, units: [probeAgent(runs)], orchestrator: ROLE },
    );

    assert.equal(assembly.selection.status, "invalid");
    assert.deepEqual(assembly.composed.report.invalid, {
      orchestrator: ROLE,
      cause: "not-primary",
      primaries: [],
    });
    assert.deepEqual(runs, [], "an invalid selection runs no factory");
    assert.equal(adopted[0].orchestrator, undefined);
  });

  it("skips a unit whose needs the host cannot bind", async () => {
    const scope = scopeOf(RUNTIME, RAW);

    const assembly = await compose(
      { values: { limits: { contextWordLimit: 200, promptWordLimit: 500 } } },
      { scope, units: [NEEDY], orchestrator: ROLE },
    );

    assert.deepEqual(assembly.selection.report.skipped, [
      { name: ROLE, missing: ["agentPermissions"] },
    ]);
    assert.deepEqual(assembly.composed.agents, []);
    assert.deepEqual(assembly.selection.report.invalid, {
      orchestrator: ROLE,
      cause: "needs-missing",
      primaries: [],
    });
  });

  it("closes the selection when the host cannot answer materialisation", async () => {
    const runs: string[] = [];
    const scope = scopeOf(RUNTIME, RAW);
    const materialisation: HostMaterialisation = {
      kind: "unavailable",
      cause: "no-data",
      detail: "config.get returned no data",
    };

    const assembly = await compose(
      {
        values: { limits: { contextWordLimit: 200, promptWordLimit: 500 } },
        materialisation,
      },
      { scope, units: [probeAgent(runs)], orchestrator: ROLE },
    );

    assert.equal(assembly.selection.status, "invalid");
    assert.deepEqual(assembly.selection.report.hostFact, {
      fact: "materialisation",
      cause: "no-data",
      detail: "config.get returned no data",
    });
    assert.deepEqual(runs, []);
  });

  it("closes the selection on an agent the host will not materialise", async () => {
    const scope = scopeOf(RUNTIME, RAW);

    const assembly = await compose(
      {
        values: { limits: { contextWordLimit: 200, promptWordLimit: 500 } },
        materialisation: {
          kind: "available",
          facts: { agents: [], defaultAgents: [] },
        },
      },
      { scope, units: [probeAgent([])], orchestrator: ROLE },
    );

    assert.equal(assembly.selection.status, "invalid");
    assert.deepEqual(assembly.selection.report.unmaterialised, [ROLE]);
  });
});
