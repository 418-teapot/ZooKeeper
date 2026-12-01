import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { ASK_TOOL_NAME, type QuestionChannel } from "../../core/ask.js";
import { project } from "../../core/context/lens.js";
import { createContextRuntime } from "../../core/context/runtime.js";
import type { CleanupReport, WorkPermit } from "../../core/lifecycle/index.js";
import type {
  SwitchHost,
  SwitchNewSessionOps,
} from "../../core/ports/switch.js";
import type { SubagentDriver } from "../../core/subagent/driver.js";
import type { RunRegistry } from "../../core/subagent/registry.js";
import { createTodoStore } from "../../core/todo/store.js";
import type { ToolCallContext, ToolContribution } from "../../core/unit.js";
import { enhanceSubagentDefinition } from "../../hooks/subagent-prompt/index.js";
import { formHarness } from "../../testkits/ask-form.js";
import { callFor, permitFor } from "../../testkits/context-runtime.js";
import {
  COLORS_RAW,
  composePi,
  fakePiToolHost,
  MODES_RAW,
  mockApi,
  POLY_PROFILE,
  POLY_ZOO,
  piScope,
  renderZooWidget,
  resetPiTestState,
  SESSION_CTX,
  startPi,
  startPiRuntime,
  WIDGET_THEME,
  WIDGET_TUI,
} from "../../testkits/pi-wiring.js";
import { cleanupPlanDir, writePlanFile } from "../../testkits/plans.js";
import { stubTui } from "../../testkits/theme.js";
import { makeTmpDir } from "../../testkits/tmp.js";
import { validateCompressArgs } from "../../tools/compress.js";
import {
  _flushForTesting,
  _getBufferForTesting,
  initLogger,
  log,
} from "../../utils/logger.js";
import { createPiQuestionChannel } from "./ask-form.js";
import { createPiHandoffTarget } from "./handoff-target.js";
import { beginHydration, resetHydration, waitForHydration } from "./hydrate.js";
import type { PiSessionWorkRunner } from "./lifecycle-wiring.js";
import { createPiProcessState, type PiProcessState } from "./process.js";
import { buildPiSubagentExtension } from "./publisher.js";
import {
  applyToolDefinitionContributions,
  buildPiCommandRegistrationPlan,
} from "./registration.js";
import { createPiHandoffIdentity } from "./switch-host.js";
import { TRANSCRIPT_UNAVAILABLE_NOTICE } from "./tui/transcript.js";
import {
  buildPiResolveAgent,
  buildPiToolExecute,
  loadPiHtmlConverter,
} from "./wire.js";

let piProcess: PiProcessState = createPiProcessState();

beforeEach(() => {
  piProcess = createPiProcessState();
});

afterEach(resetPiTestState);

function compose(
  scope: Parameters<typeof composePi>[0],
  deps?: Parameters<typeof composePi>[1],
): ReturnType<typeof composePi> {
  return composePi(scope, deps, piProcess);
}

function startInstance(
  scope: Parameters<typeof startPi>[0],
  pi?: unknown,
  overrides?: Parameters<typeof startPi>[2],
): ReturnType<typeof startPi> {
  return startPi(scope, pi, overrides, piProcess);
}

initTheme();

describe("composePi — profile-driven selection", () => {
  it("poly full profile → 7 agents incl. dolphin prompt, 11 skills", async () => {
    const { composed, profile } = await compose(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    assert.equal(profile?.name, "poly");
    assert.equal(composed.agents.length, 7);
    assert.equal(composed.skills.length, 11);
    const dolphin = composed.agents.find((a) => a.name === "dolphin");
    assert.ok(dolphin, "dolphin must be composed");
    assert.ok(dolphin.prompt.startsWith("<Role>"));
    assert.ok(dolphin.prompt.includes("持续维护一个交付闭环"));
  });

  it("poly full profile → full-registry composition incl. hooks/tools/commands", async () => {
    const { composed } = await compose(piScope(POLY_ZOO, MODES_RAW), undefined);
    assert.deepEqual(
      composed.afterExec.map((h) => h.name),
      [
        "nudgeSubagentOutput",
        "recoverJsonError",
        "nudgeDirectWork",
        "nudgePostSubagent",
      ],
    );
    assert.deepEqual(
      composed.transform.map((h) => h.name),
      ["contextPruning"],
    );
    assert.equal(
      typeof composed.gate,
      "function",
      "composed gate must be a function when delegation judges are enabled",
    );
    assert.deepEqual(Object.keys(composed.tools).sort(), []);
    assert.deepEqual(Object.keys(composed.commands).sort(), ["go"]);
  });

  it("agents=[dolphin] → only dolphin, no skills", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, agents: ["dolphin"], skills: [] } },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), undefined);
    assert.deepEqual(
      composed.agents.map((a) => a.name),
      ["dolphin"],
    );
    assert.deepEqual(composed.skills, []);
  });

  it("agents=[mola] → invalid profile (no orchestrator), nothing composes", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, agents: ["mola"] } },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), undefined);
    assert.deepEqual(composed.agents, []);
    assert.deepEqual(composed.report.invalid, {
      orchestrator: "dolphin",
      cause: "not-enabled",
      primaries: ["mola"],
    });
  });

  it("empty agents/skills lists → empty contributions", async () => {
    const zoo = {
      mode: { poly: { ...POLY_PROFILE, agents: [], skills: [] } },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), undefined);
    assert.deepEqual(composed.agents, []);
    assert.deepEqual(composed.skills, []);
  });

  it("absent zoo.mode → null profile, empty contributions", async () => {
    const { composed, profile } = await compose(piScope({}));
    assert.equal(profile, null);
    assert.deepEqual(composed.agents, []);
    assert.deepEqual(composed.skills, []);
    assert.deepEqual(composed.afterExec, []);
    assert.deepEqual(composed.transform, []);
  });

  it("flags only the replacing commands for control admission", async () => {
    const switchHost: SwitchHost = {
      getBaselineTools: () => [],
      setActiveTools: () => {},
      getPrimary: () => undefined,
      setPrimary: () => {},
      newSession: async () => ({ cancelled: false }),
    };
    const { composed } = await compose(
      piScope(
        {
          ...POLY_ZOO,
          autodebug: { max_wakes: 3 },
          mode: {
            poly: { ...POLY_PROFILE, commands: ["go", "switch", "debug"] },
          },
        },
        MODES_RAW,
      ),
      { switchHost },
    );
    const plan = buildPiCommandRegistrationPlan(composed.commands);
    assert.deepEqual(
      plan
        .filter((registration) => registration.replacesSession)
        .map((registration) => registration.name)
        .sort(),
      ["dolphin", "go", "mola"],
    );
    assert.equal(
      plan.find((registration) => registration.name === "debug")
        ?.replacesSession,
      false,
    );
  });

  it("poly full profile → no unknown_unit warnings (all names match the registry)", async () => {
    await compose(piScope(POLY_ZOO, MODES_RAW), undefined);
    const unknownUnits = _getBufferForTesting().filter(
      (entry) => entry.event === "unknown_unit",
    );
    assert.deepEqual(unknownUnits, []);
  });

  it("unknown hooks/tools profile names reach the unknown_unit warning path", async () => {
    const zoo = {
      mode: {
        poly: {
          ...POLY_PROFILE,
          hooks: [...POLY_PROFILE.hooks, "ghost-hook"],
          tools: [...POLY_PROFILE.tools, "ghost-tool"],
        },
      },
    };
    await compose(piScope(zoo, MODES_RAW), undefined);
    const unknownUnits = _getBufferForTesting().filter(
      (entry) => entry.event === "unknown_unit",
    );
    assert.deepEqual(
      unknownUnits.map((u) => u.name),
      ["ghost-hook", "ghost-tool"],
    );
  });

  it("ambiguous zoo.mode (two tables) → null profile, empty contributions", async () => {
    process.env.ZOO_MODE_FILE = join(
      tmpdir(),
      "zoo-mode-test-nonexistent.json",
    );
    const zoo = {
      mode: { poly: POLY_PROFILE, slim: { agents: [], skills: [] } },
    };
    const { composed, profile } = await compose(
      piScope(zoo, MODES_RAW),
      undefined,
    );
    assert.equal(profile, null);
    assert.deepEqual(composed.agents, []);
    assert.deepEqual(composed.skills, []);
  });

  it("poly profile listing todo + host todoStore/toolHost → todo composes", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
      },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), {
      toolHost: fakePiToolHost(),
      todoStore: createTodoStore(async () => []),
    });
    assert.ok(composed.tools.todo, "todo must register on the pi host");
    assert.equal(composed.tools.todo.name, "todo");
    assert.equal(typeof composed.tools.todo.execute, "function");
    assert.deepEqual(Object.keys(composed.tools).sort(), [
      "compress",
      "decompress",
      "todo",
    ]);
    assert.deepEqual(
      _getBufferForTesting().filter((e) => e.event === "unknown_unit"),
      [],
    );
  });

  it("the composed todo tool serves state through the host's store instance", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
      },
    };
    const store = createTodoStore(async () => []);
    const { composed } = await compose(piScope(zoo, MODES_RAW), {
      toolHost: fakePiToolHost(),
      todoStore: store,
    });
    await composed.tools.todo?.execute(
      { op: "init", tasks: ["Injected"] },
      callFor("sess-compose", { permit: permitFor("sess-compose") }),
    );
    const phases = await store.get("sess-compose");
    assert.equal(phases[0]?.tasks[0]?.content, "Injected");
  });

  it("contributes no todo tool when the host supplies no todoStore", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
      },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), {
      toolHost: fakePiToolHost(),
    });
    assert.equal(
      composed.tools.todo,
      undefined,
      "no todo store → the todo unit must fail closed",
    );
  });

  it("registers the todo tool from its store alone, without tool services", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
      },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), {
      todoStore: createTodoStore(async () => []),
    });
    assert.ok(composed.tools.todo, "the todo unit needs only its store");
    assert.deepEqual(Object.keys(composed.tools), ["todo"]);
  });

  it("the pi definition boundary passes the composed todo tool through untouched", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
      },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), {
      toolHost: fakePiToolHost(),
      todoStore: createTodoStore(async () => []),
    });
    const todo = composed.tools.todo;
    assert.ok(todo);

    const enhanced = await applyToolDefinitionContributions(composed.tools, [
      { name: "enhanceSubagentDefinition", handle: enhanceSubagentDefinition },
    ]);
    assert.equal(enhanced.todo, todo, "no enhancer may rewrite the todo tool");
  });

  it("the same todo-listing profile with no host ports → no todo tool", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
      },
    };
    const { composed } = await compose(piScope(zoo, MODES_RAW), undefined);
    assert.equal(composed.tools.todo, undefined);
    assert.deepEqual(Object.keys(composed.tools).sort(), []);
  });
});

describe("buildPiResolveAgent — session identity resolution", () => {
  const ORCHESTRATOR = "dolphin";

  function mainSources() {
    return {
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      orchestrator: () => ORCHESTRATOR,
    };
  }

  it("a recorded child session resolves to its delegated run agent", () => {
    piProcess.runs.start({
      id: "run-1",
      agent: "beaver",
      parentSession: "root-ses",
      startedAt: 100,
    });
    piProcess.runs.update("run-1", { childSession: "child-beaver" });
    const resolve = buildPiResolveAgent(mainSources());
    assert.equal(resolve("child-beaver"), "beaver");
  });

  it("the child-session answer is bound so later lookups skip the run table", () => {
    piProcess.runs.start({
      id: "run-1",
      agent: "beaver",
      parentSession: "root-ses",
      startedAt: 100,
    });
    piProcess.runs.update("run-1", { childSession: "child-beaver" });
    let lookups = 0;
    const runs = {
      findByChildSession: (sessionID: string) => {
        lookups += 1;
        return piProcess.runs.findByChildSession(sessionID);
      },
    } as unknown as RunRegistry;
    const resolve = buildPiResolveAgent({
      ...mainSources(),
      runs,
    });
    assert.equal(piProcess.sessionAgents.resolve("child-beaver"), undefined);
    assert.equal(resolve("child-beaver"), "beaver");
    assert.equal(piProcess.sessionAgents.resolve("child-beaver"), "beaver");
    assert.equal(resolve("child-beaver"), "beaver");
    assert.equal(lookups, 1, "the memoized binding answers the second lookup");
  });

  it("two process owners never exchange identities", () => {
    const other = createPiProcessState();
    piProcess.runs.start({
      id: "run-1",
      agent: "beaver",
      parentSession: "root-ses",
      startedAt: 100,
    });
    piProcess.runs.update("run-1", { childSession: "child-beaver" });
    const mine = buildPiResolveAgent(mainSources());
    const theirs = buildPiResolveAgent({
      sessionAgents: other.sessionAgents,
      runs: other.runs,
      orchestrator: () => ORCHESTRATOR,
    });

    assert.equal(mine("child-beaver"), "beaver");
    assert.equal(
      other.sessionAgents.resolve("child-beaver"),
      undefined,
      "the other owner learns nothing from this one",
    );
    assert.equal(theirs("child-beaver"), ORCHESTRATOR);
  });

  it("a session the run table does not know falls through to the orchestrator", () => {
    const resolve = buildPiResolveAgent(mainSources());
    assert.equal(resolve("root-ses"), "dolphin");
  });

  it("a sub-session runtime resolves its fixed agent before any run report", () => {
    const resolve = buildPiResolveAgent({
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      fixedAgent: "lynx",
      orchestrator: () => ORCHESTRATOR,
    });
    assert.equal(resolve("child-of-lynx"), "lynx");
    assert.equal(piProcess.sessionAgents.resolve("child-of-lynx"), "lynx");
  });

  it("two concurrent sub-session runtimes never exchange identities", async () => {
    const beaver = buildPiResolveAgent({
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      fixedAgent: "beaver",
      orchestrator: () => ORCHESTRATOR,
    });
    const lynx = buildPiResolveAgent({
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      fixedAgent: "lynx",
      orchestrator: () => ORCHESTRATOR,
    });

    const probe = async (
      resolve: (sessionID: string) => string | undefined,
      sessionID: string,
      expected: string,
    ): Promise<string | undefined> => {
      const first = resolve(sessionID);
      await Promise.resolve();
      const afterYield = resolve(sessionID);
      assert.equal(afterYield, expected);
      assert.equal(first, afterYield);
      return afterYield;
    };

    const [left, right] = await Promise.all([
      probe(beaver, "sess-beaver", "beaver"),
      probe(lynx, "sess-lynx", "lynx"),
      probe(beaver, "sess-beaver-2", "beaver"),
      probe(lynx, "sess-lynx-2", "lynx"),
    ]);

    assert.equal(left, "beaver");
    assert.equal(right, "lynx");
    assert.equal(piProcess.sessionAgents.resolve("sess-beaver"), "beaver");
    assert.equal(piProcess.sessionAgents.resolve("sess-lynx"), "lynx");
    assert.equal(piProcess.sessionAgents.resolve("sess-beaver-2"), "beaver");
    assert.equal(piProcess.sessionAgents.resolve("sess-lynx-2"), "lynx");
  });

  it("a pending replacement target never answers for an unknown session", () => {
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });
    const resolve = buildPiResolveAgent(mainSources());

    assert.equal(resolve("sess-unrelated"), ORCHESTRATOR);
    assert.equal(
      piProcess.sessionAgents.resolve("sess-unrelated"),
      ORCHESTRATOR,
    );
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-old",
      }),
      "mola",
    );
  });

  it("a claimed replacement target answers from the registry", () => {
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-old",
      }),
      "mola",
    );
    const resolve = buildPiResolveAgent(mainSources());

    piProcess.sessionAgents.bind("sess-new", "mola");
    assert.equal(resolve("sess-new"), "mola");
  });

  it("the orchestrator answer is bound and repeats hit the registry", () => {
    const resolve = buildPiResolveAgent(mainSources());
    assert.equal(piProcess.sessionAgents.resolve("root-ses-2"), undefined);
    assert.equal(resolve("root-ses-2"), "dolphin");
    assert.equal(piProcess.sessionAgents.resolve("root-ses-2"), "dolphin");
    assert.equal(resolve("root-ses-2"), "dolphin");
  });

  it("a pre-existing registry binding wins over fresh resolution", () => {
    piProcess.sessionAgents.bind("bound-ses", "mola");
    const resolve = buildPiResolveAgent({
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      fixedAgent: "boy",
      orchestrator: () => ORCHESTRATOR,
    });
    assert.equal(resolve("bound-ses"), "mola");
  });

  it("no source answering → undefined (fail-closed, no binding created)", () => {
    const resolve = buildPiResolveAgent({
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      orchestrator: () => undefined,
    });
    assert.equal(resolve("any-session"), undefined);
    assert.equal(piProcess.sessionAgents.resolve("any-session"), undefined);
  });
});

describe("composePi — fetch converter availability", () => {
  const FETCH_ZOO = {
    ...POLY_ZOO,
    mode: { poly: { ...POLY_PROFILE, tools: ["fetch"] } },
  };
  const converter = (html: string) => html;
  const truncate = (content: string) => ({
    content,
    truncated: false,
    totalLines: 1,
    totalBytes: content.length,
    outputLines: 1,
  });

  function converterWarnings(): unknown[] {
    return _getBufferForTesting()
      .filter(
        (entry) =>
          entry.hook === "fetch-tool" &&
          entry.event === "converter_unavailable",
      )
      .map((entry) => entry.level);
  }

  it("selects fetch when the converter probe succeeds", async () => {
    const { composed } = await compose(piScope(FETCH_ZOO, MODES_RAW), {
      loadHtmlConverter: () => converter,
      truncateHead: truncate,
    });

    assert.deepEqual(Object.keys(composed.tools), ["fetch"]);
    assert.ok(composed.report.selected.includes("fetch"));
  });

  it("skips fetch when the converter probe reports no addon", async () => {
    const { composed } = await compose(piScope(FETCH_ZOO, MODES_RAW), {
      loadHtmlConverter: () => null,
      truncateHead: truncate,
    });

    assert.deepEqual(composed.tools, {});
    assert.deepEqual(
      composed.report.skipped.filter((skip) => skip.name === "fetch"),
      [{ name: "fetch", missing: ["htmlConverter"] }],
    );
  });

  it("does not probe the converter when the profile is absent", async () => {
    let probes = 0;
    const { composed, profile } = await compose(piScope({}, MODES_RAW), {
      loadHtmlConverter: () => {
        probes += 1;
        return converter;
      },
      truncateHead: truncate,
    });

    assert.equal(profile, null);
    assert.equal(probes, 0);
    assert.deepEqual(composed.tools, {});
  });

  it("skips fetch when the host binds no converter loader", async () => {
    const { composed } = await compose(piScope(FETCH_ZOO, MODES_RAW), {
      truncateHead: truncate,
    });

    assert.deepEqual(composed.tools, {});
    assert.deepEqual(
      composed.report.skipped.filter((skip) => skip.name === "fetch"),
      [{ name: "fetch", missing: ["htmlConverter"] }],
    );
  });

  it("returns the loader's converter unchanged without warning", () => {
    assert.equal(
      loadPiHtmlConverter(() => converter),
      converter,
    );
    assert.equal(
      _getBufferForTesting().filter((entry) => entry.hook === "fetch-tool")
        .length,
      0,
      "a usable converter must not warn",
    );
  });

  it("warns converter_unavailable once per probe and declares no converter", async () => {
    const probe = () => loadPiHtmlConverter(() => null);
    assert.equal(probe(), null);
    assert.deepEqual(converterWarnings(), ["warn"]);

    const { composed } = await compose(piScope(FETCH_ZOO, MODES_RAW), {
      loadHtmlConverter: probe,
      truncateHead: truncate,
    });
    assert.deepEqual(converterWarnings(), ["warn", "warn"]);
    assert.deepEqual(composed.tools, {});
    assert.deepEqual(
      composed.report.skipped.filter((skip) => skip.name === "fetch"),
      [{ name: "fetch", missing: ["htmlConverter"] }],
    );
  });
});

describe("composePi — session agent resolution", () => {
  it("resolves the selection's orchestrator for an unbound session", async () => {
    const { resolveAgent } = await compose(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );

    assert.equal(resolveAgent("sess-main"), "dolphin");
  });

  it("lets a binding written after composition win (a switch target)", async () => {
    const { resolveAgent } = await compose(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    piProcess.sessionAgents.bind("sess-main", "mola");

    assert.equal(resolveAgent("sess-main"), "mola");
  });

  it("follows the declared orchestrator, not the profile's agent order", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, agents: ["mola", "dolphin"] },
      },
    };

    const { resolveAgent } = await compose(piScope(zoo, MODES_RAW), undefined);

    assert.equal(resolveAgent("sess-main"), "dolphin");
  });

  it("resolves nothing when the profile cannot provide the orchestrator", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, agents: ["beaver", "lynx"] } },
    };

    const { resolveAgent } = await compose(piScope(zoo, MODES_RAW), undefined);

    assert.equal(resolveAgent("sess-main"), undefined);
    assert.equal(piProcess.sessionAgents.resolve("sess-main"), undefined);
  });

  it("resolves a sub-session runtime to its fixed agent", async () => {
    const { resolveAgent } = await compose(piScope(POLY_ZOO, MODES_RAW), {
      fixedAgent: "beaver",
    });

    assert.equal(resolveAgent("sess-child"), "beaver");
  });
});

describe("startPi — registerTool wiring", () => {
  it("registers compress and decompress with pi when the profile enables them", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const toolNames = api.tools.map((tool: any) => tool.name);
    assert.deepEqual(toolNames.sort(), ["compress", "decompress"]);
  });

  it("sets label to the tool name and wraps parameters in an object schema", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const compress = api.tools.find((tool: any) => tool.name === "compress");
    assert.ok(compress);
    assert.equal((compress as any).label, "compress");
    assert.equal((compress as any).parameters.type, "object");
    assert.deepEqual((compress as any).parameters.required, ["ranges"]);
    assert.ok((compress as any).parameters.properties.ranges);
  });

  it("bridged compress schema accepts what validateCompressArgs accepts", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const compress = api.tools.find((tool: any) => tool.name === "compress") as
      | {
          parameters: {
            properties: Record<string, unknown>;
            required: string[];
          };
        }
      | undefined;
    assert.ok(compress);

    const validArgs = {
      ranges: [
        {
          fromRef: "m2",
          toRef: "m3",
          title: "summary",
          summary: "body",
        },
      ],
    };
    assert.doesNotThrow(() => validateCompressArgs(validArgs));
    assert.ok(
      compress.parameters.required.includes("ranges"),
      "schema must require ranges",
    );
    assert.ok(
      "ranges" in compress.parameters.properties,
      "schema must declare ranges",
    );

    assert.throws(() => validateCompressArgs({}));
    assert.equal(
      (compress.parameters.required as string[]).includes("ranges"),
      true,
    );
  });

  it("execute wrapper delegates to the contribution and propagates errors", async () => {
    const api = mockApi();
    await startInstance(
      piScope(
        {
          mode: {
            poly: {
              ...POLY_PROFILE,
              tools: ["decompress"],
              hooks: POLY_PROFILE.hooks.filter((h) => h !== "context-pruning"),
            },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );
    const decompress = api.tools.find(
      (tool: any) => tool.name === "decompress",
    );
    assert.ok(decompress);

    await assert.rejects(
      async () =>
        (decompress as any).execute("call-1", {}, undefined, undefined, {
          sessionManager: { getSessionId: () => "sess-decompress" },
        }),
      /blockId/,
    );
  });

  it("merges a contribution's details into the bridge's own, never over it", async () => {
    piProcess.runs.start({
      id: "call-ask",
      agent: "beaver",
      parentSession: "sess-1",
    });
    piProcess.runs.update("call-ask", { sessionPath: "/tmp/ask-run.jsonl" });
    const api = mockApi();
    await startInstance(
      piScope(
        { mode: { poly: { ...POLY_PROFILE, tools: ["ask"] } } },
        MODES_RAW,
      ),
      api as any,
    );
    const ask = api.tools.find((tool: any) => tool.name === "ask") as
      | { execute: (...args: unknown[]) => Promise<unknown> }
      | undefined;
    assert.ok(ask, "the pi host must register the ask tool");
    const result = (await ask.execute(
      "call-ask",
      { questions: [{ question: "One?", options: [{ label: "A1" }] }] },
      undefined,
      undefined,
      {
        sessionManager: { getSessionId: () => "sess-ask" },
        mode: "print",
      },
    )) as { details?: Record<string, unknown> };
    assert.equal(result.details?.sessionPath, "/tmp/ask-run.jsonl");
    assert.ok(
      Array.isArray(result.details?.questions),
      "the tool's payload must survive the merge",
    );
  });

  it("registers the subagent tool when the profile lists it and a driver is wired", async () => {
    const api = mockApi();
    api.activeTools.push("bash", "edit", "subagent", "compress", "decompress");
    await startInstance(
      piScope(
        {
          mode: {
            poly: {
              ...POLY_PROFILE,
              tools: ["compress", "decompress", "subagent"],
            },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );
    const names = api.tools.map((tool: any) => tool.name).sort();
    assert.deepEqual(names, ["compress", "decompress", "subagent"]);
    const subagent = api.tools.find((tool: any) => tool.name === "subagent");
    assert.ok(subagent, "subagent tool must be registered");
    assert.equal(typeof (subagent as any).execute, "function");
    assert.equal(typeof (subagent as any).renderCall, "function");
    assert.equal(typeof (subagent as any).renderResult, "function");
    for (const name of ["compress", "decompress"]) {
      const plain = api.tools.find((tool: any) => tool.name === name) as any;
      assert.equal(plain.renderCall, undefined, `${name} gets no renderer`);
      assert.equal(plain.renderResult, undefined, `${name} gets no renderer`);
    }
  });

  it("enforces the composed delegation gate on the tool_call event", async () => {
    const api = mockApi();
    api.activeTools.push("bash", "edit", "subagent", "compress", "decompress");
    const handlers = await startInstance(
      piScope(
        {
          mode: {
            poly: {
              ...POLY_PROFILE,
              tools: ["subagent"],
            },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );

    piProcess.sessionAgents.bind("sess-gate", "beaver");
    const refusal = await handlers.toolCall(
      {
        type: "tool_call",
        toolName: "subagent",
        toolCallId: "call-gate",
        input: {
          agent: "mola",
          description: "实现任务",
          prompt:
            "**SUMMARY:** implement the thing.\n\n" +
            "**CONTEXT:** all the facts needed.\n\n" +
            "**ACCEPTANCE:** verify it.",
        },
      },
      { sessionManager: { getSessionId: () => "sess-gate" } },
    );
    assert.equal(refusal?.block, true, "a refusal must block the call");
    const reason = refusal?.reason ?? "";
    assert.ok(
      reason.includes("can only delegate to"),
      `allowlist reason missing: ${reason}`,
    );
    assert.ok(reason.includes("mola"), "reason must name the target");

    const blocked = _getBufferForTesting().filter(
      (e) =>
        e.event === "delegation_blocked" && e.judge === "judgeDelegationTarget",
    );
    assert.equal(blocked.length, 1, "one allowlist refusal expected");
    assert.equal(blocked[0].target, "mola");
    assert.equal(blocked[0].caller, "beaver");
    assert.equal(blocked[0].level, "warn");
    assert.equal(blocked[0].sessionId, "sess-gate");
    assert.equal("cause" in blocked[0], false, "no cause on allowlist");
  });

  it("logs the target-role cause for a refused target", async () => {
    const api = mockApi();
    api.activeTools.push("bash", "edit", "subagent", "compress", "decompress");
    const handlers = await startInstance(
      piScope(
        {
          mode: {
            poly: {
              ...POLY_PROFILE,
              tools: ["subagent"],
            },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );

    piProcess.sessionAgents.bind("sess-cause", "dolphin");
    const refusal = await handlers.toolCall(
      {
        type: "tool_call",
        toolName: "subagent",
        toolCallId: "call-cause",
        input: {
          agent: "mola",
          description: "实现任务",
          prompt:
            "**SUMMARY:** implement the thing.\n\n" +
            "**CONTEXT:** all the facts needed.\n\n" +
            "**ACCEPTANCE:** verify it.",
        },
      },
      { sessionManager: { getSessionId: () => "sess-cause" } },
    );
    assert.equal(refusal?.block, true, "a refusal must block the call");

    const blocked = _getBufferForTesting().filter(
      (e) =>
        e.event === "delegation_blocked" && e.judge === "judgeDelegationTarget",
    );
    assert.equal(blocked.length, 1, "one target-role refusal expected");
    assert.equal(blocked[0].target, "mola");
    assert.equal(blocked[0].cause, "not-a-subagent");
  });

  it("forwards the pi signal through the bridge to the tool execute", async () => {
    const api = mockApi();
    api.activeTools.push("bash", "edit", "subagent", "compress", "decompress");
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        ctx.onProgress?.({ done: false });
        return { kind: "ok", text: "done" };
      },
    };
    await startInstance(
      piScope(
        {
          mode: {
            poly: {
              ...POLY_PROFILE,
              tools: ["subagent"],
              hooks: [],
            },
          },
        },
        MODES_RAW,
      ),
      api as any,
      { subagentDriver: driver },
    );
    const subagent = api.tools.find((tool: any) => tool.name === "subagent") as
      | { execute: (...args: unknown[]) => Promise<unknown> }
      | undefined;
    assert.ok(subagent);

    const controller = new AbortController();
    const repaintPartials: unknown[] = [];
    const result = await subagent.execute(
      "call-1",
      { agent: "beaver", description: "实现任务", prompt: "t" },
      controller.signal,
      (partial: unknown) => {
        repaintPartials.push(partial);
      },
      {
        sessionManager: { getSessionId: () => "sess-1" },
        model: { provider: "Dummy", id: "dummy-small" },
      },
    );
    const wrapped = result as { content?: { type?: string; text?: string }[] };
    assert.ok(
      Array.isArray(wrapped.content),
      "bridge must wrap in content parts",
    );
    assert.ok(
      wrapped.content?.some((part) => part.type === "text"),
      "bridge must produce a text part",
    );
    assert.equal(repaintPartials.length, 1);
    assert.deepEqual(
      repaintPartials[0],
      { content: [] },
      "the bridge must forward the empty repaint partial",
    );
    assert.equal(
      (repaintPartials[0] as { content: unknown[] }).content.length,
      0,
      "the repaint partial must carry no text",
    );
  });
});

describe("startPi — registerCommand wiring", () => {
  it("registers composed commands with pi when the profile enables them", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const names = api.commands.map((c) => c.name).sort();
    assert.deepEqual(names, ["dolphin", "go", "mola"]);
  });

  it("preserves description and a handler on each registration", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const go = api.commands.find((c) => c.name === "go");
    assert.ok(go, "go must be registered");
    assert.equal(go.description, "Approve plan and handoff to execution");
    assert.equal(typeof go.handler, "function");
  });

  it("null profile registers no commands (fail-closed)", async () => {
    const api = mockApi();
    await startInstance(piScope({}), api as any);
    assert.deepEqual(api.commands, []);
  });

  it("commands registered for a profile without commands list stay empty", async () => {
    const api = mockApi();
    await startInstance(
      piScope(
        {
          mode: {
            poly: { ...POLY_PROFILE, commands: [] },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );
    assert.deepEqual(api.commands, []);
  });

  it("a command notification appends a zoo-notice custom entry (persistent, no LLM context)", async () => {
    const api = mockApi();
    await startInstance(
      piScope(
        {
          ...POLY_ZOO,
          autodebug: { max_wakes: 3 },
          mode: { poly: { ...POLY_PROFILE, commands: ["debug"] } },
        },
        MODES_RAW,
      ),
      api as any,
    );
    const debug = api.commands.find((c) => c.name === "debug");
    assert.ok(debug && typeof debug.handler === "function");

    await (debug.handler as (args: string, ctx: unknown) => Promise<void>)("", {
      sessionManager: { getSessionId: () => "sess-notice" },
    });

    assert.ok(
      api.appendedEntries.length >= 1,
      "the command must append a custom entry",
    );
    const entry = api.appendedEntries.find(
      (e) => e.customType === "zoo-notice",
    );
    assert.ok(entry, "the notice must go through the zoo-notice custom entry");
    assert.equal(typeof (entry.data as any)?.content, "string");
    assert.ok(String((entry.data as any)?.content).includes("用法"));
  });

  it("command errors route through notifySessionError into appendEntry", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-go-failure");
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any, {
      directory: dir,
    });
    const go = api.commands.find((c) => c.name === "go");
    assert.ok(go && typeof go.handler === "function");

    await (go.handler as (args: string, ctx: unknown) => Promise<void>)("", {
      sessionManager: { getSessionId: () => "sess-go-failure" },
    });

    const entry = api.appendedEntries.find(
      (e) => e.customType === "zoo-notice",
    );
    assert.ok(entry, "the command error must be surfaced via appendEntry");
    assert.ok(
      String((entry.data as any)?.content).includes(
        'No plan with status "planning-done" found',
      ),
    );
  });

  it("/go hands the plan off to the orchestrator the selection resolved", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-go-handoff");
    writePlanFile(
      dir,
      "demo-plan.md",
      {
        status: "planning-done",
        slug: "demo-plan",
      },
      "body",
    );
    const sessions: any[] = [];
    try {
      await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any, {
        directory: dir,
      });
      const go = api.commands.find((c) => c.name === "go");
      assert.ok(go && typeof go.handler === "function");

      piProcess.sessionAgents.bind("sess-go", "mola");
      await (go.handler as (args: string, ctx: unknown) => Promise<void>)("", {
        sessionManager: { getSessionId: () => "sess-go" },
        newSession: async (options: any) => {
          sessions.push(options);
          await options?.withSession?.({ sendUserMessage: async () => {} });
          return { cancelled: false };
        },
      });

      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].parentSession, "sess-go");
      assert.equal(piProcess.sessionAgents.resolve("sess-go"), "dolphin");
      assert.equal(
        piProcess.switchOps.claim("sess-dolphin", {
          reason: "new",
          parentSession: "sess-go",
        }),
        "dolphin",
      );
      assert.ok(
        fs
          .readFileSync(join(dir, ".zoo/plans/demo-plan.md"), "utf-8")
          .includes("status: executing"),
      );
    } finally {
      cleanupPlanDir(dir);
    }
  });

  it("registers tools over the unified host; registration itself appends nothing", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);

    const compress = api.tools.find((t: any) => t.name === "compress");
    assert.ok(compress, "compress tool must be registered");
    assert.equal(api.appendedEntries.length, 0, "no custom entry appended yet");
  });

  it("registers a zoo-notice entry renderer with pi", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const renderer = api.renderers.find((r) => r.customType === "zoo-notice");
    assert.ok(renderer, "zoo-notice entry renderer must be registered");
    assert.equal(typeof renderer.renderer, "function");
  });

  it("registers a zoo-view entry renderer with pi", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const renderer = api.renderers.find((r) => r.customType === "zoo-view");
    assert.ok(renderer, "zoo-view entry renderer must be registered");
    assert.equal(typeof renderer.renderer, "function");
  });

  it("/view presents the current conversation as a zoo-view entry without a published round view", async () => {
    const api = mockApi();
    const runtime = createContextRuntime();
    await startInstance(
      piScope(
        {
          mode: {
            poly: { ...POLY_PROFILE, commands: ["view"] },
          },
        },
        MODES_RAW,
      ),
      api as any,
      { contextRuntime: runtime },
    );
    assert.equal(runtime.roundView("sess-view"), undefined);
    const view = api.commands.find((c) => c.name === "view");
    assert.ok(view && typeof view.handler === "function");

    await (view.handler as (args: string, ctx: unknown) => Promise<void>)("", {
      sessionManager: {
        getSessionId: () => "sess-view",
        buildSessionProjection: () => ({
          messages: [
            { role: "system", content: "系统提示" },
            { role: "user", content: "看一下目录" },
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "思考".repeat(40) },
                { type: "text", text: "我来执行" },
                {
                  type: "toolCall",
                  id: "c1",
                  name: "bash",
                  arguments: { command: "ls" },
                },
              ],
            },
            {
              role: "toolResult",
              toolCallId: "c1",
              toolName: "bash",
              content: [{ type: "text", text: "file1" }],
              isError: false,
            },
          ],
        }),
      },
    });

    const entry = api.appendedEntries.find((e) => e.customType === "zoo-view");
    assert.ok(entry, "the page must go through the zoo-view custom entry");
    assert.deepEqual((entry.data as any)?.lines, [
      " 4 tokens  user:      │ [m1] 看一下目录",
      '63 tokens  assistant: │ [m2] 我来执行 [tool bash] {"command":"ls"} [result] file1',
    ]);
  });

  it("registers the zoo-notice renderer even without commands enabled", async () => {
    const api = mockApi();
    await startInstance(
      piScope(
        {
          mode: {
            poly: { ...POLY_PROFILE, commands: [] },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );
    assert.ok(
      api.renderers.some(
        (r) =>
          r.customType === "zoo-notice" && typeof r.renderer === "function",
      ),
      "zoo-notice renderer must be registered even without commands",
    );
  });

  it("non-null profile with a command enabled still registers the renderer", async () => {
    const api = mockApi();
    await startInstance(
      piScope(
        {
          mode: {
            poly: { ...POLY_PROFILE, commands: ["go"] },
          },
        },
        MODES_RAW,
      ),
      api as any,
    );
    const renderer = api.renderers.find((r) => r.customType === "zoo-notice");
    assert.ok(renderer, "zoo-notice entry renderer must be registered");
    assert.equal(typeof renderer.renderer, "function");
  });

  it("null profile still registers the zoo-notice renderer when the API supports it", async () => {
    const api = mockApi();
    await startInstance(piScope({}), api as any);
    assert.ok(
      api.renderers.some(
        (r) =>
          r.customType === "zoo-notice" && typeof r.renderer === "function",
      ),
      "zoo-notice renderer must be registered for a null profile",
    );
  });
});

describe("startPi — primary-switch command wiring", () => {
  function switchCtx(
    setWidget: (key: string, content: string[] | undefined) => void = () => {},
  ): {
    sessionManager: { getSessionId(): string };
    ui: {
      notify(): void;
      setWidget(
        key: string,
        content: string[] | undefined,
        options?: { placement?: "aboveEditor" | "belowEditor" },
      ): void;
    };
    newSession(options?: {
      parentSession?: string;
      withSession?: (newCtx: unknown) => void | Promise<void>;
    }): Promise<{ cancelled: boolean }>;
  } {
    return {
      sessionManager: { getSessionId: () => "sess-switch" },
      ui: { notify: () => {}, setWidget },
      async newSession(options) {
        await options?.withSession?.({
          ui: { setWidget },
          sessionManager: { getSessionId: () => "sess-new" },
        });
        return { cancelled: false };
      },
    };
  }

  function recordSwitchDrains(): Array<{
    sessionID: string;
    tools: string[] | undefined;
  }> {
    const records: Array<{ sessionID: string; tools: string[] | undefined }> =
      [];
    const store = piProcess.switchOps;
    const drain = store.drain.bind(store);
    store.drain = (sessionID) => {
      const tools = drain(sessionID);
      records.push({ sessionID, tools });
      return tools;
    };
    return records;
  }

  it("registers one /<agent> command per configured primary", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    const switchNames = api.commands
      .map((c) => c.name)
      .filter((n) => ["dolphin", "mola"].includes(n))
      .sort();
    assert.deepEqual(switchNames, ["dolphin", "mola"]);
  });

  it("switch command replaces the session: trims denied tools and nudges the fleet widget", async () => {
    const api = mockApi();
    api.activeTools.push("webfetch", "edit", "bash");
    const handlers = await startInstance(
      piScope(POLY_ZOO, {
        ...MODES_RAW,
        agent: {
          ...MODES_RAW.agent,
          dolphin: {
            mode: "primary",
            permission: { webfetch: "deny", websearch: "deny", bash: {} },
          },
        },
      }),
      api as any,
    );
    const dolphin = api.commands.find((c) => c.name === "dolphin");
    assert.ok(dolphin && typeof dolphin.handler === "function");

    piProcess.sessionAgents.bind("sess-switch", "mola");

    await (dolphin.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      switchCtx(() => {}),
    );

    const { calls, ctx } = widgetRecordingCtx("sess-new", "sess-switch");
    await handlers.sessionStart({ type: "session_start", reason: "new" }, ctx);
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "dolphin");
    const { lines, dispose } = renderZooWidget(calls);
    assert.ok(lines[0].includes("dolphin"), lines[0]);
    assert.ok(!lines[0].includes("mola"), lines[0]);
    dispose();

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-new" } },
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
  });

  it("resources_discover of the replacement session filters by the switch target", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, {
        agent: {
          dolphin: {
            mode: "primary",
            permission: { skill: { "*": "deny", "git-commit": "allow" } },
          },
          mola: {
            mode: "primary",
            permission: { skill: { "*": "deny", grill: "allow" } },
          },
        },
      }),
      api as any,
    );
    const mola = api.commands.find((c) => c.name === "mola");
    assert.ok(mola && typeof mola.handler === "function");
    piProcess.sessionAgents.bind("sess-switch", "dolphin");

    await (mola.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      switchCtx(() => {}),
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-new", "sess-switch"),
    );
    const resources = await handlers.resourcesDiscover(undefined, {
      sessionManager: { getSessionId: () => "sess-new" },
    });
    assert.ok(resources);
    assert.deepEqual(
      resources.skillPaths.map((path) => path.split("/").pop()),
      ["grill"],
    );
  });

  it("the deferred switch trim follows the ask visibility rule", async () => {
    const api = mockApi();
    const writes: string[][] = [];
    const set = api.setActiveTools.bind(api);
    api.setActiveTools = (names: string[]) => {
      writes.push([...names]);
      set(names);
    };
    const drains = recordSwitchDrains();
    api.activeTools.push("bash", "ask");
    const handlers = await startInstance(
      piScope(
        { mode: { poly: { ...POLY_PROFILE, tools: ["compress", "ask"] } } },
        MODES_RAW,
      ),
      api as any,
    );
    const target = api.commands.find((c) => c.name === "dolphin");
    assert.ok(target && typeof target.handler === "function");
    piProcess.sessionAgents.bind("sess-switch", "mola");

    await (target.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      switchCtx(() => {}),
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      {
        ...startCtx("sess-new", "sess-switch"),
        mode: "tui",
        ui: { custom() {} },
      },
    );
    assert.deepEqual(writes, [], "the bind-time apply keeps the live set");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-new" }, mode: "print" },
    );

    assert.deepEqual(
      drains,
      [{ sessionID: "sess-new", tools: ["bash", "ask"] }],
      "the claim must hand the deferred trim to the session's drain",
    );
    assert.deepEqual(api.activeTools, ["bash"]);
    assert.deepEqual(
      writes,
      [["bash"]],
      "the drain writes the ask-trimmed set exactly once",
    );
  });

  it("the deferred switch trim keeps the target's ask deny", async () => {
    const api = mockApi();
    const writes: string[][] = [];
    const set = api.setActiveTools.bind(api);
    api.setActiveTools = (names: string[]) => {
      writes.push([...names]);
      set(names);
    };
    const drains = recordSwitchDrains();
    api.activeTools.push("bash", "edit", "ask");
    const handlers = await startInstance(
      piScope(
        { mode: { poly: { ...POLY_PROFILE, tools: ["compress", "ask"] } } },
        {
          agent: {
            ...MODES_RAW.agent,
            dolphin: { mode: "primary", permission: { ask: "deny" } },
          },
        },
      ),
      api as any,
    );
    const target = api.commands.find((c) => c.name === "dolphin");
    assert.ok(target && typeof target.handler === "function");
    piProcess.sessionAgents.bind("sess-switch", "mola");

    await (target.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      switchCtx(() => {}),
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      {
        ...startCtx("sess-new", "sess-switch"),
        mode: "tui",
        ui: { custom() {} },
      },
    );
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      askCtx(true, "sess-new"),
    );

    assert.deepEqual(
      drains,
      [{ sessionID: "sess-new", tools: ["bash", "edit"] }],
      "the claim must hand the deferred trim to the session's drain",
    );
    assert.deepEqual(api.activeTools, ["bash", "edit"]);
    for (const write of writes) {
      assert.ok(!write.includes("ask"), `a write kept ask: ${write}`);
    }
  });

  it("no agent-role table → invalid profile → no switch commands", async () => {
    const api = mockApi();
    await startInstance(piScope(POLY_ZOO), api as any);
    const switchNames = api.commands
      .map((c) => c.name)
      .filter((n) => ["dolphin", "mola"].includes(n));
    assert.deepEqual(switchNames, []);
    assert.deepEqual(api.commands, []);
  });
});

function startCtx(
  sessionID: string,
  parentSession?: string,
): {
  sessionManager: {
    getSessionId(): string;
    getHeader(): { parentSession?: string };
  };
} {
  return {
    sessionManager: {
      getSessionId: () => sessionID,
      getHeader: () => ({ parentSession }),
    },
  };
}

describe("startPi — switch replacement claim", () => {
  it("an unrelated session_start never takes the pending switch target", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });

    await handlers.sessionStart(
      { type: "session_start", reason: "reload" },
      startCtx("sess-other"),
    );

    assert.equal(piProcess.sessionAgents.resolve("sess-other"), "dolphin");
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-old",
      }),
      "mola",
    );
  });

  it("a plain /new session never takes the pending switch target", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });

    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-plain"),
    );

    assert.equal(piProcess.sessionAgents.resolve("sess-plain"), "dolphin");
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-old",
      }),
      "mola",
    );
  });

  it("carries the target into a second runtime of the same process", async () => {
    const api = mockApi();
    const oldRuntime = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const mola = oldRuntime.commands.find((c) => c.name === "mola");
    assert.ok(mola && typeof mola.handler === "function");
    piProcess.sessionAgents.bind("sess-old", "dolphin");
    await (mola.handler as (args: string, ctx: unknown) => Promise<void>)("", {
      sessionManager: { getSessionId: () => "sess-old" },
      ui: { notify: () => {}, setWidget: () => {} },
      newSession: async (options?: {
        withSession?: (newCtx: unknown) => void | Promise<void>;
      }) => {
        await options?.withSession?.({
          ui: { setWidget: () => {} },
          sessionManager: { getSessionId: () => "sess-new" },
        });
        return { cancelled: false };
      },
    });
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), undefined);

    const fresh = await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any);
    await fresh.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-new", "sess-old"),
    );

    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "mola");
    assert.equal(
      piProcess.switchOps.claim("sess-again", {
        reason: "new",
        parentSession: "sess-old",
      }),
      undefined,
      "the claimed replacement is spent",
    );
  });

  it("a failed switch command leaks nothing to the next session", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const mola = api.commands.find((c) => c.name === "mola");
    assert.ok(mola && typeof mola.handler === "function");
    piProcess.sessionAgents.bind("sess-switch", "dolphin");

    await (mola.handler as (args: string, ctx: unknown) => Promise<void>)("", {
      sessionManager: { getSessionId: () => "sess-switch" },
      ui: { notify: () => {}, setWidget: () => {} },
      newSession: async () => {
        throw new Error("boom");
      },
    });

    assert.equal(piProcess.sessionAgents.resolve("sess-switch"), "dolphin");
    assert.equal(
      piProcess.switchOps.claim("sess-later", {
        reason: "new",
        parentSession: "sess-switch",
      }),
      undefined,
      "the failed switch left no target to claim",
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-later", "sess-switch"),
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-later"), "dolphin");
  });

  it("a reload of the replacement keeps its claimed target", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });
    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-new", "sess-old"),
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "reload" },
      startCtx("sess-new", undefined),
    );

    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "mola");
  });

  it("the replacement session_start binds the published target", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });

    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-new", "sess-old"),
    );

    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "mola");
    assert.equal(
      piProcess.switchOps.claim("sess-again", {
        reason: "new",
        parentSession: "sess-old",
      }),
      undefined,
      "the claimed target leaves no pending state behind",
    );
  });
});

const PERM_DENY_RAW = {
  agent: {
    ...MODES_RAW.agent,
    dolphin: { mode: "primary", permission: { websearch: "deny" } },
    beaver: { mode: "primary", permission: { fetch: "deny" } },
  },
};

const TARGET_DENY_RAW = {
  agent: {
    ...MODES_RAW.agent,
    lynx: { mode: "subagent", permission: { bash: "deny" } },
  },
};

describe("startPi — primary tool-deny trim (main session)", () => {
  const ALL_TOOLS = ["fetch", "edit", "bash"];

  function bindSession(name: string): void {
    piProcess.sessionAgents.bind("sess-1", name);
  }

  it("trims a beaver-primary session's fetch at session start", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    bindSession("beaver");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
  });

  it("keeps fetch for a dolphin session (dolphin denies websearch only)", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ALL_TOOLS);
  });

  it("applies the trim from before_agent_start (fallback) and is idempotent", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    bindSession("beaver");
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
  });

  it("restores fetch when switching from beaver back to dolphin", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    bindSession("beaver");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
    bindSession("dolphin");
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ALL_TOOLS);
  });

  it("trims a subagent runtime's active tools by its own denies", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit", "bash", "subagent");
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["edit", "bash", "subagent"]);
  });

  async function delegateToChildRuntime(input: {
    callerTools: string[];
    targetTools: string[];
    callID: string;
  }): Promise<{ caller: string[]; target: string[]; requestKeys: string[] }> {
    const callerApi = mockApi();
    callerApi.activeTools.push(...input.callerTools);
    let observed:
      | { caller: string[]; target: string[]; requestKeys: string[] }
      | undefined;
    const driver: SubagentDriver = {
      async run(request) {
        const targetApi = mockApi();
        targetApi.activeTools.push(...input.targetTools);
        const { publication } = await startPiRuntime(
          piScope(POLY_ZOO, TARGET_DENY_RAW),
          targetApi as any,
          undefined,
          createPiProcessState(),
          { kind: "subagent", agent: request.agent },
        );
        await publication.sessionStart(
          { type: "session_start", reason: "startup" },
          SESSION_CTX,
        );
        observed = {
          caller: [...callerApi.activeTools],
          target: [...targetApi.activeTools],
          requestKeys: Object.keys(request).sort(),
        };
        return { kind: "ok", text: "done" };
      },
    };
    const handlers = await startInstance(
      piScope(
        { mode: { poly: { ...POLY_PROFILE, tools: ["subagent"], hooks: [] } } },
        PERM_DENY_RAW,
      ),
      callerApi as any,
      { subagentDriver: driver },
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );

    const subagent = callerApi.tools.find(
      (tool: any) => tool.name === "subagent",
    ) as { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    assert.ok(subagent);
    await subagent.execute(
      input.callID,
      { agent: "lynx", description: "调研任务", prompt: "t" },
      undefined,
      undefined,
      SESSION_CTX,
    );
    assert.ok(observed);
    return observed;
  }

  it("hands the subagent driver only the delegation facts", async () => {
    const observed = await delegateToChildRuntime({
      callerTools: ["edit", "bash", "subagent"],
      targetTools: ["fetch", "edit", "bash", "subagent"],
      callID: "call-request",
    });

    assert.deepEqual(observed.requestKeys, [
      "agent",
      "model",
      "parentSession",
      "prompt",
    ]);
  });

  it("keeps the target's own face when the caller's baseline lacks a tool", async () => {
    const observed = await delegateToChildRuntime({
      callerTools: ["edit", "bash", "subagent"],
      targetTools: ["fetch", "edit", "bash", "subagent"],
      callID: "call-isolation",
    });

    assert.deepEqual(observed.target, ["fetch", "edit", "subagent"]);
    assert.deepEqual(
      observed.caller,
      ["edit", "bash", "subagent"],
      "the caller's face stays as its host offered it",
    );
  });

  it("does not invent a tool the target host never offered", async () => {
    const observed = await delegateToChildRuntime({
      callerTools: ["fetch", "edit", "bash", "subagent"],
      targetTools: ["edit", "bash", "subagent"],
      callID: "call-no-invent",
    });

    assert.deepEqual(observed.target, ["edit", "subagent"]);
  });

  it("keeps a main session's live set when no baseline is available", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit");
    (api as { getActiveTools?: unknown }).getActiveTools = undefined;
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    bindSession("beaver");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["fetch", "edit"]);
  });

  it("serves no tools to a subagent runtime without a baseline", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit");
    (api as { getActiveTools?: unknown }).getActiveTools = undefined;
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, []);
  });

  it("drops a subagent runtime's tools once across repeated events", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit");
    const writes: string[][] = [];
    const writeTools = api.setActiveTools.bind(api);
    api.setActiveTools = (names: string[]) => {
      writes.push([...names]);
      writeTools(names);
    };
    (api as { getActiveTools?: unknown }).getActiveTools = undefined;
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );
    await handlers.sessionTree(undefined, SESSION_CTX);

    assert.deepEqual(api.activeTools, [], "no tool stays active");
    assert.equal(writes.length, 1, "one host write across three events");
    const warnings = _getBufferForTesting().filter(
      (entry) =>
        entry.hook === "permissions" && entry.event === "baseline_unavailable",
    );
    assert.equal(warnings.length, 1, "one warning across three events");
  });

  it("resumes the trim when the baseline recovers", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit", "bash");
    (api as { getActiveTools?: unknown }).getActiveTools = undefined;
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, [], "cleared while unavailable");

    (api as { getActiveTools?: unknown }).getActiveTools = () => [
      "fetch",
      "edit",
      "bash",
    ];
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );

    assert.deepEqual(api.activeTools, ["edit", "bash"]);
    const warnings = _getBufferForTesting().filter(
      (entry) =>
        entry.hook === "permissions" && entry.event === "baseline_unavailable",
    );
    assert.equal(warnings.length, 1, "the recovery adds no warning");
  });

  it("retries the clear when the host write throws", async () => {
    const api = mockApi();
    api.activeTools.push("fetch", "edit");
    const writes: string[][] = [];
    let fail = true;
    const writeTools = api.setActiveTools.bind(api);
    api.setActiveTools = (names: string[]) => {
      writes.push([...names]);
      if (fail) throw new Error("host refused the write");
      writeTools(names);
    };
    (api as { getActiveTools?: unknown }).getActiveTools = undefined;
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await assert.rejects(
      handlers.sessionStart(
        { type: "session_start", reason: "startup" },
        SESSION_CTX,
      ),
      /host refused the write/,
    );

    fail = false;
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );

    assert.equal(writes.length, 2, "the failed write is retried");
    assert.deepEqual(api.activeTools, []);
  });

  it("leaves the tool set untouched with no baseline (fail-closed)", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    bindSession("beaver");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, []);
  });

  it("serves no baseline after the extension stopped", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    bindSession("beaver");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"], "trimmed at bind");
    await handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      SESSION_CTX,
    );

    api.activeTools.push("fetch");
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );

    assert.deepEqual(api.activeTools, ["edit", "bash", "fetch"]);
  });

  it("/go handoff: the executor primary's deny is trimmed in the new session", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_ZOO, PERM_DENY_RAW),
      api as any,
    );
    piProcess.sessionAgents.bind("sess-go", "dolphin");
    const target = createPiHandoffTarget({
      getCommandCtx: () => ({
        newSession: async (options) => {
          await options?.withSession?.({ sendUserMessage: async () => {} });
          return { cancelled: false };
        },
      }),
      identity: createPiHandoffIdentity(piProcess),
    });
    const session = await target.create({
      parentage: "sess-go",
      title: "t",
      agent: "beaver",
    });
    await target.installAgent(session);
    await target.deliver(session, "plan ref");
    assert.equal(piProcess.sessionAgents.resolve("sess-go"), "beaver");
    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-1", "sess-go"),
    );
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
  });
});

const ASK_ZOO = {
  mode: { poly: { ...POLY_PROFILE, tools: ["compress", "ask"] } },
};

function askCtx(tui: boolean, sessionID = "sess-ask") {
  const base = { sessionManager: { getSessionId: () => sessionID } };
  return tui
    ? { ...base, mode: "tui", ui: { custom: () => {} } }
    : { ...base, mode: "print" };
}

describe("startPi — ask tool visibility", () => {
  function recordingApi() {
    const api = mockApi();
    const writes: string[][] = [];
    const set = api.setActiveTools.bind(api);
    api.setActiveTools = (names: string[]) => {
      writes.push([...names]);
      set(names);
    };
    return { api, writes };
  }

  it("registers ask inactive and leaves the other tools at pi's default", async () => {
    const { api } = recordingApi();
    await startInstance(piScope(ASK_ZOO, MODES_RAW), api as any);

    const ask = api.tools.find((tool: any) => tool.name === "ask") as
      | { defaultActive?: boolean }
      | undefined;
    assert.ok(ask, "the pi host registers ask");
    assert.equal(ask.defaultActive, false);
    const compress = api.tools.find((tool: any) => tool.name === "compress") as
      | { defaultActive?: boolean }
      | undefined;
    assert.ok(compress);
    assert.equal(compress.defaultActive, undefined);
  });

  it("activates ask at session start when the session can ask", async () => {
    const { api } = recordingApi();
    api.activeTools.push("bash", "edit");
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );

    assert.deepEqual(api.activeTools, ["bash", "edit", "ask"]);
  });

  it("removes ask at session start when the session cannot ask", async () => {
    const { api, writes } = recordingApi();
    api.activeTools.push("bash", "ask");
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(false),
    );

    assert.deepEqual(api.activeTools, ["bash"]);
    assert.deepEqual(writes, [["bash"]]);
  });

  it("re-corrects ask on session_tree and before_agent_start", async () => {
    const { api, writes } = recordingApi();
    api.activeTools.push("bash", "edit");
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );
    assert.deepEqual(api.activeTools, ["bash", "edit", "ask"]);

    await handlers.sessionTree(undefined, askCtx(false));
    assert.deepEqual(api.activeTools, ["bash", "edit"]);

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      askCtx(true),
    );
    assert.deepEqual(api.activeTools, ["bash", "edit", "ask"]);

    assert.deepEqual(writes, [
      ["bash", "edit", "ask"],
      ["bash", "edit"],
      ["bash", "edit", "ask"],
    ]);
  });

  it("keeps the primary deny while correcting ask", async () => {
    const { api } = recordingApi();
    api.activeTools.push("fetch", "bash", "ask");
    const handlers = await startInstance(
      piScope(ASK_ZOO, {
        agent: {
          ...MODES_RAW.agent,
          dolphin: { mode: "primary", permission: { fetch: "deny" } },
        },
      }),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );

    assert.deepEqual(api.activeTools, ["bash", "ask"]);
  });

  it("keeps ask hidden when the primary denies it and the session can ask", async () => {
    const { api, writes } = recordingApi();
    api.activeTools.push("bash", "edit", "ask");
    const handlers = await startInstance(
      piScope(ASK_ZOO, {
        agent: {
          ...MODES_RAW.agent,
          dolphin: { mode: "primary", permission: { ask: "deny" } },
        },
      }),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );

    assert.deepEqual(api.activeTools, ["bash", "edit"]);
    for (const write of writes) {
      assert.ok(!write.includes("ask"), `a write kept ask: ${write}`);
    }
  });

  it("drives visibility and execution from one injected provider", async () => {
    const { api } = recordingApi();
    api.activeTools.push("bash");
    const asked: string[][] = [];
    const channel: QuestionChannel = {
      ask: async (request) => {
        asked.push(request.questions.map((question) => question.question));
        return request.questions.map(() => ({ status: "declined" as const }));
      },
    };
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
      {
        askQuestionChannel: (hostCtx) =>
          (hostCtx as { remoteAsk?: boolean }).remoteAsk === true
            ? channel
            : undefined,
      },
    );
    const ctx = {
      sessionManager: { getSessionId: () => "sess-ask" },
      remoteAsk: true,
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    assert.deepEqual(api.activeTools, ["bash", ASK_TOOL_NAME]);

    const ask = api.tools.find((tool: any) => tool.name === ASK_TOOL_NAME) as
      | { execute: (...args: unknown[]) => Promise<unknown> }
      | undefined;
    assert.ok(ask, "the pi host registers ask");
    await ask.execute(
      "call-remote",
      { questions: [{ question: "Remote?" }] },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(asked, [["Remote?"]]);
  });

  it("writes only when the resolved active set changes", async () => {
    const { api, writes } = recordingApi();
    api.activeTools.push("bash", "edit");
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );
    assert.deepEqual(writes, [["bash", "edit", ASK_TOOL_NAME]]);

    await handlers.sessionTree(undefined, askCtx(true));
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      askCtx(true),
    );
    assert.equal(writes.length, 1, "a steady-state event must not write");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      askCtx(false),
    );
    assert.deepEqual(writes, [
      ["bash", "edit", ASK_TOOL_NAME],
      ["bash", "edit"],
    ]);
  });

  it("corrects ask on the live set when no baseline exists", async () => {
    const { api, writes } = recordingApi();
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );
    assert.deepEqual(writes, [[ASK_TOOL_NAME]]);

    api.activeTools.length = 0;
    api.activeTools.push("bash", ASK_TOOL_NAME);
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      askCtx(false),
    );
    assert.deepEqual(api.activeTools, ["bash"]);
    assert.deepEqual(writes, [[ASK_TOOL_NAME], ["bash"]]);
  });

  it("removes an externally activated ask when no primary resolves", async () => {
    const { api, writes } = recordingApi();
    api.activeTools.push("bash", ASK_TOOL_NAME);
    const handlers = await startInstance(piScope(ASK_ZOO), api as any);

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );
    assert.deepEqual(api.activeTools, ["bash"]);
    assert.deepEqual(writes, [["bash"]]);
  });

  it("writes by the rule when the host reports no current set", async () => {
    const { api, writes } = recordingApi();
    api.activeTools.push("bash", "edit");
    const handlers = await startInstance(
      piScope(ASK_ZOO, MODES_RAW),
      api as any,
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      askCtx(true),
    );
    assert.deepEqual(writes, [["bash", "edit", ASK_TOOL_NAME]]);

    (api as any).getActiveTools = undefined;
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      askCtx(false),
    );
    assert.deepEqual(writes, [
      ["bash", "edit", ASK_TOOL_NAME],
      ["bash", "edit"],
    ]);
  });
});

function widgetRecordingCtx(
  sessionID = "sess-seed",
  parentSession?: string,
): {
  calls: Array<[string, unknown]>;
  ctx: {
    sessionManager: {
      getSessionId(): string;
      getHeader(): { parentSession?: string };
    };
    ui: {
      notify(): void;
      setWidget(key: string, content: unknown): void;
    };
  };
} {
  const calls: Array<[string, unknown]> = [];
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionID,
      getHeader: () => ({ parentSession }),
    },
    ui: {
      notify: () => {},
      setWidget: (key: string, content: unknown) => calls.push([key, content]),
    },
  };
  return { calls, ctx };
}

function routableSessionCtx(sessionId: string): {
  calls: Array<[string, unknown]>;
  live(): number;
  ctx: {
    sessionManager: { getSessionId(): string };
    ui: {
      notify(): void;
      setWidget(key: string, content: unknown): void;
      onTerminalInput(): () => void;
    };
  };
} {
  const calls: Array<[string, unknown]> = [];
  let live = 0;
  const ctx = {
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify: () => {},
      setWidget: (key: string, content: unknown) => calls.push([key, content]),
      onTerminalInput: () => {
        live += 1;
        return () => {
          live -= 1;
        };
      },
    },
  };
  return { calls, live: () => live, ctx };
}

function widgetInputCtx(
  opts: { custom?: (factory: unknown, options: unknown) => unknown } = {},
): {
  calls: Array<[string, unknown]>;
  inputHandler: (data: string) => unknown;
  ctx: {
    sessionManager: { getSessionId(): string };
    ui: {
      notify(): void;
      setWidget(key: string, content: unknown): void;
      onTerminalInput(handler: (data: string) => unknown): () => void;
      custom?: (factory: unknown, options: unknown) => unknown;
    };
  };
} {
  const calls: Array<[string, unknown]> = [];
  let inputHandler: ((data: string) => unknown) | undefined;
  const ctx: {
    sessionManager: { getSessionId(): string };
    ui: {
      notify(): void;
      setWidget(key: string, content: unknown): void;
      onTerminalInput(handler: (data: string) => unknown): () => void;
      custom?: (factory: unknown, options: unknown) => unknown;
    };
  } = {
    sessionManager: { getSessionId: () => "sess-enter" },
    ui: {
      notify: () => {},
      setWidget: (key: string, content: unknown) => calls.push([key, content]),
      onTerminalInput: (handler: (data: string) => unknown) => {
        inputHandler = handler;
        return () => {
          if (inputHandler === handler) inputHandler = undefined;
        };
      },
      ...(opts.custom !== undefined ? { custom: opts.custom } : {}),
    },
  };
  return {
    calls,
    inputHandler: (data: string) => inputHandler?.(data),
    ctx,
  };
}

function focusedEditorTui(): unknown {
  return {
    ...stubTui(),
    focusedComponent: {
      render: () => [],
      invalidate: () => {},
      handleInput: () => {},
      getText: () => "",
      setText: () => {},
    },
  };
}

describe("startPi — widget seeding", () => {
  it("first beforeAgentStart registers the fleet widget factory under zoo", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const { calls, ctx } = widgetRecordingCtx();

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "zoo");
    assert.equal(typeof calls[0][1], "function");
  });

  it("beforeAgentStart seeds the todo column one-shot when session_start never ran", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const scans = { count: 0 };
    const ctx = {
      sessionManager: {
        getSessionId: () => "sess-fallback",
        getBranch: () => {
          scans.count += 1;
          return [];
        },
      },
      ui: { notify: () => {}, setWidget: () => {} },
    };

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(scans.count, 1, "the first turn seeds the todo column");
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(scans.count, 1, "the todo seed must be one-shot");
  });

  it("re-registers on later beforeAgentStart events without stacking the listener", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let activeSubscriptions = 0;
    const calls: Array<[string, unknown]> = [];
    const ctx = {
      sessionManager: { getSessionId: () => "sess-bas" },
      ui: {
        notify: () => {},
        setWidget: (key: string, content: unknown) =>
          calls.push([key, content]),
        onTerminalInput: () => {
          activeSubscriptions += 1;
          return () => {
            activeSubscriptions -= 1;
          };
        },
      },
    };

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(calls.length, 2, "each trigger re-registers the widget");
    assert.equal(
      activeSubscriptions,
      1,
      "the terminal-input listener must not stack",
    );
  });

  it("session_start registers the fleet widget; a later beforeAgentStart re-registers idempotently", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let activeSubscriptions = 0;
    const calls: Array<[string, unknown]> = [];
    const ctx = {
      sessionManager: { getSessionId: () => "sess-seed" },
      ui: {
        notify: () => {},
        setWidget: (key: string, content: unknown) =>
          calls.push([key, content]),
        onTerminalInput: () => {
          activeSubscriptions += 1;
          return () => {
            activeSubscriptions -= 1;
          };
        },
      },
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    assert.equal(calls.length, 1);
    assert.equal(activeSubscriptions, 1);

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(calls.length, 2, "registration re-runs on each trigger");
    assert.equal(
      activeSubscriptions,
      1,
      "the terminal-input listener must not stack",
    );
  });

  it("routes each session's registration to its own fleet resources", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const first = routableSessionCtx("sess-a");
    const second = routableSessionCtx("sess-b");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      first.ctx,
    );
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      second.ctx,
    );
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      first.ctx,
    );

    assert.equal(
      first.calls.length,
      2,
      "session a re-registers its own widget",
    );
    assert.equal(
      second.calls.length,
      1,
      "session b keeps its single registration",
    );
    assert.equal(first.live(), 1, "session a keeps exactly one listener");
    assert.equal(second.live(), 1, "session b's listener is not torn down");
  });

  it("re-registers the fleet widget after its component is disposed (reload/resume)", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let activeSubscriptions = 0;
    const calls: Array<[string, unknown]> = [];
    const ctx = {
      sessionManager: { getSessionId: () => "sess-reload" },
      ui: {
        notify: () => {},
        setWidget: (key: string, content: unknown) =>
          calls.push([key, content]),
        onTerminalInput: () => {
          activeSubscriptions += 1;
          return () => {
            activeSubscriptions -= 1;
          };
        },
      },
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    assert.equal(calls.length, 1);
    assert.equal(activeSubscriptions, 1);

    const { dispose } = renderZooWidget(calls);
    dispose();
    assert.equal(
      activeSubscriptions,
      0,
      "dispose must release the terminal-input listener",
    );

    await handlers.sessionStart(
      { type: "session_start", reason: "resume" },
      ctx,
    );
    assert.equal(calls.length, 2, "the widget must re-register after disposal");
    assert.equal(
      activeSubscriptions,
      1,
      "re-registration must not stack terminal-input listeners",
    );
  });

  it("session_start stays silent without a ui surface on ctx", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    await assert.doesNotReject(() =>
      handlers.sessionStart(
        { type: "session_start", reason: "startup" },
        { sessionManager: { getSessionId: () => "sess" } },
      ),
    );
  });

  it("session_start stays silent when the profile cannot provide the orchestrator", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(
        { mode: { poly: { ...POLY_PROFILE, agents: ["beaver"] } } },
        MODES_RAW,
      ),
      api as any,
    );
    let widgetCalls = 0;
    const ctx = {
      sessionManager: { getSessionId: () => "sess" },
      ui: {
        notify: () => {},
        setWidget: () => {
          widgetCalls += 1;
        },
      },
    };
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    assert.equal(widgetCalls, 0, "no orchestrator → no seed");
    assert.equal(piProcess.sessionAgents.resolve("sess"), undefined);
  });

  it("stays silent without a pi switch host (no API)", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    let widgetCalls = 0;
    const ctx = {
      sessionManager: { getSessionId: () => "sess" },
      ui: {
        notify: () => {},
        setWidget: () => {
          widgetCalls += 1;
        },
      },
    };
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(widgetCalls, 0, "no host → no seed");
  });

  it("stays silent when the profile cannot provide the orchestrator", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(
        { mode: { poly: { ...POLY_PROFILE, agents: ["beaver"] } } },
        MODES_RAW,
      ),
      api as any,
    );
    let widgetCalls = 0;
    const ctx = {
      sessionManager: { getSessionId: () => "sess" },
      ui: {
        notify: () => {},
        setWidget: () => {
          widgetCalls += 1;
        },
      },
    };
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(widgetCalls, 0, "no orchestrator → no seed");
    assert.equal(piProcess.sessionAgents.resolve("sess"), undefined);
  });

  it("session_start rebuilds the run registry from the message history", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const history = () => [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-hist-1",
              name: "subagent",
              arguments: { agent: "beaver", description: "实现任务" },
            },
          ],
          timestamp: 1000,
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-hist-1",
          toolName: "subagent",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 2000,
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-hist-2",
              name: "subagent",
              arguments: { agent: "lynx" },
            },
          ],
          timestamp: 3000,
        },
      },
    ];
    const ctx = {
      sessionManager: {
        getSessionId: () => "sess-restore",
        buildContextEntries: history,
      },
      ui: { notify: () => {}, setWidget: () => {} },
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "resume" },
      ctx,
    );

    assert.equal(piProcess.runs.topLevel("sess-restore").length, 2);
    const done = piProcess.runs.get("call-hist-1");
    assert.equal(done?.status, "done");
    assert.equal(done?.agent, "beaver");
    assert.equal(done?.label, "实现任务");
    assert.equal(done?.startedAt, 1000);
    assert.equal(done?.endedAt, 2000);
    const interrupted = piProcess.runs.get("call-hist-2");
    assert.equal(interrupted?.status, "aborted");
    assert.equal(interrupted?.endedAt, 3000);
  });

  it("session_start registry rebuild is idempotent across repeated triggers", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const history = () => [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-x",
              name: "subagent",
              arguments: { agent: "spider" },
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-x",
          toolName: "subagent",
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      },
    ];
    const ctx = {
      sessionManager: {
        getSessionId: () => "sess-again",
        buildContextEntries: history,
      },
      ui: { notify: () => {}, setWidget: () => {} },
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "resume" },
      ctx,
    );

    assert.equal(
      piProcess.runs.topLevel("sess-again").length,
      1,
      "no duplicate entries",
    );
    assert.equal(piProcess.runs.get("call-x")?.status, "done");
  });

  it("session_start leaves the registry untouched without a session manager history", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    await assert.doesNotReject(() =>
      handlers.sessionStart(
        { type: "session_start", reason: "startup" },
        { sessionManager: { getSessionId: () => "sess" } },
      ),
    );
    assert.equal(piProcess.runs.topLevel("sess").length, 0);
  });

  it("session_start rebuilds even when buildContextEntries reads `this`", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    class MockSessionManager {
      private readonly entries = [
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "call-bind-1",
                name: "subagent",
                arguments: { agent: "lynx", description: "搜索代码" },
              },
            ],
            timestamp: 4000,
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "call-bind-1",
            toolName: "subagent",
            content: [{ type: "text", text: "ok" }],
            isError: false,
            timestamp: 5000,
          },
        },
      ];
      getSessionId(): string {
        return "sess-bind";
      }
      buildContextEntries(): unknown[] {
        return this.entries;
      }
    }
    const ctx = {
      sessionManager: new MockSessionManager(),
      ui: { notify: () => {}, setWidget: () => {} },
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "resume" },
      ctx,
    );

    assert.equal(piProcess.runs.topLevel("sess-bind").length, 1);
    const run = piProcess.runs.get("call-bind-1");
    assert.equal(run?.status, "done");
    assert.equal(run?.agent, "lynx");
    assert.equal(run?.label, "搜索代码");
    assert.equal(run?.startedAt, 4000);
    assert.equal(run?.endedAt, 5000);
  });
});

describe("startPi — session_start is not a stop", () => {
  it("keeps the session's published round view on a resume", async () => {
    const api = mockApi();
    const runtime = createContextRuntime();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
      {
        contextRuntime: runtime,
      },
    );
    runtime.publishRoundView("sess-rv", {
      projection: project(
        [
          {
            role: "user",
            hidden: false,
            regions: [{ kind: "content", get: () => "hi" }],
          },
        ],
        [],
      ),
      numbered: [],
    });
    assert.ok(runtime.roundView("sess-rv"), "the view starts published");
    piProcess.sessionAgents.bind("sess-rv", "dolphin");

    await handlers.sessionStart(
      { type: "session_start", reason: "resume" },
      {
        sessionManager: { getSessionId: () => "sess-rv" },
        ui: { notify: () => {}, setWidget: () => {} },
      },
    );

    assert.ok(
      runtime.roundView("sess-rv"),
      "a start notice must not clear the cached round view",
    );
    assert.equal(
      piProcess.sessionAgents.resolve("sess-rv"),
      "dolphin",
      "a start notice keeps the session's other records too",
    );
  });
});

describe("startPi — fleet widget enter-inspect wiring", () => {
  it("enter on a selected run opens the transcript overlay via ui.custom", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let opened = 0;
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f, _options) => {
        opened += 1;
        factory = f;
        return Promise.resolve(undefined);
      },
    });

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());

    piProcess.runs.start({
      id: "run-enter",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });

    inputHandler("\u001b[B");
    const result = inputHandler("\r");
    assert.deepEqual(result, { consume: true }, "enter must be consumed");
    assert.equal(opened, 1, "ui.custom must be called once");
    assert.equal(typeof factory, "function", "a component factory is passed");
    dispose();
  });

  it("collapses the fleet widget to the stable one-line state before opening the overlay", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let opened = 0;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: () => {
        opened += 1;
        return Promise.resolve(undefined);
      },
    });

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());

    piProcess.runs.start({
      id: "run-collapse",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });

    inputHandler("\u001b[B");
    assert.ok(
      renderZooWidget(calls, 80, focusedEditorTui()).lines.length > 1,
      "precondition: the widget is expanded",
    );
    inputHandler("\r");
    assert.equal(opened, 1, "the overlay must open");
    const after = renderZooWidget(calls, 80, focusedEditorTui()).lines;
    assert.equal(after.length, 1, "widget must be collapsed for the overlay");
    dispose();
  });

  it("keeps the widget collapsed after the overlay closes; ↓ re-expands", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let opened = 0;
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f, _options) => {
        opened += 1;
        factory = f;
        return Promise.resolve(undefined);
      },
    });

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());

    piProcess.runs.start({
      id: "run-close",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });

    inputHandler("\u001b[B");
    inputHandler("\r");
    assert.equal(opened, 1);
    let closed = 0;
    const overlay = (
      factory as (
        tui: unknown,
        theme: unknown,
        _keybindings: unknown,
        done: (result: undefined) => void,
      ) => { handleInput(data: string): void }
    )(WIDGET_TUI, WIDGET_THEME, undefined, () => {
      closed += 1;
    });
    overlay.handleInput("\u001b");
    assert.equal(closed, 1, "esc must close the overlay");
    const after = renderZooWidget(calls, 80, focusedEditorTui()).lines;
    assert.equal(after.length, 1, "widget stays collapsed after overlay close");
    const result = inputHandler("\u001b[B");
    assert.deepEqual(result, { consume: true });
    assert.ok(
      renderZooWidget(calls, 80, focusedEditorTui()).lines.length > 1,
      "↓ must re-expand after the overlay closed",
    );
    dispose();
  });

  it("does not open an overlay when the cached ctx exposes no ui.custom", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const { calls, inputHandler, ctx } = widgetInputCtx();
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    piProcess.runs.start({
      id: "run-no-ctx",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });

    inputHandler("\u001b[B");
    const result = inputHandler("\r");
    assert.equal(
      result,
      undefined,
      "enter must fall through when no ui.custom is cached",
    );
    dispose();
  });

  it("opens the overlay for a run with an empty log (empty-transcript line)", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f: unknown) => {
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    piProcess.runs.start({
      id: "run-empty",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });

    inputHandler("\u001b[B");
    const result = inputHandler("\r");
    assert.deepEqual(result, { consume: true }, "enter must be consumed");
    const component = (factory as (tui: unknown, theme: unknown) => unknown)(
      WIDGET_TUI,
      WIDGET_THEME,
    );
    const lines = (component as { render(width: number): string[] }).render(80);
    assert.ok(
      lines.some((l) => l.includes("(empty transcript)")),
      `the empty-log line must render: ${lines.join(" | ")}`,
    );
    dispose();
  });

  it("keeps an open overlay intact when the run finishes mid-view (log released)", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f: unknown) => {
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    piProcess.runs.start({
      id: "run-midfinish",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });
    inputHandler("\u001b[B");
    const result = inputHandler("\r");
    assert.deepEqual(result, { consume: true });
    const component = (factory as (tui: unknown, theme: unknown) => unknown)(
      WIDGET_TUI,
      WIDGET_THEME,
    );
    const render = (): string[] =>
      (component as { render(width: number): string[] }).render(80);
    piProcess.runs
      .get("run-midfinish")
      ?.log.appendMessage([{ type: "text", text: "visible before finish" }]);
    assert.ok(
      render().some((l) => l.includes("visible before finish")),
      `the live fact must render while the run runs: ${render().join(" | ")}`,
    );
    piProcess.runs.finish("run-midfinish", { status: "done" });
    assert.equal(
      piProcess.runs.get("run-midfinish")?.log.facts().length,
      0,
      "the terminal run must hold no facts",
    );
    assert.doesNotThrow(() => render(), "the alive overlay must not crash");
    assert.ok(
      render().some((l) => l.includes("visible before finish")),
      `the open overlay must keep its projected content: ${render().join(" | ")}`,
    );
    dispose();
  });

  it("renders facts appended while the overlay is open (live log subscription)", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f: unknown) => {
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    piProcess.runs.start({
      id: "run-running",
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
    });
    inputHandler("\u001b[B");
    const result = inputHandler("\r");
    assert.deepEqual(result, { consume: true });
    const component = (factory as (tui: unknown, theme: unknown) => unknown)(
      WIDGET_TUI,
      WIDGET_THEME,
    );
    const render = (): string[] =>
      (component as { render(width: number): string[] }).render(80);
    let lines = render();
    assert.ok(
      lines.some((l) => l.includes("(empty transcript)")),
      lines.join(" | "),
    );
    piProcess.runs
      .get("run-running")
      ?.log.appendMessage([{ type: "text", text: "live-tail" }]);
    lines = render();
    assert.ok(
      lines.some((l) => l.includes("live-tail")),
      `the live message must render: ${lines.join(" | ")}`,
    );
    dispose();
  });
});

describe("startPi — fleet widget enter-inspect hydration", () => {
  afterEach(() => {
    resetHydration();
  });

  function line(message: unknown): string {
    return JSON.stringify({
      type: "message",
      id: `m${Math.random().toString(36).slice(2)}`,
      parentId: null,
      timestamp: "2026-08-31T00:00:00.000Z",
      message,
    });
  }

  async function writeSession(messages: unknown[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "zoo-enter-hydrate-"));
    const path = join(dir, "session.jsonl");
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "ses-enter-hydrate",
      timestamp: "2026-08-31T00:00:00.000Z",
      cwd: "/tmp",
    });
    await writeFile(path, [header, ...messages.map(line)].join("\n"), "utf-8");
    return path;
  }

  async function openOverlayOn(
    run: { id: string; sessionPath?: string; finish?: boolean },
    presses = 1,
    beforeFinish?: (id: string) => void,
  ): Promise<{
    opened: () => number;
    renderOverlay: () => string[];
    dispose: () => void;
  }> {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    let opened = 0;
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f: unknown) => {
        opened += 1;
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 80, focusedEditorTui());
    piProcess.runs.start({
      id: run.id,
      agent: "beaver",
      parentSession: "sess-enter",
      startedAt: 1000,
      ...(run.sessionPath !== undefined
        ? { sessionPath: run.sessionPath }
        : {}),
    });
    beforeFinish?.(run.id);
    if (run.finish === true) piProcess.runs.finish(run.id, { status: "done" });
    inputHandler("\u001b[B");
    for (let i = 0; i < presses; i++) inputHandler("\r");
    return {
      opened: () => opened,
      renderOverlay: () => {
        const component = (
          factory as (
            tui: unknown,
            theme: unknown,
            kb: unknown,
            done: (r: undefined) => void,
          ) => { render(width: number): string[] }
        )(WIDGET_TUI, WIDGET_THEME, undefined, () => {});
        return component.render(80);
      },
      dispose,
    };
  }

  it("opens the overlay on the hydrated facts of a scanner-rebuilt run", async () => {
    const path = await writeSession([
      {
        role: "assistant",
        content: [{ type: "text", text: "restored from disk" }],
        timestamp: 100,
      },
    ]);
    const h = await openOverlayOn({
      id: "run-rebuilt",
      sessionPath: path,
      finish: true,
    });
    await waitForHydration("run-rebuilt");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.opened(), 1, "the settled load must open the overlay");
    const lines = h.renderOverlay();
    assert.ok(
      lines.some((l) => l.includes("restored from disk")),
      `the hydrated fact must render: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("(empty transcript)")),
      lines.join(" | "),
    );
    h.dispose();
  });

  it("hydrates a just-finished live run from its persisted sub-session file", async () => {
    const path = await writeSession([
      {
        role: "assistant",
        content: [{ type: "text", text: "final answer from disk" }],
        timestamp: 100,
      },
    ]);
    const h = await openOverlayOn(
      { id: "run-just-done", sessionPath: path, finish: true },
      1,
      (id) => {
        piProcess.runs
          .get(id)
          ?.log.appendMessage([
            { type: "text", text: "live fact, released at finish" },
          ]);
      },
    );
    assert.equal(
      piProcess.runs.get("run-just-done")?.log.facts().length,
      0,
      "finish must release the live run's in-memory log",
    );
    await waitForHydration("run-just-done");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.opened(), 1, "the settled load must open the overlay");
    const lines = h.renderOverlay();
    assert.ok(
      lines.some((l) => l.includes("final answer from disk")),
      `the hydrated transcript must render: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("live fact, released at finish")),
      `the released in-memory facts must not leak: ${lines.join(" | ")}`,
    );
    h.dispose();
  });

  it("opens synchronously when the shared cache already holds the log", async () => {
    const path = await writeSession([
      {
        role: "assistant",
        content: [{ type: "text", text: "warm cache" }],
        timestamp: 100,
      },
    ]);
    beginHydration("run-warm", path);
    await waitForHydration("run-warm");
    const h = await openOverlayOn({
      id: "run-warm",
      sessionPath: path,
      finish: true,
    });
    assert.equal(h.opened(), 1, "a warm hydration must open on the keypress");
    const lines = h.renderOverlay();
    assert.ok(
      lines.some((l) => l.includes("warm cache")),
      lines.join(" | "),
    );
    h.dispose();
  });

  it("states the unavailable notice when the session file cannot be read", async () => {
    const h = await openOverlayOn({
      id: "run-gone",
      sessionPath: "/nonexistent/zoo-enter-hydrate/none.jsonl",
      finish: true,
    });
    await waitForHydration("run-gone");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.opened(), 1, "the failed load must still open the overlay");
    const lines = h.renderOverlay();
    assert.ok(
      lines.some((l) => l.includes(TRANSCRIPT_UNAVAILABLE_NOTICE)),
      `the unavailable notice must render: ${lines.join(" | ")}`,
    );
    assert.ok(
      !lines.some((l) => l.includes("(empty transcript)")),
      lines.join(" | "),
    );
    h.dispose();
  });

  it("never swaps a still-running run onto a file snapshot", async () => {
    const path = await writeSession([
      {
        role: "assistant",
        content: [{ type: "text", text: "stale file snapshot" }],
        timestamp: 100,
      },
    ]);
    const h = await openOverlayOn({ id: "run-live", sessionPath: path });
    assert.equal(h.opened(), 1, "a running run opens on the keypress");
    piProcess.runs
      .get("run-live")
      ?.log.appendMessage([{ type: "text", text: "live tail fact" }]);
    const lines = h.renderOverlay();
    assert.ok(
      lines.some((l) => l.includes("live tail fact")),
      lines.join(" | "),
    );
    assert.ok(
      !lines.some((l) => l.includes("stale file snapshot")),
      "the file snapshot must not be projected over the live log",
    );
    h.dispose();
  });

  it("opens a single overlay when enter is pressed twice during the load", async () => {
    const path = await writeSession([
      {
        role: "assistant",
        content: [{ type: "text", text: "once only" }],
        timestamp: 100,
      },
    ]);
    const h = await openOverlayOn(
      { id: "run-twice", sessionPath: path, finish: true },
      2,
    );
    await waitForHydration("run-twice");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(h.opened(), 1, "exactly one overlay may open per run");
    h.dispose();
  });
});

describe("startPi — transcript overlay border + title agent color", () => {
  async function renderOverlayFor(
    raw: unknown,
    run: { id: string; agent: string; label?: string },
  ): Promise<string[]> {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, raw as any),
      api as any,
    );
    let factory: unknown;
    const { calls, inputHandler, ctx } = widgetInputCtx({
      custom: (f: unknown) => {
        factory = f;
        return Promise.resolve(undefined);
      },
    });
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const { dispose } = renderZooWidget(calls, 200, focusedEditorTui());
    piProcess.runs.start({
      id: run.id,
      agent: run.agent,
      parentSession: "sess-enter",
      startedAt: 1000,
      ...(run.label !== undefined ? { label: run.label } : {}),
    });
    inputHandler("\u001b[B");
    inputHandler("\r");
    const component = (factory as (tui: unknown, theme: unknown) => unknown)(
      WIDGET_TUI,
      WIDGET_THEME,
    );
    const lines = (component as { render(width: number): string[] }).render(
      200,
    );
    dispose();
    return lines;
  }

  it("colors the overlay title line with the inspected run's agent color", async () => {
    const lines = await renderOverlayFor(COLORS_RAW, {
      id: "run-color",
      agent: "beaver",
    });
    const title = lines.find((l) => l.includes("beaver"));
    assert.ok(title, "the title line must be present");
    const esc = "\x1b[38;2;57;197;187m";
    assert.ok(title.startsWith(esc), title);
    assert.ok(title.includes(`${esc}beaver\x1b[39m`), title);
    assert.ok(
      lines.every((l) => !l.includes("╭") && !l.includes("│")),
      lines.join("\n"),
    );
  });

  it("falls back to the fixed title color when the agent has no configured color", async () => {
    const lines = await renderOverlayFor(MODES_RAW, {
      id: "run-nocolor",
      agent: "beaver",
    });
    const title = lines.find((l) => l.includes("beaver"));
    assert.ok(title, "the title line must be present");
    assert.ok(title.includes("<border>beaver</border>"), title);
    assert.ok(
      lines.every((l) => !l.includes("╭") && !l.includes("│")),
      lines.join("\n"),
    );
  });

  it("colors the title agent name with the run's configured color", async () => {
    const lines = await renderOverlayFor(COLORS_RAW, {
      id: "run-title-color",
      agent: "beaver",
      label: "实现任务",
    });
    const esc = "\x1b[38;2;57;197;187m";
    const title = lines.find((l) => l.includes("实现任务"));
    assert.ok(title, lines.join("\n"));
    assert.ok(title.includes(`${esc}beaver\x1b[39m · 实现任务`), title);
  });

  it("keeps the title agent name plain when the agent has no configured color", async () => {
    const lines = await renderOverlayFor(MODES_RAW, {
      id: "run-title-nocolor",
      agent: "beaver",
      label: "实现任务",
    });
    const title = lines.find((l) => l.includes("实现任务"));
    assert.ok(title, lines.join("\n"));
    assert.ok(title.includes("beaver · 实现任务"), title);
    assert.ok(
      !title.includes("\x1b[38;2;"),
      `no agent truecolor sequence in the title: ${JSON.stringify(title)}`,
    );
  });
});

describe("startPi — zoo widget colorization", () => {
  function colorize(name: string, hex: string): string {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return `\x1b[38;2;${r};${g};${b}m${name}\x1b[39m`;
  }

  it("registers the fleet widget whose collapsed line uses the ANSI-wrapped primary when its color is configured", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, COLORS_RAW),
      api as any,
    );
    const { calls, ctx } = widgetRecordingCtx();
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    const { lines, dispose } = renderZooWidget(calls);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(colorize("dolphin", "#66CCFF")), lines[0]);
    dispose();
  });

  it("leaves the collapsed primary plain when it has no configured color", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const { calls, ctx } = widgetRecordingCtx();
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    const { lines, dispose } = renderZooWidget(calls);
    assert.ok(lines[0].includes("dolphin"), lines[0]);
    assert.ok(!lines[0].includes("\u001b["), "no ANSI when uncolored");
    dispose();
  });

  it("leaves the collapsed primary plain when the color for that agent is malformed", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, {
        ...MODES_RAW,
        agent: {
          ...MODES_RAW.agent,
          dolphin: { mode: "primary", color: "red" },
          mola: { mode: "primary", color: "#FFA500" },
        },
      }),
      api as any,
    );
    const { calls, ctx } = widgetRecordingCtx();
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    const { lines, dispose } = renderZooWidget(calls);
    assert.ok(lines[0].includes("dolphin"), lines[0]);
    assert.ok(!lines[0].includes("\u001b["), "no ANSI for a malformed color");
    dispose();
  });
});

describe("startPi — primary-switch widget colorization", () => {
  function switchCtx(
    setWidget: (key: string, lines: string[] | undefined) => void = () => {},
  ): {
    sessionManager: { getSessionId(): string };
    ui: {
      notify(): void;
      setWidget(
        key: string,
        lines: string[] | undefined,
        options?: { placement?: "aboveEditor" | "belowEditor" },
      ): void;
    };
    newSession(options?: {
      parentSession?: string;
      withSession?: (newCtx: unknown) => void | Promise<void>;
    }): Promise<{ cancelled: boolean }>;
  } {
    return {
      sessionManager: { getSessionId: () => "sess-switch" },
      ui: { notify: () => {}, setWidget },
      async newSession(options) {
        await options?.withSession?.({
          ui: { setWidget },
          sessionManager: { getSessionId: () => "sess-new" },
        });
        return { cancelled: false };
      },
    };
  }

  it("switch command nudges the fleet widget which renders the ANSI-wrapped target name", async () => {
    const api = mockApi();
    api.activeTools.push("webfetch", "edit");
    const handlers = await startInstance(
      piScope(POLY_ZOO, {
        agent: {
          ...COLORS_RAW.agent,
          mola: { mode: "primary", color: "#FFA500" },
        },
      }),
      api as any,
    );
    const mola = api.commands.find((c) => c.name === "mola");
    assert.ok(mola && typeof mola.handler === "function");

    await (mola.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      switchCtx(() => {}),
    );

    const { calls, ctx } = widgetRecordingCtx("sess-new", "sess-switch");
    await handlers.sessionStart({ type: "session_start", reason: "new" }, ctx);
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "mola");
    const { lines, dispose } = renderZooWidget(calls);
    const r = 0xff;
    const g = 0xa5;
    const b = 0x00;
    assert.ok(
      lines[0].includes(`\x1b[38;2;${r};${g};${b}mmola\x1b[39m`),
      lines[0],
    );
    dispose();
  });

  it("switch command leaves the fleet-widget primary plain for an agent without a color", async () => {
    const api = mockApi();
    api.activeTools.push("webfetch", "edit");
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const dolphin = api.commands.find((c) => c.name === "dolphin");
    assert.ok(dolphin && typeof dolphin.handler === "function");

    piProcess.sessionAgents.bind("sess-switch", "mola");
    await (dolphin.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      switchCtx(() => {}),
    );

    const { calls, ctx } = widgetRecordingCtx("sess-new");
    await handlers.sessionStart({ type: "session_start", reason: "new" }, ctx);
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "dolphin");

    const { lines, dispose } = renderZooWidget(calls);
    assert.ok(lines[0].includes("dolphin"), lines[0]);
    assert.ok(!lines[0].includes("\u001b["), "no ANSI for an uncolored agent");
    dispose();
  });
});

describe("buildPiToolExecute — tool admission", () => {
  function fakePermit(): WorkPermit {
    const controller = new AbortController();
    return {
      sessionID: "sess-tool",
      signal: controller.signal,
      isActive: () => !controller.signal.aborted,
    };
  }

  function recordingTool(calls: {
    call: ToolCallContext[];
    args: unknown[];
  }): ToolContribution {
    return {
      name: "probe",
      description: "probe",
      execute: async (args, call) => {
        calls.args.push(args);
        calls.call.push(call);
        return { text: "ok" };
      },
    };
  }

  it("runs the whole call under the permit it is handed", async () => {
    const permit = fakePermit();
    const calls = { call: [] as ToolCallContext[], args: [] as unknown[] };
    const published: Array<[string, unknown]> = [];
    const ctx = { sessionManager: { getSessionId: () => "sess-tool" } };
    const admitted: unknown[] = [];
    const run: PiSessionWorkRunner = {
      runSession: async (callCtx, work) => {
        admitted.push(callCtx);
        return work(permit, {});
      },
    };
    const partials: unknown[] = [];
    const onUpdate = (partial: unknown) => partials.push(partial);
    const caller = new AbortController();

    const result = await buildPiToolExecute(
      recordingTool(calls),
      run,
      (sessionID, callCtx) => published.push([sessionID, callCtx]),
      createPiQuestionChannel,
      piProcess.runs,
    )("call-1", { a: 1 }, caller.signal, onUpdate, ctx);

    assert.deepEqual(admitted, [ctx]);
    assert.deepEqual(published, [["sess-tool", ctx]]);

    assert.deepEqual(calls.args, [{ a: 1 }]);
    const call = calls.call[0];
    assert.equal(call?.sessionID, "sess-tool");
    assert.equal(call?.permit, permit);
    assert.equal(call?.signal, permit.signal);
    assert.notEqual(call?.signal, caller.signal);
    assert.equal(call?.callID, "call-1");
    assert.equal(call?.questionChannel, undefined);

    call?.notifyChanged?.();
    assert.deepEqual(partials, [{ content: [] }]);

    assert.deepEqual(result, {
      content: [{ type: "text", text: "ok" }],
      details: {},
    });
  });

  it("survives a throwing repaint callback", async () => {
    const calls = { call: [] as ToolCallContext[], args: [] as unknown[] };
    const run: PiSessionWorkRunner = {
      runSession: async (_ctx, work) => work(fakePermit(), {}),
    };
    const result = await buildPiToolExecute(
      {
        name: "probe",
        description: "probe",
        execute: async (_args, call) => {
          call.notifyChanged?.();
          call.notifyChanged?.();
          return { text: "ok" };
        },
      },
      run,
      () => {},
      createPiQuestionChannel,
      piProcess.runs,
    )(
      "call-1",
      {},
      undefined,
      () => {
        throw new Error("ui exploded");
      },
      { sessionManager: { getSessionId: () => "sess-tool" } },
    );

    assert.deepEqual(calls.args, []);
    assert.deepEqual(result, {
      content: [{ type: "text", text: "ok" }],
      details: {},
    });
  });

  it("builds the question channel from pi's own execution context", async () => {
    const calls = { call: [] as ToolCallContext[], args: [] as unknown[] };
    const run: PiSessionWorkRunner = {
      runSession: async (_ctx, work) => work(fakePermit(), {}),
    };
    const form = formHarness();
    const result = await buildPiToolExecute(
      {
        name: "probe",
        description: "probe",
        execute: async (_args, call) => {
          calls.call.push(call);
          return { text: "asked" };
        },
      },
      run,
      () => {},
      createPiQuestionChannel,
      piProcess.runs,
    )("call-1", {}, undefined, undefined, {
      sessionManager: { getSessionId: () => "sess-tool" },
      mode: "tui",
      ui: form,
    });

    assert.deepEqual(result, {
      content: [{ type: "text", text: "asked" }],
      details: {},
    });
    const channel = calls.call[0]?.questionChannel;
    assert.ok(channel, "an interactive context yields a channel");
  });

  it("merges the tool's structured data into the terminal details", async () => {
    const run: PiSessionWorkRunner = {
      runSession: async (_ctx, work) => work(fakePermit(), {}),
    };
    piProcess.runs.start({
      id: "call-data",
      agent: "beaver",
      parentSession: "sess-tool",
    });
    piProcess.runs.update("call-data", { sessionPath: "/tmp/run.jsonl" });
    const result = await buildPiToolExecute(
      {
        name: "probe",
        description: "probe",
        execute: async () => ({
          text: "ok",
          data: { questions: [], sessionPath: "/tmp/forged.jsonl" },
        }),
      },
      run,
      () => {},
      createPiQuestionChannel,
      piProcess.runs,
    )("call-data", {}, undefined, undefined, {
      sessionManager: { getSessionId: () => "sess-tool" },
    });

    assert.deepEqual(result.details, {
      questions: [],
      sessionPath: "/tmp/run.jsonl",
    });
  });

  it("runs nothing and publishes nothing when the call is refused", async () => {
    const calls = { call: [] as ToolCallContext[], args: [] as unknown[] };
    const published: unknown[] = [];
    const run: PiSessionWorkRunner = { runSession: async () => undefined };

    const result = await buildPiToolExecute(
      recordingTool(calls),
      run,
      (ctx) => published.push(ctx),
      createPiQuestionChannel,
      piProcess.runs,
    )("call-1", {}, undefined, undefined, {
      sessionManager: { getSessionId: () => "s" },
    });

    assert.deepEqual(result, { content: [], details: {} });
    assert.deepEqual(calls.args, []);
    assert.deepEqual(published, []);
  });
});

describe("startPi — tool and command admission", () => {
  const TOOL_ZOO = {
    ...POLY_ZOO,
    mode: {
      poly: {
        ...POLY_PROFILE,
        tools: ["decompress"],
        hooks: POLY_PROFILE.hooks.filter((h) => h !== "context-pruning"),
      },
    },
  };

  it("runs no tool after the session stopped", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TOOL_ZOO, MODES_RAW),
      api as any,
    );
    const decompress = api.tools.find(
      (tool: any) => tool.name === "decompress",
    ) as { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    assert.ok(decompress);
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    await handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      SESSION_CTX,
    );

    const result = await decompress.execute(
      "call-late",
      {},
      undefined,
      undefined,
      SESSION_CTX,
    );

    assert.deepEqual(result, { content: [], details: {} });
  });

  it("runs no tool without a session id", async () => {
    const api = mockApi();
    await startInstance(piScope(TOOL_ZOO, MODES_RAW), api as any);
    const decompress = api.tools.find(
      (tool: any) => tool.name === "decompress",
    ) as { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    assert.ok(decompress);

    const result = await decompress.execute(
      "call-no-session",
      {},
      undefined,
      undefined,
      {},
    );

    assert.deepEqual(result, { content: [], details: {} });
  });

  it("a cancelled caller refuses that call only", async () => {
    const api = mockApi();
    const signals: AbortSignal[] = [];
    const releases: Array<() => void> = [];
    const driver: SubagentDriver = {
      async run(_req, ctx) {
        signals.push(ctx.signal);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { kind: "ok", text: "done" };
      },
    };
    await startInstance(
      piScope(
        {
          mode: {
            poly: { ...POLY_PROFILE, tools: ["subagent"], hooks: [] },
          },
        },
        MODES_RAW,
      ),
      api as any,
      { subagentDriver: driver },
    );
    const subagent = api.tools.find((tool: any) => tool.name === "subagent") as
      | { execute: (...args: unknown[]) => Promise<unknown> }
      | undefined;
    assert.ok(subagent);
    const input = { agent: "beaver", description: "实现任务", prompt: "t" };

    const cancelled = new AbortController();
    const cancelledCall = subagent.execute(
      "call-a",
      input,
      cancelled.signal,
      undefined,
      SESSION_CTX,
    );
    const liveCall = subagent.execute(
      "call-b",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    );
    while (signals.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    cancelled.abort();
    assert.equal(signals[0]?.aborted, true, "the cancelled call is revoked");
    assert.equal(signals[1]?.aborted, false, "the other call keeps running");

    for (const release of releases) release();
    await Promise.all([cancelledCall, liveCall]);
  });

  it("does not wait for a replacing command at the shutdown it triggers", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const mola = api.commands.find((command) => command.name === "mola");
    assert.ok(mola && typeof mola.handler === "function");

    const switched = await (
      mola.handler as (args: string, ctx: unknown) => Promise<void>
    )("", {
      sessionManager: { getSessionId: () => "sess-switch" },
      ui: { notify: () => {}, setWidget: () => {} },
      newSession: async (options?: {
        withSession?: (ops: SwitchNewSessionOps) => void | Promise<void>;
      }) => {
        await handlers.sessionShutdown(
          { type: "session_shutdown", reason: "new" },
          { sessionManager: { getSessionId: () => "sess-switch" } },
        );
        await options?.withSession?.({
          setWidget: () => {},
          setActiveTools: () => {},
        });
        return { cancelled: false };
      },
    });

    assert.equal(switched, undefined);
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-switch",
      }),
      "mola",
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-switch"), "mola");
  });

  it("does not wait for a plan handoff at the shutdown it triggers", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-go-control");
    writePlanFile(
      dir,
      "demo-plan.md",
      { status: "planning-done", slug: "demo-plan" },
      "body",
    );
    try {
      const handlers = await startInstance(
        piScope(POLY_ZOO, MODES_RAW),
        api as any,
        {
          directory: dir,
        },
      );
      const go = api.commands.find((command) => command.name === "go");
      assert.ok(go && typeof go.handler === "function");
      const ctx = { sessionManager: { getSessionId: () => "sess-go" } };
      let stopSettledDuringReplacement = false;

      await (go.handler as (args: string, ctx: unknown) => Promise<void>)("", {
        ...ctx,
        newSession: async (options?: {
          withSession?: (newCtx: {
            sendUserMessage(content: string): Promise<void>;
          }) => void | Promise<void>;
        }) => {
          let settled = false;
          const stopped = handlers
            .sessionShutdown({ type: "session_shutdown", reason: "new" }, ctx)
            .then(() => {
              settled = true;
            });
          await new Promise((resolve) => setTimeout(resolve, 0));
          stopSettledDuringReplacement = settled;
          await options?.withSession?.({ sendUserMessage: async () => {} });
          await stopped;
          return { cancelled: false };
        },
      });

      assert.equal(
        stopSettledDuringReplacement,
        true,
        "the stop must not wait for /go",
      );
      assert.equal(
        piProcess.switchOps.claim("sess-dolphin", {
          reason: "new",
          parentSession: "sess-go",
        }),
        "dolphin",
      );
      assert.ok(
        fs
          .readFileSync(join(dir, ".zoo/plans/demo-plan.md"), "utf-8")
          .includes("status: executing"),
      );
    } finally {
      cleanupPlanDir(dir);
    }
  });

  it("waits for an ordinary command at the shutdown it triggers", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-debug-admission");
    let releaseExec: (() => void) | undefined;
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const zdebugExec = async () => {
      signalStarted?.();
      await new Promise<void>((resolve) => {
        releaseExec = resolve;
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const handlers = await startInstance(
      piScope(
        {
          ...POLY_ZOO,
          autodebug: { max_wakes: 3 },
          mode: { poly: { ...POLY_PROFILE, commands: ["debug"] } },
        },
        MODES_RAW,
      ),
      api as any,
      { directory: dir, zdebugExec },
    );
    const debug = api.commands.find((command) => command.name === "debug");
    assert.ok(debug && typeof debug.handler === "function");
    const ctx = { sessionManager: { getSessionId: () => "sess-debug" } };

    const running = (
      debug.handler as (args: string, ctx: unknown) => Promise<void>
    )("调查目标", ctx);
    await started;

    let stopSettled = false;
    const stopped = handlers
      .sessionShutdown({ type: "session_shutdown", reason: "quit" }, ctx)
      .then(() => {
        stopSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(stopSettled, false, "the stop must wait for the command");

    releaseExec?.();
    await running;
    await stopped;
    assert.equal(stopSettled, true);
  });

  it("runs no command after the session stopped", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-command-after-stop");
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
      { directory: dir },
    );
    const go = api.commands.find((command) => command.name === "go");
    assert.ok(go && typeof go.handler === "function");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      SESSION_CTX,
    );
    await handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      SESSION_CTX,
    );
    const appended = api.appendedEntries.length;

    await (go.handler as (args: string, ctx: unknown) => Promise<void>)(
      "",
      SESSION_CTX,
    );

    assert.equal(api.appendedEntries.length, appended);
  });

  it("runs no command without a session id", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-command-no-session");
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any, {
      directory: dir,
    });
    const go = api.commands.find((command) => command.name === "go");
    assert.ok(go && typeof go.handler === "function");

    await (go.handler as (args: string, ctx: unknown) => Promise<void>)("", {});

    assert.equal(api.appendedEntries.length, 0);
  });
});

describe("startPi — null profile fail-closed", () => {
  it("all six handlers no-op with a null profile", async () => {
    const handlers = await startInstance(piScope({}));
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      {
        sessionManager: { getSessionId: () => "sess-null" },
        ui: { notify: () => {}, setWidget: () => {} },
      },
    );
    const prompt = await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      SESSION_CTX,
    );
    assert.ok(prompt);
    assert.equal(prompt.systemPrompt, "base");
    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.deepEqual(resources?.skillPaths, []);
    assert.equal(
      await handlers.toolResult(
        {
          type: "tool_result",
          toolName: "edit",
          toolCallId: "call-1",
          content: [{ type: "text", text: "x" }],
          isError: false,
        },
        SESSION_CTX,
      ),
      undefined,
    );
    const contextResult = await handlers.contextHandler(
      { type: "context", messages: [{ role: "user", content: "hi" }] },
      SESSION_CTX,
    );
    assert.deepEqual(contextResult, {
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(
      await handlers.messageEnd(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "[m3] hi" }],
          },
        },
        SESSION_CTX,
      ),
      undefined,
    );
  });
});

describe("startPi — plugin_init load-time event", () => {
  it("emits plugin_init once at load with agents/skills/limits fields", async () => {
    const logDir = makeTmpDir("zoo-pi-log");
    try {
      initLogger("pi", { logDir });
      await startInstance(piScope(POLY_ZOO, MODES_RAW), undefined);
      const inits = _getBufferForTesting().filter(
        (entry) => entry.event === "plugin_init",
      );
      assert.equal(inits.length, 1, "exactly one plugin_init at load");
      const init = inits[0];
      assert.equal(init.hook, "plugin");
      assert.equal(init.sessionId, "");
      assert.equal(init.level, "info");
      assert.deepEqual(
        init.agents,
        POLY_PROFILE.agents,
        "agents must list the composed agent names",
      );
      assert.deepEqual(
        init.skills,
        POLY_PROFILE.skills,
        "skills must list the composed skill names",
      );
      assert.deepEqual(init.limits, {
        contextWordLimit: 200,
        promptWordLimit: 500,
      });
    } finally {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("null profile → plugin_init with empty agents/skills", async () => {
    const logDir = makeTmpDir("zoo-pi-log");
    try {
      initLogger("pi", { logDir });
      await startInstance(piScope({}));
      const inits = _getBufferForTesting().filter(
        (entry) => entry.event === "plugin_init",
      );
      assert.equal(inits.length, 1);
      assert.deepEqual(inits[0].agents, []);
      assert.deepEqual(inits[0].skills, []);
    } finally {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("buffers plugin_init sessionless; flush into the first pi session's file", async () => {
    const logDir = makeTmpDir("zoo-pi-log");
    try {
      initLogger("pi", { logDir });
      await startInstance(piScope(POLY_ZOO));

      _flushForTesting();
      assert.equal(
        fs.existsSync(join(logDir, "pi.log")),
        false,
        "no host-level pi.log may be created",
      );
      assert.ok(
        _getBufferForTesting().some((e) => e.event === "plugin_init"),
        "plugin_init must remain buffered until a session exists",
      );

      log.info({ hook: "plugin", event: "handler", sessionId: "pi-sess" });
      _flushForTesting();

      const primaryFile = join(logDir, "pi-pi-sess.log");
      assert.ok(
        fs.existsSync(primaryFile),
        "primary pi session file must exist",
      );
      const lines = fs.readFileSync(primaryFile, "utf-8").trimEnd().split("\n");
      const events = lines.map((line) => JSON.parse(line).event);
      assert.ok(
        events.includes("plugin_init"),
        "buffered plugin_init must land in the first pi session's file",
      );
      assert.equal(
        fs.existsSync(join(logDir, "pi.log")),
        false,
        "no host-level pi.log may be created",
      );
    } finally {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {}
    }
  });
});

describe("buildPiSubagentExtension — the child runtime's ZooKeeper", () => {
  it("writes its session identity into the parent runtime's process state", async () => {
    const api = mockApi();
    await buildPiSubagentExtension(piScope(POLY_ZOO, MODES_RAW), {
      agent: "beaver",
      process: piProcess,
    })(api as any);

    await api.handlers.before_agent_start?.(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-inherited" } },
    );

    assert.equal(
      piProcess.sessionAgents.resolve("sess-inherited"),
      "beaver",
      "the child binds into the parent's session registry",
    );
  });

  it("reports the close handle of the wiring it builds", async () => {
    const api = mockApi();

    const handle = await startPiRuntime(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
      {
        entryPath: "/zoo/src/pi.ts",
      },
      piProcess,
    );

    const first = await handle.stop();
    assert.deepEqual(first, { errors: [] });
    assert.deepEqual(await handle.stop(), first);
  });

  it("closes a child runtime whose start fails, without reporting a close", async () => {
    const api = mockApi();
    const failing = {
      ...api,
      registerCommand(): void {
        throw new Error("child write failed");
      },
    };
    const closes: Array<() => Promise<CleanupReport>> = [];
    const factory = buildPiSubagentExtension(piScope(POLY_ZOO, MODES_RAW), {
      agent: "beaver",
      process: piProcess,
      onClose: (close) => closes.push(close),
    });

    await assert.rejects(factory(failing as any), /child write failed/);
    assert.deepEqual(closes, [], "a failed start reports no close handle");
  });

  it("builds the child handlers over the captured config snapshot", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: { ...POLY_PROFILE, tools: ["subagent"] },
      },
    };
    const api = mockApi();
    const closes: Array<() => Promise<CleanupReport>> = [];
    const factory = buildPiSubagentExtension(piScope(zoo, MODES_RAW), {
      agent: "beaver",
      process: piProcess,
      entryPath: "/zoo/src/pi.ts",
      onClose: (close) => closes.push(close),
    });

    await factory(api as any);

    await (api.handlers.before_agent_start as (...args: unknown[]) => unknown)(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-child" } },
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-child"), "beaver");

    assert.equal(typeof api.handlers.before_agent_start, "function");
    assert.equal(typeof api.handlers.context, "function");
    assert.ok(
      api.tools.some((tool: any) => tool.name === "subagent"),
      "the child wires its own subagent driver",
    );
    const inits = _getBufferForTesting().filter(
      (entry) => entry.event === "plugin_init",
    );
    assert.equal(inits.length, 1);
    assert.equal(
      (inits[0].agents as string[]).length,
      POLY_PROFILE.agents.length,
    );
    assert.equal(closes.length, 1);
    assert.deepEqual(await closes[0](), { errors: [] });
  });
});

describe("process scope — one configuration generation per scope", () => {
  function skillNames(
    resources: { skillPaths: string[] } | undefined,
  ): string[] {
    return (resources?.skillPaths ?? []).map(
      (path) => path.split("/").pop() ?? "",
    );
  }

  it("parses the static config once per generation, not per instance", async () => {
    const scope = piScope({ ...POLY_ZOO, ask: "not-a-table" }, MODES_RAW);
    const validWarnings = () =>
      _getBufferForTesting().filter(
        (entry) => entry.event === "ask_config_invalid",
      ).length;

    const parentApi = mockApi();
    await startInstance(scope, parentApi as any);
    assert.equal(validWarnings(), 1, "the generation parses once");

    const childApi = mockApi();
    await buildPiSubagentExtension(scope, {
      agent: "beaver",
      process: piProcess,
    })(childApi as any);
    assert.equal(validWarnings(), 1, "a sub-session must not parse again");
  });

  it("hands the parent's snapshot to its sub-session", async () => {
    const raw = {
      agent: {
        dolphin: {
          mode: "primary",
          permission: { skill: { "*": "deny", grill: "allow" } },
        },
        lynx: {
          mode: "subagent",
          permission: { skill: { "*": "deny", "wiki-query": "allow" } },
        },
      },
    };
    const scope = piScope(POLY_ZOO, raw);
    assert.equal(Object.isFrozen(scope.snapshot.skillPermissions), true);

    const parentApi = mockApi();
    const parent = await startInstance(scope, parentApi as any);
    piProcess.sessionAgents.bind("sess-parent", "dolphin");
    const parentResources = await parent.resourcesDiscover(undefined, {
      sessionManager: { getSessionId: () => "sess-parent" },
    });
    assert.deepEqual(skillNames(parentResources), ["grill"]);

    const childApi = mockApi();
    await buildPiSubagentExtension(scope, {
      agent: "lynx",
      process: piProcess,
    })(childApi as any);
    const childResources = (await (
      childApi.handlers.resources_discover as (...args: unknown[]) => unknown
    )(undefined, SESSION_CTX)) as { skillPaths: string[] } | undefined;
    assert.deepEqual(skillNames(childResources), ["wiki-query"]);
  });

  it("resolves sub-session models from the generation, never agents.json", async () => {
    const zoo = {
      mode: { poly: { ...POLY_PROFILE, tools: ["subagent"], hooks: [] } },
    };
    const resolved: string[] = [];
    const driver: SubagentDriver = {
      async run(request) {
        resolved.push(request.model);
        return { kind: "ok", text: "done" };
      },
    };
    const input = { agent: "beaver", description: "实现任务", prompt: "t" };

    const configuredApi = mockApi();
    await startInstance(
      piScope(zoo, MODES_RAW, { beaver: "Dummy/dummy-small" }),
      configuredApi as any,
      { subagentDriver: driver },
    );
    const configured = configuredApi.tools.find(
      (tool: any) => tool.name === "subagent",
    ) as { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    assert.ok(configured);
    await configured.execute(
      "call-model",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    );
    assert.deepEqual(resolved, ["Dummy/dummy-small"]);

    const emptyScope = piScope(zoo, MODES_RAW, {});
    const closedApi = mockApi();
    await startInstance(emptyScope, closedApi as any, {
      subagentDriver: driver,
    });
    const closed = closedApi.tools.find(
      (tool: any) => tool.name === "subagent",
    ) as { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    assert.ok(closed);
    const refused = (await closed.execute(
      "call-missing-model",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    )) as { content: { text?: string }[] };
    assert.ok(
      refused.content[0]?.text?.includes("未配置子 agent 模型"),
      "a missing entry reports the actionable error",
    );
    assert.deepEqual(resolved, ["Dummy/dummy-small"], "the driver never ran");

    const childApi = mockApi();
    await buildPiSubagentExtension(emptyScope, {
      agent: "beaver",
      process: piProcess,
    })(childApi as any);
    const child = childApi.tools.find(
      (tool: any) => tool.name === "subagent",
    ) as { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
    assert.ok(child, "the child wires its own subagent tool");
    const childRefused = (await child.execute(
      "call-child-model",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    )) as { content: { text?: string }[] };
    assert.ok(
      childRefused.content[0]?.text?.includes("未配置子 agent 模型"),
      "the child reads the parent's model map too",
    );
  });
});
