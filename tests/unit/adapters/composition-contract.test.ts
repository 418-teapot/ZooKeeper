import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createOpenCodeHostServices } from "../../../src/adapters/opencode/services.js";
import { createPiLifecycleWiring } from "../../../src/adapters/pi/lifecycle-wiring.js";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../src/adapters/pi/process.js";
import {
  createPiHostServices,
  type PiServiceHost,
} from "../../../src/adapters/pi/services.js";
import { buildPiCapabilities } from "../../../src/adapters/pi/wire.js";
import { createConfigScope } from "../../../src/core/config-snapshot.js";
import { createContextRuntime } from "../../../src/core/context/runtime.js";
import { createLifecycleKernel } from "../../../src/core/lifecycle/index.js";
import type { Selection } from "../../../src/core/selection.js";
import { createSessionAgentResource } from "../../../src/core/session/agent.js";
import {
  contextSessionResources,
  createSessionResourceCatalog,
  type SessionResourceCatalog,
} from "../../../src/core/session/resources.js";
import { piScope, resetPiTestState } from "../../testkits/pi-wiring.js";

afterEach(() => {
  resetPiTestState();
});

const AGENTS = {
  dolphin: { mode: "primary" },
  mola: { mode: "primary" },
  beaver: { mode: "subagent" },
};

const PROFILE = {
  agents: ["dolphin", "mola"],
  skills: ["wiki-query"],
  hooks: ["todo-continuation"],
  tools: [],
  commands: ["go"],
};

const RUNTIME = { continuation: { max_wakes: 3 } };

const RAW = {
  mode: "poly",
  profile: PROFILE,
  agents: AGENTS,
};

const INVALID_RAW = {
  mode: "poly",
  profile: { ...PROFILE, agents: ["mola"] },
  agents: AGENTS,
};

const CONTEXT_RUNTIME = createContextRuntime();

let piProcess: PiProcessState;

let SESSION_CATALOG: SessionResourceCatalog;

beforeEach(() => {
  piProcess = createPiProcessState();
  SESSION_CATALOG = createSessionResourceCatalog([
    ...contextSessionResources(CONTEXT_RUNTIME),
    createSessionAgentResource(piProcess.sessionAgents),
  ]);
});

async function piServices(
  zoo: Record<string, unknown>,
  raw: Record<string, unknown>,
  fixedAgent?: string,
) {
  const scope = piScope(zoo, raw);
  const host: PiServiceHost = {
    scope,
    process: piProcess,
    piApi: undefined,
    appendEntry: undefined,
    capabilities: () =>
      buildPiCapabilities(
        scope,
        piProcess,
        fixedAgent === undefined ? undefined : { fixedAgent },
      ),
    contextRuntime: CONTEXT_RUNTIME,
    sessionCatalog: SESSION_CATALOG,
    colorizeAgent: (name) => name,
    titleForRun: (run) => run.agent,
    borderColorizeForRun: () => undefined,
  };
  const declarations = createPiHostServices(host);
  const wiring = createPiLifecycleWiring({
    extensionServices: declarations.extension,
    sessionServices: declarations.session,
    sessionCatalog: SESSION_CATALOG,
  });
  const { services } = await wiring.activateExtension();
  return services;
}

function hostConfig(agents: readonly string[]) {
  return {
    config: {
      get: async () => ({
        data: {
          agent: Object.fromEntries(
            agents.map((name) => [name, { mode: "primary" }]),
          ),
        },
      }),
    },
  };
}

async function openCodeServices(
  zoo: Record<string, unknown>,
  raw: Record<string, unknown>,
  agents: readonly string[] = [],
) {
  const declarations = createOpenCodeHostServices({
    scope: createConfigScope(zoo, raw),
    client: hostConfig(agents),
    directory: "",
    process: piProcess,
    contextRuntime: CONTEXT_RUNTIME,
    sessionCatalog: SESSION_CATALOG,
  });
  const kernel = createLifecycleKernel(declarations);
  const extension = await kernel.ensureExtension();
  assert.ok(extension);
  return { services: extension.services, declarations };
}

function measured(selection: Selection) {
  return {
    status: selection.status,
    selected: selection.report.selected,
    orchestrator: selection.orchestrator,
    agents: selection.agents,
    invalid: selection.report.invalid,
  };
}

describe("host composition — service graph order", () => {
  it("declares the capabilities, the composition and the loop on pi", () => {
    const declarations = createPiHostServices({
      scope: piScope({}, RAW),
      process: piProcess,
      piApi: undefined,
      appendEntry: undefined,
      capabilities: () => buildPiCapabilities(piScope({}, RAW), piProcess),
      contextRuntime: CONTEXT_RUNTIME,
      sessionCatalog: SESSION_CATALOG,
      colorizeAgent: (name) => name,
      titleForRun: (run) => run.agent,
      borderColorizeForRun: () => undefined,
    });
    const names = declarations.extension.map((definition) => definition.name);

    assert.deepEqual(names.slice(-3), ["capabilities", "composition", "loop"]);
    const composition = declarations.extension.find(
      (definition) => definition.name === "composition",
    );
    assert.deepEqual(
      composition?.deps.map((definition) => definition.name),
      ["capabilities"],
    );
    const loop = declarations.extension.find(
      (definition) => definition.name === "loop",
    );
    assert.deepEqual(
      loop?.deps.map((definition) => definition.name),
      ["composition"],
    );
  });

  it("declares the capabilities, the composition and the loop on OpenCode", async () => {
    const { declarations } = await openCodeServices({}, RAW);

    assert.deepEqual(
      declarations.extension.map((definition) => definition.name),
      ["runScope", "capabilities", "composition", "loop"],
    );
    assert.deepEqual(
      declarations.extension[1].deps.map((definition) => definition.name),
      ["runScope"],
    );
    assert.deepEqual(
      declarations.extension[2].deps.map((definition) => definition.name),
      ["capabilities"],
    );
    assert.deepEqual(
      declarations.extension[3].deps.map((definition) => definition.name),
      ["composition"],
    );
  });

  it("builds both loop engines from the composed settle strategies", async () => {
    const pi = await piServices(RUNTIME, RAW);
    const openCode = await openCodeServices(RUNTIME, RAW, ["dolphin", "mola"]);

    assert.equal(pi.loop.engine === undefined, false);
    assert.equal(openCode.services.loop.engine === undefined, false);
  });

  it("builds no loop engine on either host for an empty profile", async () => {
    const pi = await piServices({}, { agents: AGENTS });
    const openCode = await openCodeServices({}, { agents: AGENTS });

    assert.equal(pi.loop.engine, undefined);
    assert.equal(openCode.services.loop.engine, undefined);
  });
});

describe("host composition — selection agreement", () => {
  it("composes the same selection on both hosts", async () => {
    const pi = await piServices(RUNTIME, RAW);
    const openCode = await openCodeServices(RUNTIME, RAW, ["dolphin", "mola"]);

    assert.deepEqual(measured(pi.composition.selection), {
      status: "ready",
      selected: ["todo-continuation", "go", "dolphin", "mola", "wiki-query"],
      orchestrator: "dolphin",
      agents: ["dolphin", "mola"],
      invalid: null,
    });
    assert.deepEqual(
      measured(openCode.services.composition.selection),
      measured(pi.composition.selection),
    );
    assert.deepEqual(
      openCode.services.composition.composed.agents.map((agent) => agent.name),
      pi.composition.composed.agents.map((agent) => agent.name),
    );
  });

  it("closes both hosts on the same invalid orchestrator", async () => {
    const pi = await piServices(RUNTIME, INVALID_RAW);
    const openCode = await openCodeServices(RUNTIME, INVALID_RAW, ["mola"]);

    const expected = {
      status: "invalid",
      selected: ["todo-continuation", "go", "mola", "wiki-query"],
      orchestrator: undefined,
      agents: ["mola"],
      invalid: {
        orchestrator: "dolphin",
        cause: "not-enabled",
        primaries: ["mola"],
      },
    };
    assert.deepEqual(measured(pi.composition.selection), expected);
    assert.deepEqual(
      measured(openCode.services.composition.selection),
      expected,
    );
    assert.deepEqual(pi.composition.composed.agents, []);
    assert.deepEqual(openCode.services.composition.composed.agents, []);
  });

  it("selects nothing on both hosts for an empty profile", async () => {
    const pi = await piServices({}, { agents: AGENTS });
    const openCode = await openCodeServices({}, { agents: AGENTS });

    const expected = {
      status: "disabled",
      selected: [],
      orchestrator: undefined,
      agents: [],
      invalid: null,
    };
    assert.deepEqual(measured(pi.composition.selection), expected);
    assert.deepEqual(
      measured(openCode.services.composition.selection),
      expected,
    );
  });
});

describe("pi identity — main and sub instances", () => {
  it("resolves the orchestrator its composition adopted", async () => {
    const main = await piServices(RUNTIME, RAW);

    assert.equal(main.capabilities.resolveAgent("sess-main"), "dolphin");
  });

  it("resolves a sub instance's fixed agent", async () => {
    const sub = await piServices(RUNTIME, RAW, "beaver");

    assert.equal(sub.capabilities.resolveAgent("sess-child"), "beaver");
    assert.equal(sub.composition.selection.orchestrator, "dolphin");
  });

  it("fails closed when the profile cannot provide the orchestrator", async () => {
    const invalid = await piServices(RUNTIME, INVALID_RAW);

    assert.equal(invalid.capabilities.resolveAgent("sess-main"), undefined);
    assert.equal(piProcess.sessionAgents.resolve("sess-main"), undefined);
  });
});
