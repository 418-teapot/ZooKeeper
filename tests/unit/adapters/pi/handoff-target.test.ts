import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createPiHandoffTarget } from "../../../../src/adapters/pi/handoff-target.js";
import {
  createPiHandoffIdentity,
  createSwitchOpsStore,
  type PiSwitchState,
} from "../../../../src/adapters/pi/switch-host.js";
import { executeHandoff } from "../../../../src/core/handoff.js";
import { buildPlanReference } from "../../../../src/core/plan.js";
import { SessionAgentRegistry } from "../../../../src/core/session/agent.js";
import {
  _getBufferForTesting,
  _resetForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { cleanupPlan, createPlanFile } from "../../../testkits/plans.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

function tmpDir(): string {
  return makeTmpDir("zoo-handoff-target-pi");
}

let _loggerDir: string;

beforeEach(() => {
  _resetForTesting();
  _loggerDir = tmpDir();
  initLogger("pi", { logDir: _loggerDir });
});

afterEach(() => {
  _resetForTesting();
  try {
    rmSync(_loggerDir, { recursive: true, force: true });
  } catch {}
});

const EXECUTOR = "alpha";

function handoffIdentity(): {
  identity: ReturnType<typeof createPiHandoffIdentity>;
  state: PiSwitchState;
} {
  const state: PiSwitchState = {
    sessionAgents: new SessionAgentRegistry(),
    switchOps: createSwitchOpsStore(),
  };
  return { identity: createPiHandoffIdentity(state), state };
}

function fakeCommandCtx(overrides?: {
  cancelled?: boolean;
  sendError?: Error;
  newSessionError?: Error;
  sendTurn?: Promise<unknown>;
}): {
  ctx: any;
  newSessionOptions: any[];
  sentUserMessages: string[];
} {
  const newSessionOptions: any[] = [];
  const sentUserMessages: string[] = [];
  const ctx = {
    newSession: (options: any) => {
      newSessionOptions.push(options);
      if (overrides?.newSessionError) {
        return Promise.reject(overrides.newSessionError);
      }
      if (options?.withSession) {
        return Promise.resolve({
          cancelled: false,
        }).then(async () => {
          const newCtx = {
            sendUserMessage: (content: string) => {
              sentUserMessages.push(content);
              if (overrides?.sendError) {
                return Promise.reject(overrides.sendError);
              }
              if (overrides?.sendTurn) {
                return overrides.sendTurn;
              }
              return Promise.resolve(undefined);
            },
          };
          await options.withSession(newCtx);
          return { cancelled: overrides?.cancelled === true };
        });
      }
      return Promise.resolve({ cancelled: overrides?.cancelled === true });
    },
  };
  return { ctx, newSessionOptions, sentUserMessages };
}

describe("pi handoff target — create and install", () => {
  it("create validates newSession and carries the parentage", async () => {
    const sessionID = `test-create-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx, newSessionOptions, sentUserMessages } = fakeCommandCtx();
    const cmdCtx = ctx;

    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => cmdCtx,
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(newSessionOptions.length, 1);
    assert.equal(newSessionOptions[0].parentSession, sessionID);
    assert.equal(sentUserMessages.length, 1);
    assert.ok(sentUserMessages[0].includes(planPath));

    cleanupPlan(planPath);
  });

  it("resolves the command context of the parentage session", async () => {
    const sessionID = `test-scope-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx();
    const asked: string[] = [];

    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: (id) => {
        asked.push(id);
        return ctx;
      },
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.deepEqual(asked, [sessionID, sessionID]);

    cleanupPlan(planPath);
  });

  it("throws fail-closed when the command ctx lacks newSession", async () => {
    const sessionID = `test-no-api-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");

    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ({}),
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /newSession/,
    );
    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: planning-done"),
    );

    cleanupPlan(planPath);
  });
});

describe("pi handoff target — setPrimary", () => {
  it("calls setPrimary with the executor the handoff carried", async () => {
    const sessionID = `test-primary-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx();

    const { identity, state } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(state.sessionAgents.resolve(sessionID), EXECUTOR);

    cleanupPlan(planPath);
  });

  it("switches to whichever executor the individual handoff carried", async () => {
    const sessionID = `test-primary-dynamic-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx();

    const { identity, state } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: "beta",
      sessionID,
      directory: baseDir,
    });

    assert.equal(state.sessionAgents.resolve(sessionID), "beta");

    cleanupPlan(planPath);
  });
});

describe("pi handoff target — deliver semantics", () => {
  it("delivers the plan reference through the withSession callback", async () => {
    const sessionID = `test-deliver-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx, sentUserMessages } = fakeCommandCtx();

    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(sentUserMessages.length, 1);
    assert.ok(sentUserMessages[0].includes("Plan file:"));

    cleanupPlan(planPath);
  });

  it("deliver resolves without waiting for the first turn (fire-and-forget)", async () => {
    const sessionID = `test-deliver-faf-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");

    let releaseTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let turnHeld = true;
    void turn.then(() => {
      turnHeld = false;
    });

    const { ctx, sentUserMessages } = fakeCommandCtx({ sendTurn: turn });
    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });

    const handoff = executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });
    const settled = Promise.race([
      handoff.then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("pending"), 20),
      ),
    ]);

    assert.equal(await settled, "resolved");
    assert.equal(turnHeld, true, "the first turn must still be in flight");

    assert.equal(sentUserMessages.length, 1);
    assert.equal(sentUserMessages[0], buildPlanReference(planPath));
    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: executing"),
      "markExecuting must run before the first turn can edit the plan file",
    );

    releaseTurn();
    await turn;

    cleanupPlan(planPath);
  });

  it("async sendUserMessage rejection → warn only, plan still marked executing", async () => {
    const sessionID = `test-send-fail-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");

    let rejectTurn!: (err: Error) => void;
    const turn = new Promise<void>((_resolve, reject) => {
      rejectTurn = reject;
    });

    const { ctx, sentUserMessages } = fakeCommandCtx({ sendTurn: turn });
    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });

    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });
    assert.equal(sentUserMessages.length, 1);

    rejectTurn(new Error("first turn crashed"));
    await turn.catch(() => {});
    const warns = _getBufferForTesting().filter(
      (entry) =>
        entry.event === "deliver_async_failed" && entry.level === "warn",
    );
    assert.equal(warns.length, 1);
    assert.ok(String(warns[0].error).includes("first turn crashed"));

    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: executing"),
      "the async failure must not roll back markExecuting",
    );

    cleanupPlan(planPath);
  });

  it("cancelled replacement → throws and leaves the plan untouched", async () => {
    const sessionID = `test-cancel-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx({ cancelled: true });

    const { identity } = handoffIdentity();
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /cancelled/,
    );
    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: planning-done"),
    );

    cleanupPlan(planPath);
  });

  it("publishes the executor for the replacement session's bind-time events", async () => {
    const sessionID = `test-pending-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx();
    const { identity, state } = handoffIdentity();

    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });

    assert.equal(
      state.switchOps.claim("sess-replacement", {
        reason: "new",
        parentSession: sessionID,
      }),
      EXECUTOR,
    );

    cleanupPlan(planPath);
  });

  it("drops the published executor when the replacement is cancelled", async () => {
    const sessionID = `test-pending-cancel-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx({ cancelled: true });
    const { identity, state } = handoffIdentity();

    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /cancelled/,
    );
    assert.equal(
      state.switchOps.claim(sessionID, {
        reason: "new",
        parentSession: sessionID,
      }),
      undefined,
      "a cancelled replacement publishes no target to claim",
    );

    cleanupPlan(planPath);
  });

  it("a cancelled handoff drops the operations it opened", async () => {
    const sessionID = `test-cancel-trim-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx({ cancelled: true });
    const { identity, state } = handoffIdentity();
    state.switchOps.begin("sess-stale");
    state.switchOps.stash({ activeTools: ["lynx"] });

    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /cancelled/,
    );

    assert.equal(
      state.switchOps.claim(sessionID, { reason: "new", parentSession: "x" }),
      undefined,
    );
    assert.equal(state.switchOps.drain(sessionID), undefined);

    cleanupPlan(planPath);
  });

  it("a throwing replacement drops the operations it opened", async () => {
    const sessionID = `test-throw-trim-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx({ newSessionError: new Error("boom") });
    const { identity, state } = handoffIdentity();
    state.switchOps.begin("sess-stale");
    state.switchOps.stash({ activeTools: ["lynx"] });

    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /boom/,
    );

    assert.equal(
      state.switchOps.claim(sessionID, { reason: "new", parentSession: "x" }),
      undefined,
    );
    assert.equal(state.switchOps.drain(sessionID), undefined);

    cleanupPlan(planPath);
  });

  it("cancelled replacement restores the previous primary", async () => {
    const sessionID = `test-cancel-rollback-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx({ cancelled: true });

    const { identity, state } = handoffIdentity();
    state.sessionAgents.bind(sessionID, "mola");

    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /cancelled/,
    );
    assert.equal(state.sessionAgents.resolve(sessionID), "mola");

    cleanupPlan(planPath);
  });

  it("throwing newSession restores the previous primary and rethrows", async () => {
    const sessionID = `test-throw-rollback-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const boom = new Error("session runtime exploded");
    const { ctx } = fakeCommandCtx({ newSessionError: boom });

    const { identity, state } = handoffIdentity();
    state.sessionAgents.bind(sessionID, "mola");
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await assert.rejects(
      () =>
        executeHandoff({
          handoffTarget,
          agent: EXECUTOR,
          sessionID,
          directory: baseDir,
        }),
      /session runtime exploded/,
    );
    assert.equal(state.sessionAgents.resolve(sessionID), "mola");

    cleanupPlan(planPath);
  });

  it("successful handoff keeps the executor primary (no rollback)", async () => {
    const sessionID = `test-success-primary-${Date.now()}`;
    const { planPath, baseDir } = createPlanFile("planning-done");
    const { ctx } = fakeCommandCtx();

    const { identity, state } = handoffIdentity();
    state.sessionAgents.bind(sessionID, "mola");

    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: () => ctx,
      identity,
    });
    await executeHandoff({
      handoffTarget,
      agent: EXECUTOR,
      sessionID,
      directory: baseDir,
    });
    assert.equal(state.sessionAgents.resolve(sessionID), EXECUTOR);

    cleanupPlan(planPath);
  });
});

describe("pi handoff target — concurrent handoffs", () => {
  it("keeps two interleaved handoffs' parentage and identity apart", async () => {
    const sessionA = `test-concurrent-a-${Date.now()}`;
    const sessionB = `test-concurrent-b-${Date.now()}`;
    const planA = createPlanFile("planning-done");
    const planB = createPlanFile("planning-done");
    const fakeA = fakeCommandCtx();
    const fakeB = fakeCommandCtx();
    const bySession = new Map<string, unknown>([
      [sessionA, fakeA.ctx],
      [sessionB, fakeB.ctx],
    ]);

    const { identity, state } = handoffIdentity();
    state.sessionAgents.bind(sessionA, "mola");
    state.sessionAgents.bind(sessionB, "mola");
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: (id) =>
        bySession.get(id) as ReturnType<typeof fakeCommandCtx>["ctx"],
      identity,
    });

    await Promise.all([
      executeHandoff({
        handoffTarget,
        agent: "alpha",
        sessionID: sessionA,
        directory: planA.baseDir,
      }),
      executeHandoff({
        handoffTarget,
        agent: "beta",
        sessionID: sessionB,
        directory: planB.baseDir,
      }),
    ]);

    assert.deepEqual(
      fakeA.newSessionOptions.map((options) => options.parentSession),
      [sessionA],
    );
    assert.deepEqual(
      fakeB.newSessionOptions.map((options) => options.parentSession),
      [sessionB],
    );
    assert.equal(fakeA.sentUserMessages.length, 1);
    assert.ok(fakeA.sentUserMessages[0].includes(planA.planPath));
    assert.equal(fakeB.sentUserMessages.length, 1);
    assert.ok(fakeB.sentUserMessages[0].includes(planB.planPath));
    assert.equal(state.sessionAgents.resolve(sessionA), "alpha");
    assert.equal(state.sessionAgents.resolve(sessionB), "beta");
    assert.ok(
      readFileSync(planA.planPath, "utf-8").includes("status: executing"),
    );
    assert.ok(
      readFileSync(planB.planPath, "utf-8").includes("status: executing"),
    );

    cleanupPlan(planA.planPath);
    cleanupPlan(planB.planPath);
  });

  it("a cancelled handoff rolls back only its own session's identity", async () => {
    const cancelledSession = `test-concurrent-cancel-${Date.now()}`;
    const okSession = `test-concurrent-ok-${Date.now()}`;
    const cancelledPlan = createPlanFile("planning-done");
    const okPlan = createPlanFile("planning-done");
    const cancelledFake = fakeCommandCtx({ cancelled: true });
    const okFake = fakeCommandCtx();
    const bySession = new Map<string, unknown>([
      [cancelledSession, cancelledFake.ctx],
      [okSession, okFake.ctx],
    ]);

    const { identity, state } = handoffIdentity();
    state.sessionAgents.bind(cancelledSession, "mola");
    state.sessionAgents.bind(okSession, "mola");
    const handoffTarget = createPiHandoffTarget({
      getCommandCtx: (id) =>
        bySession.get(id) as ReturnType<typeof fakeCommandCtx>["ctx"],
      identity,
    });

    const [cancelled, ok] = await Promise.allSettled([
      executeHandoff({
        handoffTarget,
        agent: "alpha",
        sessionID: cancelledSession,
        directory: cancelledPlan.baseDir,
      }),
      executeHandoff({
        handoffTarget,
        agent: "beta",
        sessionID: okSession,
        directory: okPlan.baseDir,
      }),
    ]);

    assert.equal(cancelled.status, "rejected");
    assert.equal(ok.status, "fulfilled");
    assert.equal(state.sessionAgents.resolve(cancelledSession), "mola");
    assert.equal(state.sessionAgents.resolve(okSession), "beta");
    assert.ok(
      readFileSync(cancelledPlan.planPath, "utf-8").includes(
        "status: planning-done",
      ),
    );
    assert.ok(
      readFileSync(okPlan.planPath, "utf-8").includes("status: executing"),
    );
    cleanupPlan(cancelledPlan.planPath);
    cleanupPlan(okPlan.planPath);
  });
});
