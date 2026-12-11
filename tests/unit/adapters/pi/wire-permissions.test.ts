import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createPiHandoffTarget } from "../../../../src/adapters/pi/handoff-target.js";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../../src/adapters/pi/process.js";
import { createPiHandoffIdentity } from "../../../../src/adapters/pi/switch-host.js";
import {
  ASK_TOOL_NAME,
  type QuestionChannel,
} from "../../../../src/core/ask.js";
import type { SubagentDriver } from "../../../../src/core/subagent/driver.js";
import { _getBufferForTesting } from "../../../../src/utils/logger.js";
import {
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

const startInstance = (
  scope: Parameters<typeof startPi>[0],
  pi?: unknown,
  overrides?: Parameters<typeof startPi>[2],
) => startPi(scope, pi, overrides, piProcess);

const sidCtx = (id: string) => ({ sessionManager: { getSessionId: () => id } });

const startCtx = (sessionID: string, parentSession?: string) => ({
  sessionManager: {
    getSessionId: () => sessionID,
    getHeader: () => ({ parentSession }),
  },
});

const START = { type: "session_start", reason: "startup" };
const BEFORE_AGENT = { messageType: "user", systemPrompt: "base" } as const;
const SHUTDOWN = { type: "session_shutdown", reason: "quit" };

function recordingApi(initialTools: string[] = []) {
  const api = mockApi();
  api.activeTools.push(...initialTools);
  const writes: string[][] = [];
  const set = api.setActiveTools.bind(api);
  api.setActiveTools = (names: string[]) => {
    writes.push([...names]);
    set(names);
  };
  return { api, writes };
}

const PERM_DENY_RAW = {
  ...MODES_RAW,
  agents: {
    ...MODES_RAW.agents,
    dolphin: { mode: "primary", permissions: { deny: ["websearch"] } },
    beaver: { mode: "primary", permissions: { deny: ["fetch"] } },
  },
};

const TARGET_DENY_RAW = {
  ...MODES_RAW,
  agents: {
    ...MODES_RAW.agents,
    lynx: { mode: "subagent", permissions: { deny: ["shell"] } },
    spider: {
      mode: "subagent",
      permissions: { deny: ["edit", "shell", "subagent", "ask"] },
    },
  },
};

const ASK_RAW = {
  ...MODES_RAW,
  profile: { ...POLY_PROFILE, tools: ["compress", "ask"] },
};

const askCtx = (tui: boolean, sessionID = "sess-ask") =>
  tui
    ? { ...sidCtx(sessionID), mode: "tui", ui: { custom: () => {} } }
    : { ...sidCtx(sessionID), mode: "print" };

describe("startPi — switch replacement claim", () => {
  it("never claims pending target on unrelated reload or plain /new", async () => {
    for (const c of [
      { reason: "reload", sessionID: "sess-other" },
      { reason: "new", sessionID: "sess-plain" },
    ]) {
      piProcess = createPiProcessState();
      const handlers = await startInstance(
        piScope(POLY_RUNTIME, MODES_RAW),
        mockApi() as any,
      );
      piProcess.switchOps.begin("sess-old");
      piProcess.switchOps.stash({ primary: "mola" });
      await handlers.sessionStart(
        { type: "session_start", reason: c.reason },
        startCtx(c.sessionID),
      );
      assert.equal(piProcess.sessionAgents.resolve(c.sessionID), "dolphin");
      assert.equal(
        piProcess.switchOps.claim("sess-new", {
          reason: "new",
          parentSession: "sess-old",
        }),
        "mola",
      );
    }
  });

  it("carries target into a second runtime, binds on claim, and keeps it across reload", async () => {
    const api = mockApi();
    const oldRuntime = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      api as any,
    );
    const mola = oldRuntime.commands.find((c) => c.name === "mola");
    piProcess.sessionAgents.bind("sess-old", "dolphin");
    await (mola?.handler as (a: string, c: unknown) => Promise<void>)("", {
      ...sidCtx("sess-old"),
      ui: { notify: () => {}, setWidget: () => {} },
      newSession: async (opts?: {
        withSession?: (c: unknown) => void | Promise<void>;
      }) => {
        await opts?.withSession?.({
          ui: { setWidget: () => {} },
          ...sidCtx("sess-new"),
        });
        return { cancelled: false };
      },
    });
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), undefined);

    const fresh = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      api as any,
    );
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
    );

    await fresh.sessionStart(
      { type: "session_start", reason: "reload" },
      startCtx("sess-new", undefined),
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-new"), "mola");
  });

  it("leaks nothing to the next session when a switch command fails", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, MODES_RAW),
      api as any,
    );
    const mola = api.commands.find((c) => c.name === "mola");
    piProcess.sessionAgents.bind("sess-switch", "dolphin");
    await (mola?.handler as (a: string, c: unknown) => Promise<void>)("", {
      ...sidCtx("sess-switch"),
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
    );
    await handlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-later", "sess-switch"),
    );
    assert.equal(piProcess.sessionAgents.resolve("sess-later"), "dolphin");
  });
});

describe("startPi — primary tool-deny trim", () => {
  const ALL_TOOLS = ["fetch", "edit", "bash"];

  it("trims beaver denies, keeps dolphin tools, restores on switch back, and is idempotent", async () => {
    const api = mockApi();
    api.activeTools.push(...ALL_TOOLS);
    const handlers = await startInstance(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      api as any,
    );

    await handlers.sessionStart(START, SESSION_CTX);
    assert.deepEqual(api.activeTools, ALL_TOOLS);

    piProcess.sessionAgents.bind("sess-1", "beaver");
    await handlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    assert.deepEqual(api.activeTools, ["edit", "bash"]);
    await handlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    assert.deepEqual(api.activeTools, ["edit", "bash"]);

    piProcess.sessionAgents.bind("sess-1", "dolphin");
    await handlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    assert.deepEqual(api.activeTools, ALL_TOOLS);
  });

  it("trims a subagent runtime and isolates child tool baselines from caller", async () => {
    const subApi = mockApi();
    subApi.activeTools.push("fetch", "edit", "bash", "subagent");
    const { publication: subHandlers } = await startPiRuntime(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      subApi as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await subHandlers.sessionStart(START, SESSION_CTX);
    assert.deepEqual(subApi.activeTools, ["edit", "bash", "subagent"]);

    async function delegate(callerTools: string[], targetTools: string[]) {
      piProcess = createPiProcessState();
      const callerApi = mockApi();
      callerApi.activeTools.push(...callerTools);
      let observed:
        | { caller: string[]; target: string[]; requestKeys: string[] }
        | undefined;
      const driver: SubagentDriver = {
        async run(request) {
          const targetApi = mockApi();
          targetApi.activeTools.push(...targetTools);
          const { publication } = await startPiRuntime(
            piScope(POLY_RUNTIME, TARGET_DENY_RAW),
            targetApi as any,
            undefined,
            createPiProcessState(),
            { kind: "subagent", agent: request.agent },
          );
          await publication.sessionStart(START, SESSION_CTX);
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
          {},
          {
            ...PERM_DENY_RAW,
            profile: { ...POLY_PROFILE, tools: ["subagent"], hooks: [] },
          },
        ),
        callerApi as any,
        { subagentDriver: driver },
      );
      await handlers.sessionStart(START, SESSION_CTX);
      const subagent = callerApi.tools.find(
        (t: any) => t.name === "subagent",
      ) as any;
      await subagent.execute(
        "call-iso",
        { agent: "lynx", description: "调研任务", prompt: "t" },
        undefined,
        undefined,
        SESSION_CTX,
      );
      assert.ok(observed);
      return observed;
    }

    const r1 = await delegate(
      ["edit", "bash", "subagent"],
      ["fetch", "edit", "bash", "subagent"],
    );
    assert.deepEqual(r1.requestKeys, [
      "agent",
      "model",
      "parentSession",
      "prompt",
    ]);
    assert.deepEqual(r1.target, ["fetch", "edit", "subagent"]);
    assert.deepEqual(r1.caller, ["edit", "bash", "subagent"]);

    const r2 = await delegate(
      ["fetch", "edit", "bash", "subagent"],
      ["edit", "bash", "subagent"],
    );
    assert.deepEqual(r2.target, ["edit", "subagent"]);

    const spiderApi = mockApi();
    spiderApi.activeTools.push(
      "read",
      "edit",
      "bash",
      "fetch",
      "subagent",
      "ask",
    );
    const { publication: spiderHandlers } = await startPiRuntime(
      piScope(POLY_RUNTIME, TARGET_DENY_RAW),
      spiderApi as any,
      undefined,
      createPiProcessState(),
      { kind: "subagent", agent: "spider" },
    );
    await spiderHandlers.sessionStart(START, SESSION_CTX);
    assert.deepEqual(spiderApi.activeTools, ["read", "fetch"]);
  });

  it("handles missing or stopped baseline on main and subagent runtimes", async () => {
    const mainApi = mockApi();
    mainApi.activeTools.push("fetch", "edit");
    (mainApi as { getActiveTools?: unknown }).getActiveTools = undefined;
    const mainHandlers = await startInstance(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      mainApi as any,
    );
    piProcess.sessionAgents.bind("sess-1", "beaver");
    await mainHandlers.sessionStart(START, SESSION_CTX);
    assert.deepEqual(mainApi.activeTools, ["fetch", "edit"]);

    const emptyApi = mockApi();
    const emptyHandlers = await startInstance(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      emptyApi as any,
    );
    await emptyHandlers.sessionStart(START, SESSION_CTX);
    assert.deepEqual(emptyApi.activeTools, []);

    const stopApi = mockApi();
    stopApi.activeTools.push(...ALL_TOOLS);
    const stopHandlers = await startInstance(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      stopApi as any,
    );
    await stopHandlers.sessionStart(START, SESSION_CTX);
    assert.deepEqual(stopApi.activeTools, ["edit", "bash"]);
    await stopHandlers.sessionShutdown(SHUTDOWN, SESSION_CTX);
    stopApi.activeTools.push("fetch");
    await stopHandlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    assert.deepEqual(stopApi.activeTools, ["edit", "bash", "fetch"]);

    piProcess = createPiProcessState();
    const { api: subApi, writes } = recordingApi(["fetch", "edit", "bash"]);
    (subApi as { getActiveTools?: unknown }).getActiveTools = undefined;
    const { publication: subHandlers } = await startPiRuntime(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      subApi as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await subHandlers.sessionStart(START, SESSION_CTX);
    await subHandlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    await subHandlers.sessionTree(undefined, SESSION_CTX);
    assert.deepEqual(subApi.activeTools, []);
    assert.equal(writes.length, 1);
    const baseWarnings = () =>
      _getBufferForTesting().filter(
        (e) => e.hook === "permissions" && e.event === "baseline_unavailable",
      );
    assert.equal(baseWarnings().length, 1);

    (subApi as { getActiveTools?: unknown }).getActiveTools = () => ALL_TOOLS;
    await subHandlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    assert.deepEqual(subApi.activeTools, ["edit", "bash"]);
    assert.equal(baseWarnings().length, 1);
  });

  it("retries subagent baseline clear on throw and trims /go handoff denies", async () => {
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
    const { publication: subHandlers } = await startPiRuntime(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      api as any,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    await assert.rejects(
      subHandlers.sessionStart(START, SESSION_CTX),
      /host refused the write/,
    );
    fail = false;
    await subHandlers.beforeAgentStart(BEFORE_AGENT, SESSION_CTX);
    assert.equal(writes.length, 2);
    assert.deepEqual(api.activeTools, []);

    piProcess = createPiProcessState();
    const goApi = mockApi();
    goApi.activeTools.push(...ALL_TOOLS);
    const goHandlers = await startInstance(
      piScope(POLY_RUNTIME, PERM_DENY_RAW),
      goApi as any,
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
    await goHandlers.sessionStart(
      { type: "session_start", reason: "new" },
      startCtx("sess-1", "sess-go"),
    );
    assert.deepEqual(goApi.activeTools, ["edit", "bash"]);
  });
});

describe("startPi — ask tool visibility", () => {
  it("registers ask inactive and toggles it cleanly across events without redundant writes", async () => {
    const { api, writes } = recordingApi(["bash", "edit"]);
    const handlers = await startInstance(piScope({}, ASK_RAW), api as any);
    const ask = api.tools.find((t: any) => t.name === "ask") as any;
    const compress = api.tools.find((t: any) => t.name === "compress") as any;
    assert.equal(ask.defaultActive, false);
    assert.equal(compress.defaultActive, undefined);

    await handlers.sessionStart(START, askCtx(true));
    await handlers.sessionTree(undefined, askCtx(true));
    await handlers.beforeAgentStart(BEFORE_AGENT, askCtx(true));
    assert.equal(writes.length, 1);
    assert.deepEqual(api.activeTools, ["bash", "edit", "ask"]);

    await handlers.sessionTree(undefined, askCtx(false));
    assert.deepEqual(api.activeTools, ["bash", "edit"]);

    await handlers.beforeAgentStart(BEFORE_AGENT, askCtx(true));
    assert.deepEqual(writes, [
      ["bash", "edit", "ask"],
      ["bash", "edit"],
      ["bash", "edit", "ask"],
    ]);
  });

  it("respects primary fetch/ask denies and injected question channel provider", async () => {
    const fetchDeny = recordingApi(["fetch", "bash", "ask"]);
    const fetchHandlers = await startInstance(
      piScope(
        {},
        {
          ...ASK_RAW,
          agents: {
            ...MODES_RAW.agents,
            dolphin: { mode: "primary", permissions: { deny: ["fetch"] } },
          },
        },
      ),
      fetchDeny.api as any,
    );
    await fetchHandlers.sessionStart(START, askCtx(true));
    assert.deepEqual(fetchDeny.api.activeTools, ["bash", "ask"]);

    const askDeny = recordingApi(["bash", "edit", "ask"]);
    const askDenyHandlers = await startInstance(
      piScope(
        {},
        {
          ...ASK_RAW,
          agents: {
            ...MODES_RAW.agents,
            dolphin: { mode: "primary", permissions: { deny: ["ask"] } },
          },
        },
      ),
      askDeny.api as any,
    );
    await askDenyHandlers.sessionStart(START, askCtx(true));
    assert.deepEqual(askDeny.api.activeTools, ["bash", "edit"]);
    for (const w of askDeny.writes) assert.ok(!w.includes("ask"));

    const injected = recordingApi(["bash"]);
    const asked: string[][] = [];
    const channel: QuestionChannel = {
      ask: async (request) => {
        asked.push(request.questions.map((q) => q.question));
        return request.questions.map(() => ({ status: "declined" as const }));
      },
    };
    const injHandlers = await startInstance(
      piScope({}, ASK_RAW),
      injected.api as any,
      {
        askQuestionChannel: (hostCtx) =>
          (hostCtx as { remoteAsk?: boolean }).remoteAsk === true
            ? channel
            : undefined,
      },
    );
    const ctx = { ...sidCtx("sess-ask"), remoteAsk: true };
    await injHandlers.sessionStart(START, ctx);
    assert.deepEqual(injected.api.activeTools, ["bash", ASK_TOOL_NAME]);
    const ask = injected.api.tools.find(
      (t: any) => t.name === ASK_TOOL_NAME,
    ) as any;
    await ask.execute(
      "call-remote",
      { questions: [{ question: "Remote?" }] },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(asked, [["Remote?"]]);
  });

  it("handles missing baseline, unresolved primary, and missing getActiveTools", async () => {
    const noBaseline = recordingApi([]);
    const nbHandlers = await startInstance(
      piScope({}, ASK_RAW),
      noBaseline.api as any,
    );
    await nbHandlers.sessionStart(START, askCtx(true));
    assert.deepEqual(noBaseline.writes, [[ASK_TOOL_NAME]]);
    noBaseline.api.activeTools.length = 0;
    noBaseline.api.activeTools.push("bash", ASK_TOOL_NAME);
    await nbHandlers.beforeAgentStart(BEFORE_AGENT, askCtx(false));
    assert.deepEqual(noBaseline.api.activeTools, ["bash"]);

    const noPrimary = recordingApi(["bash", ASK_TOOL_NAME]);
    const npHandlers = await startInstance(
      piScope({}, { mode: ASK_RAW.mode, profile: ASK_RAW.profile }),
      noPrimary.api as any,
    );
    await npHandlers.sessionStart(START, askCtx(true));
    assert.deepEqual(noPrimary.api.activeTools, ["bash"]);

    const noGetter = recordingApi(["bash", "edit"]);
    const ngHandlers = await startInstance(
      piScope({}, ASK_RAW),
      noGetter.api as any,
    );
    await ngHandlers.sessionStart(START, askCtx(true));
    (noGetter.api as any).getActiveTools = undefined;
    await ngHandlers.beforeAgentStart(BEFORE_AGENT, askCtx(false));
    assert.deepEqual(noGetter.writes, [
      ["bash", "edit", ASK_TOOL_NAME],
      ["bash", "edit"],
    ]);
  });
});
