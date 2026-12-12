import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createOpenCodeHandoffTarget,
  type OpenCodeHandoffSession,
} from "../../../../src/adapters/opencode/handoff-target.js";
import type {
  ZooRpcEmitter,
  ZooRpcSelectSessionEvent,
  ZooRpcToastEvent,
} from "../../../../src/adapters/opencode/rpc.js";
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

interface CreateCall {
  title?: string;
  agent?: string;
  location?: { directory: string };
}

interface PromptCall {
  sessionID: string;
  text: string;
  delivery?: string;
}

function makeSession(overrides?: Partial<OpenCodeHandoffSession>): {
  session: OpenCodeHandoffSession;
  createCalls: CreateCall[];
  promptCalls: PromptCall[];
} {
  const createCalls: CreateCall[] = [];
  const promptCalls: PromptCall[] = [];
  const session: OpenCodeHandoffSession = {
    create: async (input) => {
      createCalls.push(input);
      return { id: "new-session-456" };
    },
    prompt: async (input) => {
      promptCalls.push(input);
      return undefined;
    },
    ...overrides,
  };
  return { session, createCalls, promptCalls };
}

function makeEmitter(onToast?: () => Promise<void>): {
  emitter: ZooRpcEmitter;
  selected: ZooRpcSelectSessionEvent[];
  toasts: ZooRpcToastEvent[];
  order: string[];
} {
  const selected: ZooRpcSelectSessionEvent[] = [];
  const toasts: ZooRpcToastEvent[] = [];
  const order: string[] = [];
  return {
    selected,
    toasts,
    order,
    emitter: {
      async emitStateChanged() {},
      async emitToast(data) {
        order.push("toast");
        if (onToast) await onToast();
        toasts.push(data);
      },
      async emitSelectSession(data) {
        order.push("selectSession");
        selected.push(data);
      },
    },
  };
}

describe("OpenCode V2 handoff target — session creation", () => {
  it("creates the session with title, agent, and location.directory", async () => {
    const sessionID = `test-create-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { session, createCalls } = makeSession();

    const handoffTarget = createOpenCodeHandoffTarget(session, baseDir);
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.deepEqual(createCalls, [
      {
        title: "Execute: test-plan",
        agent: EXECUTOR,
        location: { directory: baseDir },
      },
    ]);

    cleanupPlan(planPath);
  });

  it("reads { id } directly from session.create and rejects on missing API, missing id, or rejection", async () => {
    const sessionID = `test-wrapped-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { session } = makeSession({
      create: async () => ({ data: { id: "wrapped-789" } }) as never,
    });

    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget: createOpenCodeHandoffTarget(session, baseDir),
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /Failed to create execution session: no session ID returned/,
    );
    cleanupPlan(planPath);

    const { planPath: plan2, baseDir: base2 } = createPlanFile("planning-done");
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget: createOpenCodeHandoffTarget({}, base2),
          agent: EXECUTOR,
          sessionID,
          directory: base2,
        }),
      /Session creation API is not available/,
    );
    assert.ok(readFileSync(plan2, "utf-8").includes("status: planning-done"));
    cleanupPlan(plan2);

    const { planPath: plan3, baseDir: base3 } = createPlanFile("planning-done");
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget: createOpenCodeHandoffTarget(
            {
              create: async () => {
                throw new Error("quota exceeded");
              },
            },
            base3,
          ),
          agent: EXECUTOR,
          sessionID,
          directory: base3,
        }),
      /quota exceeded/,
    );
    cleanupPlan(plan3);
  });
});

describe("OpenCode V2 handoff target — delivery ordering and atomicity", () => {
  it("delivers plan prompt via V2 session.prompt BEFORE marking plan executing", async () => {
    const sessionID = `test-order-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");

    let statusAtPrompt: string | undefined;
    const { session, promptCalls } = makeSession({
      prompt: async (input) => {
        promptCalls.push(input);
        const content = readFileSync(planPath, "utf-8");
        statusAtPrompt = /status:\s*(\S+)/.exec(content)?.[1];
        return undefined;
      },
    });

    await executeHandoff({
      handoffTarget: createOpenCodeHandoffTarget(session, baseDir),
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(statusAtPrompt, "planning-done");
    assert.ok(readFileSync(planPath, "utf-8").includes("status: executing"));
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].sessionID, "new-session-456");
    assert.equal(promptCalls[0].delivery, "queue");
    assert.ok(promptCalls[0].text.includes(planPath));

    cleanupPlan(planPath);
  });

  it("leaves plan untouched on prompt failure and allows retry", async () => {
    const sessionID = `test-fail-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const before = readFileSync(planPath, "utf-8");

    const failing = makeSession({
      prompt: async () => {
        throw new Error("delivery network error");
      },
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget: createOpenCodeHandoffTarget(failing.session, baseDir),
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /delivery network error/,
    );
    assert.equal(readFileSync(planPath, "utf-8"), before);

    const ok = makeSession();
    await executeHandoff({
      handoffTarget: createOpenCodeHandoffTarget(ok.session, baseDir),
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });
    assert.ok(readFileSync(planPath, "utf-8").includes("status: executing"));

    cleanupPlan(planPath);
  });

  it("rejects when session.prompt is unavailable", async () => {
    const sessionID = `test-no-prompt-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { session } = makeSession({ prompt: undefined });

    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget: createOpenCodeHandoffTarget(session, baseDir),
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /session\.prompt is not available/,
    );
    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: planning-done"),
    );

    cleanupPlan(planPath);
  });

  it("emits info toast confirmation after selectSession without calling session.synthetic, and absorbs toast failure", async () => {
    const sessionID = `test-confirm-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    let syntheticCalled = false;
    const { session } = makeSession();
    (session as Record<string, unknown>).synthetic = async () => {
      syntheticCalled = true;
    };
    const { emitter, selected, toasts, order } = makeEmitter();

    await executeHandoff({
      handoffTarget: createOpenCodeHandoffTarget(session, baseDir, emitter),
      agent: "beta",
      sessionID,
      directory: baseDir,
    });

    assert.equal(syntheticCalled, false);
    assert.deepEqual(order, ["selectSession", "toast"]);
    assert.deepEqual(selected, [{ sessionID: "new-session-456" }]);
    assert.deepEqual(toasts, [
      {
        message: "Plan handed off to beta.",
        variant: "info",
        sessionID: "new-session-456",
      },
    ]);
    cleanupPlan(planPath);

    const { planPath: plan2, baseDir: base2 } = createPlanFile("planning-done");
    const { emitter: failToastEmitter } = makeEmitter(async () => {
      throw new Error("toast failed");
    });
    await assert.doesNotReject(
      executeHandoff({
        handoffTarget: createOpenCodeHandoffTarget(
          session,
          base2,
          failToastEmitter,
        ),
        agent: EXECUTOR,
        sessionID,
        directory: base2,
      }),
    );
    cleanupPlan(plan2);
  });
});

describe("OpenCode V2 handoff target — TUI focus", () => {
  it("emits selectSession via rpcEmitter and no-ops when emitter is absent", async () => {
    const sessionID = `test-focus-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { session } = makeSession();
    const { emitter, selected } = makeEmitter();

    await executeHandoff({
      handoffTarget: createOpenCodeHandoffTarget(session, baseDir, emitter),
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });
    assert.deepEqual(selected, [{ sessionID: "new-session-456" }]);
    cleanupPlan(planPath);

    const { planPath: plan2, baseDir: base2 } = createPlanFile("planning-done");
    await assert.doesNotReject(
      executeHandoff({
        handoffTarget: createOpenCodeHandoffTarget(session, base2),
        agent: EXECUTOR,
        sessionID,
        directory: base2,
      }),
    );
    cleanupPlan(plan2);
  });
});
