import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../../src/adapters/pi/process.js";
import { buildPiSubagentExtension } from "../../../../src/adapters/pi/publisher.js";
import { buildPiCommandRegistrationPlan } from "../../../../src/adapters/pi/registration.js";
import {
  buildPiResolveAgent,
  loadPiHtmlConverter,
} from "../../../../src/adapters/pi/wire.js";
import type { CleanupReport } from "../../../../src/core/lifecycle/index.js";
import type { SwitchHost } from "../../../../src/core/ports/switch.js";
import type { SubagentDriver } from "../../../../src/core/subagent/driver.js";
import type { RunRegistry } from "../../../../src/core/subagent/registry.js";
import { createTodoStore } from "../../../../src/core/todo/store.js";
import { _getBufferForTesting } from "../../../../src/utils/logger.js";
import { callFor, permitFor } from "../../../testkits/context-runtime.js";
import {
  composePi,
  fakePiToolHost,
  MODES_RAW,
  mockApi,
  POLY_PROFILE,
  POLY_RUNTIME,
  piScope,
  resetPiTestState,
  SESSION_CTX,
  startPi,
  startPiRuntime,
} from "../../../testkits/pi-wiring.js";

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

describe("composePi — profile-driven selection", () => {
  it("poly full profile composes 7 agents, 11 skills, hooks, and commands", async () => {
    const { composed, profile } = await compose(
      piScope(POLY_RUNTIME, MODES_RAW),
      undefined,
    );
    assert.equal(profile?.name, "poly");
    assert.equal(composed.agents.length, 7);
    assert.equal(composed.skills.length, 11);
    const dolphin = composed.agents.find((a) => a.name === "dolphin");
    assert.ok(dolphin?.prompt.startsWith("<Role>"));
    assert.ok(dolphin?.prompt.includes("持续维护一个交付闭环"));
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
    assert.equal(typeof composed.gate, "function");
    assert.deepEqual(Object.keys(composed.tools).sort(), []);
    assert.deepEqual(Object.keys(composed.commands).sort(), ["go"]);
  });

  it("handles subset, invalid, empty, absent, and missing-mode profiles", async () => {
    const cases: Array<{
      name: string;
      runtime: Record<string, unknown>;
      raw?: Record<string, unknown>;
      profileName: string | null;
      agents: string[];
      skills: number;
      invalid?: unknown;
    }> = [
      {
        name: "agents=[dolphin]",
        runtime: POLY_RUNTIME,
        raw: {
          ...MODES_RAW,
          profile: { ...POLY_PROFILE, agents: ["dolphin"], skills: [] },
        },
        profileName: "poly",
        agents: ["dolphin"],
        skills: 0,
      },
      {
        name: "agents=[mola] without orchestrator",
        runtime: POLY_RUNTIME,
        raw: {
          ...MODES_RAW,
          profile: { ...POLY_PROFILE, agents: ["mola"] },
        },
        profileName: "poly",
        agents: [],
        skills: 0,
        invalid: {
          orchestrator: "dolphin",
          cause: "not-enabled",
          primaries: ["mola"],
        },
      },
      {
        name: "empty agents/skills",
        runtime: {},
        raw: {
          ...MODES_RAW,
          profile: { ...POLY_PROFILE, agents: [], skills: [] },
        },
        profileName: "poly",
        agents: [],
        skills: 0,
      },
      {
        name: "absent profile",
        runtime: {},
        profileName: null,
        agents: [],
        skills: 0,
      },
      {
        name: "missing mode",
        runtime: {},
        raw: {
          agents: MODES_RAW.agents,
          profile: POLY_PROFILE,
        },
        profileName: null,
        agents: [],
        skills: 0,
      },
    ];

    for (const c of cases) {
      const { composed, profile } = await compose(
        piScope(c.runtime, c.raw),
        undefined,
      );
      assert.equal(profile?.name ?? null, c.profileName, c.name);
      assert.deepEqual(
        composed.agents.map((a) => a.name),
        c.agents,
        c.name,
      );
      assert.equal(composed.skills.length, c.skills, c.name);
      if (c.invalid !== undefined) {
        assert.deepEqual(composed.report.invalid, c.invalid, c.name);
      }
    }
  });

  it("flags only the replacing commands for control admission", async () => {
    const switchHost: SwitchHost = {
      getPrimary: () => undefined,
      switchPrimary: async () => ({ removed: [] }),
    };
    const { composed } = await compose(
      piScope(
        {
          ...POLY_RUNTIME,
          autodebug: { max_wakes: 3 },
        },
        {
          ...MODES_RAW,
          profile: { ...POLY_PROFILE, commands: ["go", "switch", "debug"] },
        },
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

  it("retains compress-usage and auto-debug skills when companions and capabilities are present and skips otherwise", async () => {
    const skillsProfile = {
      ...POLY_PROFILE,
      skills: ["auto-debug", "compress-usage", "git-commit"],
      hooks: [...POLY_PROFILE.hooks, "auto-debug"],
    };
    const full = await compose(
      piScope(
        { ...POLY_RUNTIME, autodebug: { max_wakes: 3 } },
        { ...MODES_RAW, profile: skillsProfile },
      ),
      { toolHost: fakePiToolHost() },
    );
    assert.deepEqual(
      full.composed.skills.map((s) => s.name),
      ["auto-debug", "compress-usage", "git-commit"],
    );

    const withoutCompanions = await compose(
      piScope(
        { ...POLY_RUNTIME, autodebug: { max_wakes: 3 } },
        {
          ...MODES_RAW,
          profile: {
            ...skillsProfile,
            hooks: POLY_PROFILE.hooks,
            tools: ["compress"],
          },
        },
      ),
      { toolHost: fakePiToolHost() },
    );
    assert.deepEqual(
      withoutCompanions.composed.skills.map((s) => s.name),
      ["git-commit"],
    );

    const limited = await compose(
      piScope(
        { ...POLY_RUNTIME, context: undefined },
        { ...MODES_RAW, profile: skillsProfile },
      ),
    );
    assert.deepEqual(
      limited.composed.skills.map((s) => s.name),
      ["git-commit"],
    );
  });

  it("wires the todo tool from todoStore and skips it without todoStore", async () => {
    const todoRaw = {
      ...MODES_RAW,
      profile: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
    };
    const store = createTodoStore(async () => []);
    const full = await compose(piScope(POLY_RUNTIME, todoRaw), {
      toolHost: fakePiToolHost(),
      todoStore: store,
    });
    assert.deepEqual(Object.keys(full.composed.tools).sort(), [
      "compress",
      "decompress",
      "todo",
    ]);
    await full.composed.tools.todo?.execute(
      { op: "init", tasks: ["Injected"] },
      callFor("sess-compose", { permit: permitFor("sess-compose") }),
    );
    const phases = await store.get("sess-compose");
    assert.equal(phases[0]?.tasks[0]?.content, "Injected");

    const storeOnly = await compose(piScope(POLY_RUNTIME, todoRaw), {
      todoStore: createTodoStore(async () => []),
    });
    assert.deepEqual(Object.keys(storeOnly.composed.tools), ["todo"]);

    const hostOnly = await compose(piScope(POLY_RUNTIME, todoRaw), {
      toolHost: fakePiToolHost(),
    });
    assert.equal(hostOnly.composed.tools.todo, undefined);

    const noPorts = await compose(piScope(POLY_RUNTIME, todoRaw), undefined);
    assert.deepEqual(Object.keys(noPorts.composed.tools), []);
  });
});

describe("buildPiResolveAgent — session identity resolution", () => {
  const ORCHESTRATOR = "dolphin";
  const mainSources = () => ({
    sessionAgents: piProcess.sessionAgents,
    runs: piProcess.runs,
    orchestrator: () => ORCHESTRATOR,
  });

  it("resolves and memoizes child runs, isolates processes, and falls back to orchestrator", () => {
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
    const resolve = buildPiResolveAgent({ ...mainSources(), runs });

    assert.equal(piProcess.sessionAgents.resolve("child-beaver"), undefined);
    assert.equal(resolve("child-beaver"), "beaver");
    assert.equal(piProcess.sessionAgents.resolve("child-beaver"), "beaver");
    assert.equal(resolve("child-beaver"), "beaver");
    assert.equal(lookups, 1);

    const other = createPiProcessState();
    const theirs = buildPiResolveAgent({
      sessionAgents: other.sessionAgents,
      runs: other.runs,
      orchestrator: () => ORCHESTRATOR,
    });
    assert.equal(other.sessionAgents.resolve("child-beaver"), undefined);
    assert.equal(theirs("child-beaver"), ORCHESTRATOR);

    assert.equal(resolve("root-ses"), ORCHESTRATOR);
    assert.equal(piProcess.sessionAgents.resolve("root-ses"), ORCHESTRATOR);
  });

  it("isolates concurrent fixedAgent sub-session runtimes", async () => {
    const beaver = buildPiResolveAgent({
      ...mainSources(),
      fixedAgent: "beaver",
    });
    const lynx = buildPiResolveAgent({ ...mainSources(), fixedAgent: "lynx" });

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
  });

  it("ignores pending switch slots, honors bindings, and fails closed without sources", () => {
    piProcess.switchOps.begin("sess-old");
    piProcess.switchOps.stash({ primary: "mola" });
    const resolve = buildPiResolveAgent(mainSources());

    assert.equal(resolve("sess-unrelated"), ORCHESTRATOR);
    assert.equal(
      piProcess.switchOps.claim("sess-new", {
        reason: "new",
        parentSession: "sess-old",
      }),
      "mola",
    );
    piProcess.sessionAgents.bind("sess-new", "mola");
    assert.equal(resolve("sess-new"), "mola");

    piProcess.sessionAgents.bind("bound-ses", "mola");
    const fixedResolve = buildPiResolveAgent({
      ...mainSources(),
      fixedAgent: "beaver",
    });
    assert.equal(fixedResolve("bound-ses"), "mola");

    const closed = buildPiResolveAgent({
      sessionAgents: piProcess.sessionAgents,
      runs: piProcess.runs,
      orchestrator: () => undefined,
    });
    assert.equal(closed("any-session"), undefined);
    assert.equal(piProcess.sessionAgents.resolve("any-session"), undefined);
  });
});

describe("composePi — fetch converter & session agent resolution", () => {
  const FETCH_RAW = {
    ...MODES_RAW,
    profile: { ...POLY_PROFILE, tools: ["fetch"] },
  };
  const converter = (html: string) => html;
  const truncate = (content: string) => ({
    content,
    truncated: false,
    totalLines: 1,
    totalBytes: content.length,
    outputLines: 1,
  });

  const converterWarnings = () =>
    _getBufferForTesting()
      .filter(
        (e) => e.hook === "fetch-tool" && e.event === "converter_unavailable",
      )
      .map((e) => e.level);

  it("selects or skips fetch based on converter loader and profile presence", async () => {
    const ok = await compose(piScope(POLY_RUNTIME, FETCH_RAW), {
      loadHtmlConverter: () => converter,
      truncateHead: truncate,
    });
    assert.deepEqual(Object.keys(ok.composed.tools), ["fetch"]);
    assert.ok(ok.composed.report.selected.includes("fetch"));

    const missing = await compose(piScope(POLY_RUNTIME, FETCH_RAW), {
      loadHtmlConverter: () => null,
      truncateHead: truncate,
    });
    assert.deepEqual(missing.composed.tools, {});
    assert.deepEqual(
      missing.composed.report.skipped.filter((s) => s.name === "fetch"),
      [{ name: "fetch", missing: ["htmlConverter"] }],
    );

    const noLoader = await compose(piScope(POLY_RUNTIME, FETCH_RAW), {
      truncateHead: truncate,
    });
    assert.deepEqual(noLoader.composed.tools, {});

    const noFetchConfig = await compose(
      piScope(
        {
          ...POLY_RUNTIME,
          fetch: undefined,
        },
        FETCH_RAW,
      ),
      {
        loadHtmlConverter: () => converter,
        truncateHead: truncate,
      },
    );
    assert.deepEqual(noFetchConfig.composed.tools, {});
    assert.deepEqual(
      noFetchConfig.composed.report.skipped.filter((s) => s.name === "fetch"),
      [{ name: "fetch", missing: ["fetchConfig"] }],
    );

    let probes = 0;
    const noProfile = await compose(piScope({}, { agents: MODES_RAW.agents }), {
      loadHtmlConverter: () => {
        probes += 1;
        return converter;
      },
      truncateHead: truncate,
    });
    assert.equal(noProfile.profile, null);
    assert.equal(probes, 0);
  });

  it("loadPiHtmlConverter passes converter through or warns converter_unavailable once", async () => {
    assert.equal(
      loadPiHtmlConverter(() => converter),
      converter,
    );
    assert.equal(converterWarnings().length, 0);

    const probe = () => loadPiHtmlConverter(() => null);
    assert.equal(probe(), null);
    assert.deepEqual(converterWarnings(), ["warn"]);

    const { composed } = await compose(piScope(POLY_RUNTIME, FETCH_RAW), {
      loadHtmlConverter: probe,
      truncateHead: truncate,
    });
    assert.deepEqual(converterWarnings(), ["warn", "warn"]);
    assert.deepEqual(composed.tools, {});
  });

  it("resolves orchestrator, post-composition bindings, missing orchestrator, and fixedAgent", async () => {
    const { resolveAgent } = await compose(
      piScope(POLY_RUNTIME, MODES_RAW),
      undefined,
    );
    assert.equal(resolveAgent("sess-main"), "dolphin");
    piProcess.sessionAgents.bind("sess-main", "mola");
    assert.equal(resolveAgent("sess-main"), "mola");

    const reordered = await compose(
      piScope(POLY_RUNTIME, {
        ...MODES_RAW,
        profile: { ...POLY_PROFILE, agents: ["mola", "dolphin"] },
      }),
      undefined,
    );
    assert.equal(reordered.resolveAgent("sess-ordered"), "dolphin");

    const invalid = await compose(
      piScope(POLY_RUNTIME, {
        ...MODES_RAW,
        profile: { ...POLY_PROFILE, agents: ["beaver", "lynx"] },
      }),
      undefined,
    );
    assert.equal(invalid.resolveAgent("sess-missing"), undefined);
    assert.equal(piProcess.sessionAgents.resolve("sess-missing"), undefined);

    const sub = await compose(piScope(POLY_RUNTIME, MODES_RAW), {
      fixedAgent: "beaver",
    });
    assert.equal(sub.resolveAgent("sess-child"), "beaver");
  });
});

describe("buildPiSubagentExtension & process scope", () => {
  it("writes child identity into parent process state and exposes idempotent stop", async () => {
    const api = mockApi();
    await buildPiSubagentExtension(piScope(POLY_RUNTIME, MODES_RAW), {
      agent: "beaver",
      process: piProcess,
    })(api as any);

    await api.handlers.before_agent_start?.(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-inherited" } },
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-inherited"), "beaver");

    const handle = await startPiRuntime(
      piScope(POLY_RUNTIME, MODES_RAW),
      mockApi() as any,
      { entryPath: "/zoo/src/pi.ts" },
      piProcess,
    );
    const first = await handle.stop();
    assert.deepEqual(first, { errors: [] });
    assert.deepEqual(await handle.stop(), first);
  });

  it("closes a failing child start without reporting onClose, and wires child tools over snapshot", async () => {
    const failing = {
      ...mockApi(),
      registerCommand(): void {
        throw new Error("child write failed");
      },
    };
    const rejectedCloses: Array<() => Promise<CleanupReport>> = [];
    await assert.rejects(
      buildPiSubagentExtension(piScope(POLY_RUNTIME, MODES_RAW), {
        agent: "beaver",
        process: piProcess,
        onClose: (close) => rejectedCloses.push(close),
      })(failing as any),
      /child write failed/,
    );
    assert.deepEqual(rejectedCloses, []);

    const raw = {
      ...MODES_RAW,
      profile: { ...POLY_PROFILE, tools: ["subagent"] },
    };
    const api = mockApi();
    const closes: Array<() => Promise<CleanupReport>> = [];
    await buildPiSubagentExtension(piScope(POLY_RUNTIME, raw), {
      agent: "beaver",
      process: piProcess,
      entryPath: "/zoo/src/pi.ts",
      onClose: (close) => closes.push(close),
    })(api as any);

    await (api.handlers.before_agent_start as (...args: unknown[]) => unknown)(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-child" } },
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-child"), "beaver");
    assert.equal(typeof api.handlers.context, "function");
    assert.ok(api.tools.some((tool: any) => tool.name === "subagent"));
    assert.equal(closes.length, 1);
    assert.deepEqual(await closes[0](), { errors: [] });
  });

  it("parses config once per scope and passes frozen skills and models to sub-sessions", async () => {
    const invalidScope = piScope(
      { ...POLY_RUNTIME, ask: "not-a-table" },
      MODES_RAW,
    );
    const askWarnings = () =>
      _getBufferForTesting().filter((e) => e.event === "ask_config_invalid")
        .length;

    await startPi(invalidScope, mockApi() as any, undefined, piProcess);
    assert.equal(askWarnings(), 1);
    await buildPiSubagentExtension(invalidScope, {
      agent: "beaver",
      process: piProcess,
    })(mockApi() as any);
    assert.equal(askWarnings(), 1);

    const skillRaw = {
      mode: "poly",
      profile: POLY_PROFILE,
      agents: {
        dolphin: {
          mode: "primary",
          permissions: { skills: { "*": "deny", grill: "allow" } },
        },
        lynx: {
          mode: "subagent",
          permissions: { skills: { "*": "deny", "wiki-query": "allow" } },
        },
      },
    };
    const skillScope = piScope(POLY_RUNTIME, skillRaw);
    assert.equal(Object.isFrozen(skillScope.snapshot.skillPermissions), true);

    const parent = await startPi(
      skillScope,
      mockApi() as any,
      undefined,
      piProcess,
    );
    piProcess.sessionAgents.bind("sess-parent", "dolphin");
    const skillNames = (res: { skillPaths: string[] } | undefined) =>
      (res?.skillPaths ?? []).map((p) => p.split("/").pop() ?? "");

    assert.deepEqual(
      skillNames(
        await parent.resourcesDiscover(undefined, {
          sessionManager: { getSessionId: () => "sess-parent" },
        }),
      ),
      ["grill"],
    );

    const childApi = mockApi();
    await buildPiSubagentExtension(skillScope, {
      agent: "lynx",
      process: piProcess,
    })(childApi as any);
    const childResources = (await (
      childApi.handlers.resources_discover as (...args: unknown[]) => unknown
    )(undefined, SESSION_CTX)) as { skillPaths: string[] } | undefined;
    assert.deepEqual(skillNames(childResources), ["wiki-query"]);

    const subRaw = {
      ...MODES_RAW,
      profile: { ...POLY_PROFILE, tools: ["subagent"], hooks: [] },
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
    await startPi(
      piScope({}, subRaw, { beaver: "Dummy/dummy-small" }),
      configuredApi as any,
      { subagentDriver: driver },
      piProcess,
    );
    const configured = configuredApi.tools.find(
      (t: any) => t.name === "subagent",
    ) as { execute: (...args: unknown[]) => Promise<unknown> };
    await configured.execute(
      "call-model",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    );
    assert.deepEqual(resolved, ["Dummy/dummy-small"]);

    const emptyScope = piScope({}, subRaw, {});
    const closedApi = mockApi();
    await startPi(
      emptyScope,
      closedApi as any,
      { subagentDriver: driver },
      piProcess,
    );
    const closed = closedApi.tools.find((t: any) => t.name === "subagent") as {
      execute: (...args: unknown[]) => Promise<unknown>;
    };
    const refused = (await closed.execute(
      "call-missing-model",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    )) as { content: { text?: string }[] };
    assert.ok(refused.content[0]?.text?.includes("未配置子 agent 模型"));
    assert.deepEqual(resolved, ["Dummy/dummy-small"]);

    const childModelApi = mockApi();
    await buildPiSubagentExtension(emptyScope, {
      agent: "beaver",
      process: piProcess,
    })(childModelApi as any);
    const childTool = childModelApi.tools.find(
      (t: any) => t.name === "subagent",
    ) as { execute: (...args: unknown[]) => Promise<unknown> };
    const childRefused = (await childTool.execute(
      "call-child-model",
      input,
      undefined,
      undefined,
      SESSION_CTX,
    )) as { content: { text?: string }[] };
    assert.ok(childRefused.content[0]?.text?.includes("未配置子 agent 模型"));
  });
});
