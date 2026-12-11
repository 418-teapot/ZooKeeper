import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createOpenCodeHandoffTarget,
  type PlanClient,
} from "../../../../src/adapters/opencode/handoff-target.js";
import { executeHandoff } from "../../../../src/core/handoff.js";
import { _resetForTesting, initLogger } from "../../../../src/utils/logger.js";
import { cleanupPlan, createPlanFile } from "../../../testkits/plans.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function tmpDir(): string {
  return makeTmpDir("zoo-handoff-target-oc");
}

let _loggerDir: string;

beforeEach(() => {
  _resetForTesting();
  _loggerDir = tmpDir();
  initLogger("opencode", { logDir: _loggerDir });
});

afterEach(() => {
  _resetForTesting();
  try {
    rmSync(_loggerDir, { recursive: true, force: true });
  } catch {}
});

const EXECUTOR = "alpha";

function makeClient(overrides?: Partial<PlanClient>): {
  client: PlanClient;
  createCalls: any[];
  promptAsyncCalls: any[];
  promptCalls: any[];
} {
  const createCalls: any[] = [];
  const promptAsyncCalls: any[] = [];
  const promptCalls: any[] = [];
  const client: PlanClient = {
    session: {
      create: (input: any) => {
        createCalls.push(input);
        return Promise.resolve({
          data: { id: "new-session-456" },
          error: undefined,
        });
      },
      promptAsync: (input: any) => {
        promptAsyncCalls.push(input);
        return Promise.resolve(undefined);
      },
      prompt: (input: any) => {
        promptCalls.push(input);
        return Promise.resolve(undefined);
      },
      ...overrides?.session,
    },
    tui: {
      publish: () => Promise.resolve(undefined),
      ...overrides?.tui,
    },
    route: {
      navigate: () => {},
      ...overrides?.route,
    },
    ...overrides,
  };
  return { client, createCalls, promptAsyncCalls, promptCalls };
}

describe("OpenCode handoff target — session creation", () => {
  it("creates the session with the handoff executor and the plan-slug title", async () => {
    const sessionID = `test-create-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { client, createCalls } = makeClient();

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].body.agent, EXECUTOR);
    assert.equal(createCalls[0].body.title, "Execute: test-plan");
    assert.equal(createCalls[0].query.directory, baseDir);

    cleanupPlan(planPath);
  });

  it("throws fail-closed when the client lacks session.create", async () => {
    const sessionID = `test-no-create-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const client: PlanClient = {};

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /Session creation API is not available/,
    );
    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: planning-done"),
    );

    cleanupPlan(planPath);
  });
});

describe("OpenCode handoff target — delivery ordering and atomicity", () => {
  it("promptAsync runs BEFORE the plan is marked executing", async () => {
    const sessionID = `test-order-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");

    let statusAtPrompt: string | undefined;
    const { client } = makeClient({
      session: {
        create: () =>
          Promise.resolve({ data: { id: "sess-789" }, error: undefined }),
        promptAsync: () => {
          const content = readFileSync(planPath, "utf-8");
          statusAtPrompt = /status:\s*(\S+)/.exec(content)?.[1];
          return Promise.resolve(undefined);
        },
      },
    });

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(statusAtPrompt, "planning-done");
    assert.ok(readFileSync(planPath, "utf-8").includes("status: executing"));

    cleanupPlan(planPath);
  });

  it("promptAsync delivers the plan reference as the handoff executor", async () => {
    const sessionID = `test-deliver-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { client, promptAsyncCalls } = makeClient();

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(promptAsyncCalls.length, 1);
    assert.equal(promptAsyncCalls[0].path.id, "new-session-456");
    assert.equal(promptAsyncCalls[0].body.agent, EXECUTOR);
    assert.ok(promptAsyncCalls[0].body.parts[0].text.includes(planPath));

    cleanupPlan(planPath);
  });

  it("delivery failure → plan file untouched and handoff re-runnable", async () => {
    const sessionID = `test-fail-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const before = readFileSync(planPath, "utf-8");

    const failing = makeClient({
      session: {
        create: () =>
          Promise.resolve({ data: { id: "sess-123" }, error: undefined }),
        promptAsync: () => Promise.reject(new Error("delivery network error")),
      },
    });
    const failingHandoffTarget = createOpenCodeHandoffTarget(
      failing.client,
      baseDir,
    );
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget: failingHandoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /delivery network error/,
    );
    assert.equal(readFileSync(planPath, "utf-8"), before);

    const ok = makeClient();
    const okHandoffTarget = createOpenCodeHandoffTarget(ok.client, baseDir);
    await executeHandoff({
      handoffTarget: okHandoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });
    assert.ok(readFileSync(planPath, "utf-8").includes("status: executing"));

    cleanupPlan(planPath);
  });

  it("posts the silent confirmation naming the handoff executor", async () => {
    const sessionID = `test-confirm-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { client, promptCalls } = makeClient();

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].path.id, "new-session-456");
    assert.equal(promptCalls[0].body.noReply, true);
    assert.equal(promptCalls[0].body.parts[0].ignored, true);
    assert.equal(
      promptCalls[0].body.parts[0].text,
      "Plan handed off to alpha.",
    );

    cleanupPlan(planPath);
  });

  it("the confirmation follows the executor of each handoff", async () => {
    const sessionID = `test-confirm-dynamic-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { client, promptCalls } = makeClient();

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: "beta",
      sessionID,
      directory: baseDir,
    });

    assert.equal(promptCalls[0].body.parts[0].text, "Plan handed off to beta.");

    cleanupPlan(planPath);
  });
});

describe("OpenCode handoff target — TUI focus", () => {
  it("navigates home then publishes tui.session.select for the new session", async () => {
    const sessionID = `test-focus-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");

    const navigations: string[] = [];
    const publishes: any[] = [];
    const { client } = makeClient({
      route: { navigate: (name: string) => navigations.push(name) },
      tui: {
        publish: (input: any) => {
          publishes.push(input);
          return Promise.resolve(undefined);
        },
      },
    });

    const handoffTarget = createOpenCodeHandoffTarget(client, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.deepEqual(navigations, ["home"]);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].body.type, "tui.session.select");
    assert.equal(publishes[0].body.properties.sessionID, "new-session-456");

    cleanupPlan(planPath);
  });
});
