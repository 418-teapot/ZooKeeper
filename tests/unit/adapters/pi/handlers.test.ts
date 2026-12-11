import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  createPiEventHandlers,
  type PiEventHandlerDeps,
} from "../../../../src/adapters/pi/handlers.js";
import { createPiLifecycleWiring } from "../../../../src/adapters/pi/lifecycle-wiring.js";
import {
  createPiProcessState,
  type PiProcessState,
} from "../../../../src/adapters/pi/process.js";
import { piSettleStateService } from "../../../../src/adapters/pi/services.js";
import {
  createPiSessionContexts,
  type PiSessionContexts,
} from "../../../../src/adapters/pi/session-contexts.js";
import type { PiHistoryEntry } from "../../../../src/adapters/pi/subagent-scan.js";
import { BEAVER_PROMPT } from "../../../../src/agents/beaver.js";
import type { ComposedResult } from "../../../../src/core/compose.js";
import { createContextRuntime } from "../../../../src/core/context/runtime.js";
import {
  defineSessionService,
  type WorkPermit,
} from "../../../../src/core/lifecycle/index.js";
import {
  DIRECT_WORK_NUDGE,
  JSON_ERROR_REMINDER_MARKER,
  VERIFY_REMINDER,
} from "../../../../src/core/prompts.js";
import { createSessionResourceCatalog } from "../../../../src/core/session/resources.js";
import {
  _getBufferForTesting,
  initLogger,
  log,
} from "../../../../src/utils/logger.js";
import {
  composePi,
  joinedText,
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
} from "../../../testkits/pi-wiring.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

let piProcess: PiProcessState = createPiProcessState();

beforeEach(() => {
  piProcess = createPiProcessState();
});

afterEach(resetPiTestState);

const SESSION_ID = "sess-1";

function startInstance(
  scope: Parameters<typeof startPi>[0],
  pi?: unknown,
  overrides?: Parameters<typeof startPi>[2],
): ReturnType<typeof startPi> {
  return startPi(scope, pi, overrides, piProcess);
}

function bindAgent(sessionID: string, name: string): void {
  piProcess.sessionAgents.bind(sessionID, name);
}

initTheme();

describe("session_tree — todo cache invalidation", () => {
  const TODO_ZOO = {
    ...POLY_ZOO,
    mode: {
      poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
    },
  };

  function scanCtx(sessionId: string) {
    const scans: { count: number } = { count: 0 };
    const ctx = {
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => {
          scans.count += 1;
          return [];
        },
      },
    };
    return { ctx, scans };
  }

  it("the todo tool registers with its pi card renderers", async () => {
    const api = mockApi();
    await startInstance(piScope(TODO_ZOO, MODES_RAW), api as any);
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    assert.ok(todo, "the todo tool must register when the profile lists it");
    assert.equal(typeof todo.renderCall, "function");
    assert.equal(typeof todo.renderResult, "function");
  });

  it("the tool restores once per cache miss and session_tree forces a re-scan", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    assert.ok(todo, "the todo tool must register when the profile lists it");

    const { ctx, scans } = scanCtx("sess-tree");
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );

    await todo.execute("call-1", { op: "view" }, undefined, undefined, ctx);
    assert.equal(scans.count, 1, "a cache miss scans the transcript once");
    await todo.execute("call-2", { op: "view" }, undefined, undefined, ctx);
    assert.equal(scans.count, 1, "a cached read must not re-scan");

    await handlers.sessionTree(undefined, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
      scans.count,
      2,
      "tree navigation must re-scan for the restored view",
    );
    await todo.execute("call-3", { op: "view" }, undefined, undefined, ctx);
    assert.equal(
      scans.count,
      2,
      "the eager refresh already repopulated the cache",
    );
  });

  it("is a no-op without a session id in the event context", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    await assert.doesNotReject(handlers.sessionTree());
    await assert.doesNotReject(handlers.sessionTree(undefined, {}));
    await assert.doesNotReject(
      handlers.sessionTree(undefined, {
        sessionManager: { getSessionId: () => "" },
      }),
    );
  });

  it("piApi absent → no store owned → the handler is a no-op", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    await assert.doesNotReject(handlers.sessionTree());
    await assert.doesNotReject(
      handlers.sessionTree(undefined, {
        sessionManager: { getSessionId: () => "sess-tree" },
      }),
    );
  });
});

describe("todo view — widget cache refresh triggers", () => {
  const TODO_ZOO = {
    ...POLY_ZOO,
    mode: {
      poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
    },
  };

  async function flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  function todoWidgetCtx(sessionId: string) {
    const calls: Array<[string, unknown]> = [];
    const ctx = {
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        notify: () => {},
        setWidget: (key: string, content: unknown) =>
          calls.push([key, content]),
      },
    };
    return { calls, ctx };
  }

  it("a successful todo tool_result refreshes the widget's todo cache", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    const { calls, ctx } = todoWidgetCtx("sess-todo-widget");
    await handlers.sessionStart({ type: "session_start" }, ctx);
    await flush();

    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    await todo.execute(
      "call-1",
      { op: "init", tasks: ["Wire widget"] },
      undefined,
      undefined,
      ctx,
    );

    const before = renderZooWidget(calls);
    try {
      assert.ok(!before.lines.join("\n").includes("Wire widget"));
    } finally {
      before.dispose();
    }

    await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "todo",
        toolCallId: "call-1",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      ctx,
    );
    await flush();

    const after = renderZooWidget(calls);
    try {
      assert.ok(after.lines.join("\n").includes("Wire widget"));
    } finally {
      after.dispose();
    }
  });

  it("ignores other tool names and error results", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    const { calls, ctx } = todoWidgetCtx("sess-todo-ignore");
    await handlers.sessionStart({ type: "session_start" }, ctx);
    await flush();
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    await todo.execute(
      "call-1",
      { op: "init", tasks: ["Hidden task"] },
      undefined,
      undefined,
      ctx,
    );

    await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "call-2",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      ctx,
    );
    await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "todo",
        toolCallId: "call-3",
        content: [{ type: "text", text: "boom" }],
        isError: true,
      },
      ctx,
    );
    await flush();

    const { lines, dispose } = renderZooWidget(calls);
    try {
      assert.ok(!lines.join("\n").includes("Hidden task"));
    } finally {
      dispose();
    }
  });

  it("session_tree re-fetches the todo cache for the widget", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    const scans = { count: 0 };
    const ctx = {
      sessionManager: {
        getSessionId: () => "sess-tree-widget",
        getBranch: () => {
          scans.count += 1;
          return [];
        },
      },
      ui: { notify: () => {}, setWidget: () => {} },
    };
    await handlers.sessionStart({ type: "session_start" }, ctx);
    await flush();
    const afterStart = scans.count;

    await handlers.sessionTree(undefined, ctx);
    await flush();
    assert.equal(
      scans.count,
      afterStart + 1,
      "tree navigation must re-read the store for the widget",
    );
  });

  it("keeps each session's widget and todo column on that session", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    bindAgent("sess-widget-a", "dolphin");
    bindAgent("sess-widget-b", "dolphin");
    const a = todoWidgetCtx("sess-widget-a");
    const b = todoWidgetCtx("sess-widget-b");
    await handlers.sessionStart({ type: "session_start" }, a.ctx);
    await handlers.sessionStart({ type: "session_start" }, b.ctx);
    await flush();
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    await todo.execute(
      "call-a",
      { op: "init", tasks: ["Plan A"] },
      undefined,
      undefined,
      a.ctx,
    );
    await todo.execute(
      "call-b",
      { op: "init", tasks: ["Plan B"] },
      undefined,
      undefined,
      b.ctx,
    );

    await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "todo",
        toolCallId: "call-a",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      a.ctx,
    );
    await flush();

    const renderedA = renderZooWidget(a.calls);
    const renderedB = renderZooWidget(b.calls);
    try {
      const linesA = renderedA.lines.join("\n");
      const linesB = renderedB.lines.join("\n");
      assert.ok(linesA.includes("Plan A"), linesA);
      assert.ok(!linesA.includes("Plan B"), "A never shows B's plan");
      assert.ok(
        !linesB.includes("Plan A"),
        "B's widget must not render A's todo column",
      );
    } finally {
      renderedA.dispose();
      renderedB.dispose();
    }

    await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "todo",
        toolCallId: "call-b",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      b.ctx,
    );
    await flush();
    const afterB = renderZooWidget(b.calls);
    try {
      assert.ok(afterB.lines.join("\n").includes("Plan B"));
    } finally {
      afterB.dispose();
    }
  });

  it("no store → the three triggers stay harmless", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    await assert.doesNotReject(handlers.sessionTree());
    await assert.doesNotReject(() =>
      handlers.sessionStart(undefined, undefined),
    );
    await assert.doesNotReject(() =>
      handlers.toolResult(
        {
          type: "tool_result",
          toolName: "todo",
          toolCallId: "call-1",
          content: [],
          isError: false,
        },
        {},
      ),
    );
  });
});

describe("startPi — prompt injection + skill discovery", () => {
  it("poly full → default primary prompt prepended, all 11 skill dirs discovered", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = await handlers.beforeAgentStart(
      {
        messageType: "user",
        systemPrompt: "base",
      },
      SESSION_CTX,
    );
    assert.ok(result);
    assert.ok(result.systemPrompt.startsWith("<Role>"));
    assert.ok(result.systemPrompt.endsWith("base"));

    assert.ok(result.systemPrompt.includes("对最终交付负责"));

    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    assert.equal(resources.skillPaths.length, 11);
    for (const path of resources.skillPaths) {
      assert.ok(fs.existsSync(path), `${path} must exist`);
      assert.ok(
        POLY_PROFILE.skills.some((name) => path.endsWith(name)),
        `${path} must match a profile skill`,
      );
    }
  });

  it("null profile → prompt untouched, no skill paths", async () => {
    const handlers = await startInstance(piScope({}));
    const result = await handlers.beforeAgentStart(
      {
        messageType: "user",
        systemPrompt: "base",
      },
      SESSION_CTX,
    );
    assert.ok(result);
    assert.equal(result.systemPrompt, "base");

    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    assert.deepEqual(resources.skillPaths, []);
  });

  it("profile without the orchestrator → prompt untouched; no skill paths", async () => {
    bindAgent(SESSION_ID, "ghost");
    const zoo = {
      mode: {
        poly: { ...POLY_PROFILE, agents: ["mola"], skills: ["git-commit"] },
      },
    };
    const handlers = await startInstance(piScope(zoo, MODES_RAW), undefined);
    const result = await handlers.beforeAgentStart(
      {
        messageType: "user",
        systemPrompt: "base",
      },
      SESSION_CTX,
    );
    assert.ok(result);
    assert.equal(result.systemPrompt, "base");

    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    assert.deepEqual(resources.skillPaths, []);
  });
});

describe("startPi — resourcesDiscover skill filtering", () => {
  const MOLA_SKILLS_RAW = {
    agent: {
      dolphin: { mode: "primary" },
      mola: {
        mode: "primary",
        permission: {
          skill: {
            "*": "deny",
            "first-principles": "allow",
            grill: "allow",
            "mola-plan": "allow",
            "wiki-query": "allow",
          },
        },
      },
    },
  };

  const DOLPHIN_SKILLS_RAW = {
    agent: {
      dolphin: {
        mode: "primary",
        permission: {
          skill: {
            "beaver-*": "deny",
            "kiwi-*": "deny",
            "mola-*": "deny",
          },
        },
      },
    },
  };

  it("primary mola → only his allowed skills are contributed", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MOLA_SKILLS_RAW),
      undefined,
    );
    bindAgent(SESSION_ID, "mola");
    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    const names = resources.skillPaths.map((p) => p.split("/").pop());
    assert.deepEqual(
      names.sort(),
      ["first-principles", "grill", "mola-plan", "wiki-query"].sort(),
      "only mola's allowed skills pass the catch-all deny",
    );
  });

  it("primary dolphin → his denied globs are excluded, the rest stay", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, DOLPHIN_SKILLS_RAW),
      undefined,
    );
    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    const names = resources.skillPaths.map((p) => p.split("/").pop() ?? "");
    assert.equal(names.length, 7, "4 of the 11 profile skills are denied");
    assert.ok(!names.some((n) => n.startsWith("beaver-")));
    assert.ok(!names.some((n) => n.startsWith("kiwi-")));
    assert.ok(!names.some((n) => n.startsWith("mola-")));
    assert.ok(names.includes("wiki-query"));
    assert.ok(names.includes("git-commit"));
  });

  it("no skill rules for the seeded primary → full profile list unfiltered", async () => {
    bindAgent(SESSION_ID, "ghost");
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    assert.equal(resources.skillPaths.length, 11);
  });

  it("primary without a skill rules entry → unfiltered (machinery-off)", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const resources = await handlers.resourcesDiscover(undefined, SESSION_CTX);
    assert.ok(resources);
    assert.equal(resources.skillPaths.length, 11);
  });
});

describe("startPi — identity-dispatch prompt injection", () => {
  it("default primary prompt is prepended", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );

    const result = await handlers.beforeAgentStart(
      {
        messageType: "user",
        systemPrompt: "base",
      },
      SESSION_CTX,
    );
    assert.ok(result);
    assert.ok(result.systemPrompt.startsWith("<Role>"));
    assert.ok(
      result.systemPrompt.includes("对最终交付负责"),
      "dolphin prompt must be prepended",
    );
    assert.ok(result.systemPrompt.endsWith("base"));
  });

  it("keeps the base dolphin prompt regardless of the context model", async () => {
    const BASE = "- 有职责匹配的 agent 时，**不得**因省事自行接管其工作；";
    const GPT =
      "- 职责匹配只决定可以委派给谁，不决定一定委派或不委派；**不得**因为下一步动作更方便，或因为存在匹配的 agent，就跳过完整交付成本判断；";

    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );

    const gpt = await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      {
        sessionManager: { getSessionId: () => "sess-1" },
        model: { id: "openai/gpt-5.5" },
      },
    );
    assert.ok(gpt);
    assert.ok(gpt.systemPrompt.includes(BASE), "gpt model keeps base line");
    assert.ok(!gpt.systemPrompt.includes(GPT));
  });

  it("a session bound to the other primary gets that prompt", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    bindAgent(SESSION_ID, "mola");
    const result = await handlers.beforeAgentStart(
      {
        messageType: "user",
        systemPrompt: "base",
      },
      SESSION_CTX,
    );
    assert.ok(result);
    assert.ok(result.systemPrompt.startsWith("<Role>"));
    assert.ok(
      result.systemPrompt.includes("你是 mola，一个方案规划 agent"),
      "mola prompt must be prepended for the bound session",
    );
    assert.ok(result.systemPrompt.endsWith("base"));
  });

  it("a sub-session runtime injects its fixed agent's prompt", async () => {
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
      undefined,
      piProcess,
      { kind: "subagent", agent: "beaver" },
    );
    const result = await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-child" } },
    );
    assert.ok(result);
    assert.equal(result.systemPrompt, `${BEAVER_PROMPT}\n\nbase`);
  });

  it("a sub-session runtime injects a non-orchestrator agent's prompt", async () => {
    const { publication: handlers } = await startPiRuntime(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
      undefined,
      piProcess,
      { kind: "subagent", agent: "lynx" },
    );
    const result = await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      { sessionManager: { getSessionId: () => "sess-child" } },
    );
    assert.ok(result);
    const injected = result.systemPrompt;
    assert.ok(injected.startsWith("<Role>"));
    assert.ok(
      injected.includes("你是 lynx"),
      "lynx subagent prompt must be prepended",
    );
    assert.ok(injected.endsWith("base"));
  });

  it("invalid profile → zero injection; resolveAgent stays unresolved", async () => {
    bindAgent(SESSION_ID, "ghost");
    const zoo = {
      mode: {
        poly: {
          agents: ["beaver"],
          skills: [],
          hooks: ["direct-work-nudge"],
          tools: [],
          commands: [],
        },
      },
    };
    const scope = piScope(zoo, {
      agent: { beaver: { mode: "subagent" } },
    });
    const { composed } = await composePi(scope);
    assert.deepEqual(scope.snapshot.agentModes, { beaver: "subagent" });
    assert.deepEqual(composed.agents, []);
    assert.deepEqual(composed.report.invalid, {
      orchestrator: "dolphin",
      cause: "not-enabled",
      primaries: [],
    });

    const handlers = await startInstance(
      piScope(zoo, {
        agent: { beaver: { mode: "subagent" } },
      }),
      undefined,
    );
    const promptResult = await handlers.beforeAgentStart(
      {
        messageType: "user",
        systemPrompt: "base",
      },
      SESSION_CTX,
    );
    assert.ok(promptResult);
    assert.equal(promptResult.systemPrompt, "base");

    const toolResult = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "call-edit",
        content: [{ type: "text", text: "file.ts updated" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.equal(toolResult, undefined);
  });
});

describe("startPi — compose-driven tool_result", () => {
  it("json-error-nudge in hooks → JSON reminder appended to error output", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "browser",
        toolCallId: "call-json",
        content: [{ type: "text", text: "Error: json parse error at line 3" }],
        isError: true,
      },
      SESSION_CTX,
    );
    assert.ok(result, "the reminder must be appended");
    assert.ok(
      joinedText(result).includes(JSON_ERROR_REMINDER_MARKER),
      "output must carry the JSON reminder marker",
    );
  });

  it("hooks without json-error-nudge → tool_result adds no JSON reminder", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: {
          ...POLY_PROFILE,
          hooks: POLY_PROFILE.hooks.filter((h) => h !== "json-error-nudge"),
        },
      },
    };
    const handlers = await startInstance(piScope(zoo, MODES_RAW), undefined);
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "browser",
        toolCallId: "call-json",
        content: [{ type: "text", text: "Error: json parse error at line 3" }],
        isError: true,
      },
      SESSION_CTX,
    );
    assert.equal(result, undefined);
  });

  it("direct-work-nudge in hooks + primary agent → edit nudge appended", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "call-edit",
        content: [{ type: "text", text: "file.ts updated" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.ok(result, "the direct-work nudge must fire");
    assert.ok(
      joinedText(result).includes(DIRECT_WORK_NUDGE),
      "output must carry the delegation reminder",
    );
  });

  it("profile without a primary agent → direct-work nudge skipped", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: { poly: { ...POLY_PROFILE, agents: ["mola"] } },
    };
    const handlers = await startInstance(piScope(zoo, MODES_RAW), undefined);
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "call-edit",
        content: [{ type: "text", text: "file.ts updated" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.equal(result, undefined);
  });

  it("subagent tool_result → post-subagent nudge fires on the canonical name", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "subagent",
        toolCallId: "call-sub",
        content: [{ type: "text", text: "subagent finished the delegation" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.ok(result, "the post-subagent nudge must fire");
    assert.ok(
      joinedText(result).includes(VERIFY_REMINDER),
      "output must carry the VERIFY reminder",
    );
  });

  it("subagent tool_result with JSON error prose → no JSON reminder", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "subagent",
        toolCallId: "call-sub-json",
        content: [{ type: "text", text: "json parse error in the response" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.ok(result, "the post-subagent nudge still appends for subagent");
    assert.equal(
      joinedText(result).includes(JSON_ERROR_REMINDER_MARKER),
      false,
      "subagent output must be excluded from JSON recovery",
    );
  });

  it("hooks without direct-work-nudge → no delegation nudge even for a primary", async () => {
    const zoo = {
      ...POLY_ZOO,
      mode: {
        poly: {
          ...POLY_PROFILE,
          hooks: POLY_PROFILE.hooks.filter((h) => h !== "direct-work-nudge"),
        },
      },
    };
    const handlers = await startInstance(piScope(zoo, MODES_RAW), undefined);
    const result = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "call-edit",
        content: [{ type: "text", text: "file.ts updated" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.equal(result, undefined);
  });
});

describe("subagent child session must not get the direct-work nudge", () => {
  it("edit in a beaver child session is untouched; the root session still nudges", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    piProcess.runs.start({
      id: "run-beaver",
      agent: "beaver",
      parentSession: "root-ses",
      startedAt: 100,
    });
    piProcess.runs.update("run-beaver", { childSession: "child-beaver" });

    const childCtx = {
      sessionManager: { getSessionId: () => "child-beaver" },
    };
    const childResult = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "call-edit-child",
        content: [{ type: "text", text: "beaver edited a file" }],
        isError: false,
      },
      childCtx,
    );
    assert.equal(
      childResult,
      undefined,
      "the subagent session must not receive the delegation nudge",
    );

    const rootResult = await handlers.toolResult(
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "call-edit-root",
        content: [{ type: "text", text: "dolphin edited a file" }],
        isError: false,
      },
      SESSION_CTX,
    );
    assert.ok(rootResult, "the root session nudge must still fire");
    assert.ok(
      joinedText(rootResult).includes(DIRECT_WORK_NUDGE),
      "root output must carry the delegation reminder",
    );
  });
});

describe("startPi — compose-driven context handler", () => {
  it("returns the native pi messages, possibly modified by pruning", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = (await handlers.contextHandler(
      {
        type: "context",
        messages: [{ role: "user", content: "hello" }],
      },
      SESSION_CTX,
    )) as { messages: Array<{ role: string; content: string }> } | undefined;
    assert.ok(result, "context handler must return a result");
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].content, "[m1] hello");
  });

  it("returns an empty replacement for an empty message array", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    const result = (await handlers.contextHandler(
      { type: "context", messages: [] },
      SESSION_CTX,
    )) as { messages: unknown[] } | undefined;
    assert.ok(result, "context handler must return a result");
    assert.deepEqual(result.messages, []);
  });
});

describe("startPi — tool_call delegation gate", () => {
  const PROMPT =
    "**SUMMARY:** implement the thing.\n\n" +
    "**CONTEXT:** all the facts needed.\n\n" +
    "**ACCEPTANCE:** verify it.";

  function subagentCall(agent: string) {
    return {
      type: "tool_call" as const,
      toolName: "subagent",
      toolCallId: "call-gate",
      input: { agent, description: "实现任务", prompt: PROMPT },
    };
  }

  it("registers the gate handler only when the profile composes judges", async () => {
    const gated = await startInstance(piScope(POLY_ZOO, MODES_RAW), undefined);
    assert.equal(gated.hasGateHandlers, true);

    const ungated = await startInstance(
      piScope(
        {
          ...POLY_ZOO,
          mode: {
            poly: {
              ...POLY_PROFILE,
              hooks: POLY_PROFILE.hooks.filter(
                (h) => h !== "subagent-delegation" && h !== "subagent-prompt",
              ),
            },
          },
        },
        MODES_RAW,
      ),
      undefined,
    );
    assert.equal(ungated.hasGateHandlers, false);
    assert.equal(
      await ungated.toolCall(subagentCall("mola"), SESSION_CTX),
      undefined,
    );
  });

  it("blocks a refused delegation and passes the rest through", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      undefined,
    );
    bindAgent(SESSION_ID, "beaver");

    assert.equal(
      await handlers.toolCall(
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "call-bash",
          input: { command: "ls" },
        },
        SESSION_CTX,
      ),
      undefined,
    );

    assert.equal(
      await handlers.toolCall(subagentCall("lynx"), SESSION_CTX),
      undefined,
    );
    const refusal = await handlers.toolCall(subagentCall("mola"), SESSION_CTX);
    assert.equal(refusal?.block, true);
    const reason = refusal?.reason ?? "";
    assert.ok(reason.includes("beaver can only delegate to"));
    assert.ok(reason.includes("mola"));
  });

  it("refuses an unselected subagent and a primary target", async () => {
    const agents = POLY_PROFILE.agents.filter((name) => name !== "lynx");
    const handlers = await startInstance(
      piScope(
        { ...POLY_ZOO, mode: { poly: { ...POLY_PROFILE, agents } } },
        MODES_RAW,
      ),
      undefined,
    );
    bindAgent(SESSION_ID, "beaver");

    const unselected = await handlers.toolCall(
      subagentCall("lynx"),
      SESSION_CTX,
    );
    assert.equal(unselected?.block, true);
    assert.ok(
      (unselected?.reason ?? "").includes("未在当前 profile 的 agents 中启用"),
    );

    assert.equal(
      await handlers.toolCall(subagentCall("spider"), SESSION_CTX),
      undefined,
    );

    bindAgent(SESSION_ID, "dolphin");
    const primary = await handlers.toolCall(subagentCall("mola"), SESSION_CTX);
    assert.equal(primary?.block, true);
    assert.ok((primary?.reason ?? "").includes("不是可委派的子 agent"));
  });
});

describe("lifecycle scope", () => {
  const TODO_ZOO = {
    ...POLY_ZOO,
    mode: {
      poly: { ...POLY_PROFILE, tools: [...POLY_PROFILE.tools, "todo"] },
    },
  };

  function lifecycleCtx(sessionId: string) {
    const state = { widgets: 0, binds: 0, unsubscribes: 0 };
    const ctx = {
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        notify: () => {},
        setWidget: () => {
          state.widgets += 1;
        },
        onTerminalInput: () => {
          state.binds += 1;
          return () => {
            state.unsubscribes += 1;
          };
        },
      },
    };
    return { state, ctx };
  }

  it("ensures the session from the first turn without a session_start", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const { state, ctx } = lifecycleCtx("sess-first-turn");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );

    assert.equal(state.widgets, 1, "the first turn seeds the session widget");
    assert.equal(state.binds, 1, "the first turn binds the listener");
  });

  it("re-registers on a repeated start without stacking a listener", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const { state, ctx } = lifecycleCtx("sess-reregister");
    const start = { type: "session_start", reason: "startup" };

    await handlers.sessionStart(start, ctx);
    await handlers.sessionStart(start, ctx);

    assert.equal(state.unsubscribes, 1, "the previous listener is released");
    assert.equal(state.binds - state.unsubscribes, 1, "exactly one live bind");
  });

  it("repaints the fleet for each restored run through the run-change feed", async () => {
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      mockApi() as any,
    );
    const delegation = (id: string, timestamp: number): PiHistoryEntry[] => [
      {
        type: "message",
        message: {
          role: "assistant",
          timestamp,
          content: [
            {
              type: "toolCall",
              id,
              name: "subagent",
              arguments: { agent: "beaver", description: "实现任务" },
            },
          ],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: id,
          toolName: "subagent",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: timestamp + 10,
        },
      },
    ];

    const startCtx = (sessionId: string, entries: PiHistoryEntry[]) => {
      const calls: Array<[string, unknown]> = [];
      const state = { renders: 0 };
      const tui = {
        requestRender: () => {
          state.renders += 1;
        },
      };
      return {
        calls,
        state,
        tui,
        ctx: {
          sessionManager: {
            getSessionId: () => sessionId,
            buildContextEntries: () => entries,
          },
          ui: {
            notify: () => {},
            setWidget: (key: string, content: unknown) => {
              calls.push([key, content]);
            },
            onTerminalInput: () => () => {},
          },
        },
      };
    };

    const startRepaints = async (
      session: ReturnType<typeof startCtx>,
    ): Promise<number> => {
      await handlers.beforeAgentStart(
        { messageType: "user", systemPrompt: "base" },
        session.ctx,
      );
      const widget = renderZooWidget(session.calls, 80, session.tui);
      try {
        const before = session.state.renders;
        await handlers.sessionStart(
          { type: "session_start", reason: "resume" },
          session.ctx,
        );
        return session.state.renders - before;
      } finally {
        widget.dispose();
      }
    };

    const restored = startCtx("sess-restore-fleet", [
      ...delegation("call-r1", 10),
      ...delegation("call-r2", 30),
    ]);
    const empty = startCtx("sess-restore-empty", []);

    const withRestore = await startRepaints(restored);
    assert.deepEqual(
      piProcess.runs.topLevel("sess-restore-fleet").map((run) => run.id),
      ["call-r1", "call-r2"],
      "precondition: the start restored both runs",
    );
    const withoutRestore = await startRepaints(empty);

    assert.equal(
      withRestore - withoutRestore,
      2,
      "each restored run repaints the fleet once",
    );
  });

  it("creates and registers nothing without a session id", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const state = { widgets: 0, binds: 0 };
    const ctx = {
      ui: {
        notify: () => {},
        setWidget: () => {
          state.widgets += 1;
        },
        onTerminalInput: () => {
          state.binds += 1;
          return () => {};
        },
      },
    };

    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );

    assert.deepEqual(state, { widgets: 0, binds: 0 });
  });

  it("session_shutdown releases the session resources and stops further writes", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(POLY_ZOO, MODES_RAW),
      api as any,
    );
    const { state, ctx } = lifecycleCtx("sess-shutdown");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx,
    );
    const registered = state.widgets;

    await handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );

    assert.equal(state.unsubscribes, 1, "the listener is released");

    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctx,
    );
    assert.equal(state.widgets, registered, "no registration after stop");
    assert.equal(state.binds - state.unsubscribes, 0, "no new listener");
  });

  it("a tool execution bridge admits the call for the event's session", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    assert.ok(handlers, "handlers are wired");
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    const ctx = { sessionManager: { getSessionId: () => "sess-tool-first" } };

    await todo.execute(
      "call-first",
      { op: "init", tasks: ["bridge"] },
      undefined,
      undefined,
      ctx,
    );
    const view = await todo.execute(
      "call-second",
      { op: "view" },
      undefined,
      undefined,
      ctx,
    );

    assert.ok(joinedText(view).includes("Overall: 0/1 done, 1 open."));
  });

  it("publishes the tool event's context before ensuring the session", async () => {
    const api = mockApi();
    await startInstance(piScope(TODO_ZOO, MODES_RAW), api as any);
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    const ctx = {
      sessionManager: {
        getSessionId: () => "sess-tool-plan",
        getBranch: () => [
          {
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: "call-0",
              toolName: "todo",
              content: [],
              isError: false,
              details: {
                op: "init",
                phases: [
                  {
                    name: "Todos",
                    tasks: [{ content: "Restored from transcript" }],
                  },
                ],
              },
            },
          },
        ],
      },
    };

    const view = await todo.execute(
      "call-view",
      { op: "view" },
      undefined,
      undefined,
      ctx,
    );

    assert.ok(
      joinedText(view).includes("Restored from transcript"),
      "the first tool event must already see its own session's transcript",
    );
  });

  it("restores two interleaved sessions' plans from their own transcripts", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    const plan = (task: string) => ({
      sessionManager: {
        getSessionId: () => `sess-${task}`,
        getBranch: () => [
          {
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: `call-${task}`,
              toolName: "todo",
              content: [],
              isError: false,
              details: {
                op: "init",
                phases: [
                  {
                    name: "Todos",
                    tasks: [{ content: `plan ${task}` }],
                  },
                ],
              },
            },
          },
        ],
      },
    });
    const first = plan("a");
    const second = plan("b");
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      first,
    );
    await handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      second,
    );

    const viewA = await todo.execute(
      "call-a",
      { op: "view" },
      undefined,
      undefined,
      first,
    );
    const viewB = await todo.execute(
      "call-b",
      { op: "view" },
      undefined,
      undefined,
      second,
    );
    assert.ok(joinedText(viewA).includes("plan a"), joinedText(viewA));
    assert.ok(!joinedText(viewA).includes("plan b"));
    assert.ok(joinedText(viewB).includes("plan b"), joinedText(viewB));
  });

  it("a stopped session's todo state is not resurrected by a late tool call", async () => {
    const api = mockApi();
    const handlers = await startInstance(
      piScope(TODO_ZOO, MODES_RAW),
      api as any,
    );
    const todo = api.tools.find((tool: any) => tool.name === "todo") as any;
    const ctx = lifecycleCtx("sess-stopped-todo");
    await handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctx.ctx,
    );
    await todo.execute(
      "call-init",
      { op: "init", tasks: ["before-stop"] },
      undefined,
      undefined,
      ctx.ctx,
    );

    await handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      ctx.ctx,
    );

    const view = await todo.execute(
      "call-view",
      { op: "view" },
      undefined,
      undefined,
      ctx.ctx,
    );
    assert.ok(
      !joinedText(view).includes("before-stop"),
      "the stopped session's plan must not survive its scope",
    );
  });

  it("a command execution bridge admits the call for the event's session", async () => {
    const api = mockApi();
    const dir = makeTmpDir("zoo-pi-command-bridge");
    await startInstance(piScope(POLY_ZOO, MODES_RAW), api as any, {
      directory: dir,
    });
    const go = api.commands.find((command) => command.name === "go");
    assert.ok(go && typeof go.handler === "function");
    const before = api.appendedEntries.length;

    await (go.handler as (args: string, ctx: unknown) => Promise<void>)("", {
      sessionManager: { getSessionId: () => "sess-command-first" },
      ui: { notify: () => {} },
    });

    assert.equal(api.appendedEntries.length - before, 1);
    assert.equal(api.appendedEntries.at(-1)?.customType, "zoo-notice");
  });
});

describe("startPi — event admission", () => {
  const EMPTY_COMPOSED: ComposedResult = {
    agents: [],
    skills: [],
    afterExec: [],
    transform: [],
    textComplete: [],
    toolDefinition: [],
    onSettled: [],
    tools: {},
    commands: {},
    gate: null,
    gateNeedsCaller: false,
    report: {
      selected: [],
      skipped: [],
      unknown: [],
      invalid: null,
      unmaterialised: [],
      hostFact: null,
    },
  };

  function idOf(ctx: unknown): string | undefined {
    return (
      ctx as { sessionManager?: { getSessionId(): string } } | undefined
    )?.sessionManager?.getSessionId();
  }

  function ctxOf(sessionID: string) {
    return { sessionManager: { getSessionId: () => sessionID } };
  }

  function harness(
    options: {
      composed?: ComposedResult;
      holdCaller?: Promise<void>;
      failWorkerDispose?: boolean;
    } = {},
  ) {
    const log: string[] = [];
    const bound: string[] = [];
    const invalidated: string[] = [];
    const permits: WorkPermit[] = [];
    const wiring = createPiLifecycleWiring({
      extensionServices: [],
      sessionServices: [
        piSettleStateService,
        defineSessionService({
          name: "loopSession",
          deps: [],
          create: () => undefined,
        }),
        defineSessionService({
          name: "worker",
          deps: [],
          create: ({ sessionID }) => ({ sessionID }),
          dispose: (service, { reason }) => {
            log.push(`dispose:${service.sessionID}:${reason}`);
            if (options.failWorkerDispose === true) {
              throw new Error("worker dispose failed");
            }
          },
        }),
      ],
      sessionCatalog: createSessionResourceCatalog([]),
      getSessionID: (ctx) => idOf(ctx),
    });
    const sessionContexts: PiSessionContexts = createPiSessionContexts();
    const bind = sessionContexts.bind.bind(sessionContexts);
    sessionContexts.bind = (sessionID, ctx) => {
      if (sessionID === undefined) return;
      bound.push(sessionID);
      log.push(`bind:${sessionID}`);
      bind(sessionID, ctx);
    };
    const deps: PiEventHandlerDeps = {
      sessionContexts,
      contextRuntime: createContextRuntime(),
      composed: options.composed ?? EMPTY_COMPOSED,
      hasSettledHandlers: false,
      skillPermissions: {},
      getProfileSkills: () => [],
      collectSkillPaths: () => [],
      applyActiveTools: () => log.push("trim"),
      registerFleetWidget: (sessionID) => log.push(`widget:${sessionID}`),
      refreshTodoView: (sessionID) => log.push(`todo:${sessionID}`),
      seedTodoView: (sessionID) => log.push(`seed:${sessionID}`),
      claimPendingSwitchOps: (sessionID, facts) =>
        log.push(`claim:${sessionID}:${facts.reason}:${facts.parentSession}`),
      drainPendingSwitchOps: () => log.push("drain"),
      runs: piProcess.runs,
      invalidateTodo: (sessionId) => invalidated.push(sessionId),
      resolveAgent: () => undefined,
      resolveCallerAgent: async () => {
        await options.holdCaller;
        return undefined;
      },
      runSession: (ctx, work, signal) =>
        wiring.runSession(
          ctx,
          (permit, services) => {
            permits.push(permit);
            return work(permit, {
              settle: services.settleState,
              loop: services.loopSession,
            });
          },
          signal,
        ),
      startSession: (event, ctx) => {
        log.push("start");
        return wiring.startSession(event, ctx);
      },
      stopExtension: (event) => {
        log.push("stop");
        return wiring.stopExtension(event);
      },
    };
    return {
      log,
      bound,
      invalidated,
      permits,
      handlers: createPiEventHandlers(deps),
    };
  }

  async function tick(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("admits the work for the session its own event context names", async () => {
    const h = harness();

    const first = await h.handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctxOf("s1"),
    );
    const second = await h.handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctxOf("s2"),
    );

    assert.deepEqual(first, { systemPrompt: "base" });
    assert.deepEqual(second, { systemPrompt: "base" });
    assert.deepEqual(
      h.permits.map((permit) => permit.sessionID),
      ["s1", "s2"],
    );
    assert.deepEqual(h.bound, ["s1", "s2"]);
  });

  it("passes the event's own session id to the context transform", async () => {
    const seen: Array<string | undefined> = [];
    const h = harness({
      composed: {
        ...EMPTY_COMPOSED,
        transform: [
          {
            name: "probe",
            handle: (_output, sessionID) => {
              seen.push(sessionID);
            },
          },
        ],
      },
    });

    await h.handlers.contextHandler(
      { type: "context", messages: [] },
      ctxOf("s1"),
    );
    await h.handlers.contextHandler(
      { type: "context", messages: [] },
      ctxOf("s2"),
    );

    assert.deepEqual(seen, ["s1", "s2"]);
  });

  it("routes every session surface to the session of its own event", async () => {
    const h = harness();

    await h.handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctxOf("s1"),
    );
    await h.handlers.sessionStart(
      { type: "session_start", reason: "resume" },
      ctxOf("s2"),
    );

    assert.deepEqual(h.log, [
      "start",
      "bind:s1",
      "claim:s1:startup:undefined",
      "trim",
      "widget:s1",
      "todo:s1",
      "start",
      "bind:s2",
      "claim:s2:resume:undefined",
      "trim",
      "widget:s2",
      "todo:s2",
    ]);
  });

  it("refreshes the todo column of the session its tool result belongs to", async () => {
    const h = harness();
    const result = {
      type: "tool_result" as const,
      toolName: "todo",
      toolCallId: "call-1",
      content: [],
      isError: false,
    };

    await h.handlers.toolResult(result, ctxOf("s1"));
    await h.handlers.toolResult(result, ctxOf("s2"));

    assert.deepEqual(h.log, ["bind:s1", "todo:s1", "bind:s2", "todo:s2"]);
  });

  it("runs no business and binds nothing without a session id", async () => {
    const h = harness();

    for (const ctx of [undefined, {}, ctxOf(""), ctxOf("   ")]) {
      assert.equal(
        await h.handlers.beforeAgentStart(
          { messageType: "user", systemPrompt: "base" },
          ctx,
        ),
        undefined,
      );
      assert.equal(
        await h.handlers.resourcesDiscover(undefined, ctx),
        undefined,
      );
      await h.handlers.sessionTree(undefined, ctx);
      assert.equal(
        await h.handlers.toolResult(
          {
            type: "tool_result",
            toolName: "todo",
            toolCallId: "call-1",
            content: [],
            isError: false,
          },
          ctx as never,
        ),
        undefined,
      );
    }

    assert.deepEqual(h.bound, []);
    assert.deepEqual(h.invalidated, []);
    assert.deepEqual(h.log, []);
  });

  it("runs nothing once the extension stopped", async () => {
    const h = harness();
    await h.handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctxOf("s1"),
    );
    await h.handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      ctxOf("s1"),
    );
    const admitted = [...h.log];

    assert.equal(
      await h.handlers.beforeAgentStart(
        { messageType: "user", systemPrompt: "base" },
        ctxOf("s1"),
      ),
      undefined,
    );
    await h.handlers.sessionTree(undefined, ctxOf("s1"));

    assert.deepEqual(h.log, admitted);
    assert.deepEqual(h.invalidated, []);
  });

  it("runs the start notice first and the session business after it", async () => {
    const h = harness();

    await h.handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      ctxOf("s1"),
    );

    assert.deepEqual(h.log, [
      "start",
      "bind:s1",
      "claim:s1:startup:undefined",
      "trim",
      "widget:s1",
      "todo:s1",
    ]);
  });

  it("runs the start notice even when the business is refused", async () => {
    const h = harness();

    await h.handlers.sessionStart(
      { type: "session_start", reason: "startup" },
      undefined,
    );

    assert.deepEqual(h.log, ["start"]);
    assert.deepEqual(h.bound, []);
  });

  it("stops on shutdown even when the business is refused", async () => {
    const h = harness();
    await h.handlers.beforeAgentStart(
      { messageType: "user", systemPrompt: "base" },
      ctxOf("s1"),
    );

    await h.handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      undefined,
    );

    assert.ok(h.log.includes("dispose:s1:quit"), h.log.join(","));
  });

  it("revokes a running event's permit at shutdown and waits for it", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      composed: {
        ...EMPTY_COMPOSED,
        gate: () => null,
        gateNeedsCaller: true,
      },
      holdCaller: held,
    });

    const running = h.handlers.toolCall(
      {
        type: "tool_call",
        toolName: "subagent",
        toolCallId: "call-1",
        input: { agent: "lynx", prompt: "t" },
      },
      ctxOf("s1"),
    );
    await tick();
    const permit = h.permits.at(-1);
    assert.ok(permit);
    assert.equal(permit.isActive(), true);

    const stopping = h.handlers.sessionShutdown(
      { type: "session_shutdown", reason: "quit" },
      ctxOf("s1"),
    );
    await tick();

    assert.equal(permit.signal.aborted, true);
    assert.ok(!h.log.includes("dispose:s1:quit"));

    release?.();
    await stopping;
    assert.equal(await running, undefined);
    assert.ok(h.log.includes("dispose:s1:quit"));
  });

  it("flushes cleanup_failed warnings and buffered logs on sessionShutdown", async () => {
    const logDir = makeTmpDir("zoo-pi-shutdown-log");
    try {
      initLogger("pi", { logDir });
      const h = harness({ failWorkerDispose: true });
      await h.handlers.beforeAgentStart(
        { messageType: "user", systemPrompt: "base" },
        ctxOf("s1"),
      );
      log.warn({ hook: "config", event: "early_warn" });

      await h.handlers.sessionShutdown(
        { type: "session_shutdown", reason: "quit" },
        ctxOf("s1"),
      );

      assert.equal(_getBufferForTesting().length, 0);
      const shardPath = path.join(logDir, "pi-s1.log");
      assert.ok(fs.existsSync(shardPath), "session shard must be flushed");
      const entries = fs
        .readFileSync(shardPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.ok(entries.some((entry) => entry.event === "early_warn"));
      assert.ok(
        entries.some(
          (entry) =>
            entry.event === "cleanup_failed" &&
            entry.sessionId === "s1" &&
            entry.service === "worker",
        ),
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("flushes sessionless buffered logs to pi.log when sessionShutdown runs without a session", async () => {
    const logDir = makeTmpDir("zoo-pi-shutdown-host-log");
    try {
      initLogger("pi", { logDir });
      const h = harness();
      log.warn({ hook: "config", event: "startup_warn" });

      await h.handlers.sessionShutdown(
        { type: "session_shutdown", reason: "quit" },
        undefined,
      );

      assert.equal(_getBufferForTesting().length, 0);
      const hostPath = path.join(logDir, "pi.log");
      assert.ok(fs.existsSync(hostPath), "host fallback log must be flushed");
      const entries = fs
        .readFileSync(hostPath, "utf-8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ["startup_warn"],
      );
    } finally {
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
