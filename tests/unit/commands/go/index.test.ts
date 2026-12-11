import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { unit } from "../../../../src/commands/go/index.js";
import type { HandoffTarget } from "../../../../src/core/handoff.js";
import type { CommandUnitDescriptor } from "../../../../src/core/unit.js";
import { _resetForTesting, initLogger } from "../../../../src/utils/logger.js";
import { facts } from "../../../testkits/compose.js";
import { cleanupPlan, createPlanFile } from "../../../testkits/plans.js";
import { makeTmpDir } from "../../../testkits/tmp.js";

const EXECUTOR = "alpha";

const SESSION_ID = "sess-go";

let _loggerDir: string;

beforeEach(() => {
  _resetForTesting();
  _loggerDir = makeTmpDir("zoo-go-unit");
  initLogger("opencode", { logDir: _loggerDir });
});

afterEach(() => {
  _resetForTesting();
  try {
    rmSync(_loggerDir, { recursive: true, force: true });
  } catch {}
});

function recordingTarget(): {
  target: HandoffTarget;
  createAgents: string[];
  installAgents: string[];
  deliverAgents: string[];
} {
  const createAgents: string[] = [];
  const installAgents: string[] = [];
  const deliverAgents: string[] = [];
  const target: HandoffTarget = {
    create: async (ctx) => {
      createAgents.push(ctx.agent);
      return {
        id: "ses-exec",
        agent: ctx.agent,
        parentage: ctx.parentage,
      };
    },
    installAgent: (session) => {
      installAgents.push(session.agent);
    },
    deliver: async (session) => {
      deliverAgents.push(session.agent);
    },
    focus: () => {},
  };
  return { target, createAgents, installAgents, deliverAgents };
}

function caps(
  target: HandoffTarget,
  directory: string,
): Parameters<CommandUnitDescriptor["create"]>[0] {
  return { handoffTarget: target, directory };
}

describe("/go unit — role-less selection", () => {
  it("contributes no command when the selection resolved no orchestrator", () => {
    const { target } = recordingTarget();
    const contributions = unit.create(caps(target, "/workspace"), facts());

    assert.equal(contributions.kind, "command");
    assert.deepEqual(contributions.commands, []);
  });
});

describe("/go unit — executor passthrough", () => {
  it("marks /go as replacing the session", () => {
    const { target } = recordingTarget();
    const contributions = unit.create(
      caps(target, "/workspace"),
      facts({ orchestrator: EXECUTOR }),
    );

    assert.equal(contributions.commands[0].replacesSession, true);
  });

  it("contributes /go and hands the resolved orchestrator to the handoff", async () => {
    const { target, createAgents, installAgents, deliverAgents } =
      recordingTarget();
    const { planPath, baseDir } = createPlanFile("planning-done");
    const contributions = unit.create(
      caps(target, baseDir),
      facts({ orchestrator: EXECUTOR }),
    );

    assert.equal(contributions.commands.length, 1);
    assert.equal(contributions.commands[0].name, "go");
    await contributions.commands[0].handle({
      command: "go",
      sessionID: SESSION_ID,
      arguments: "",
    });

    assert.deepEqual(createAgents, [EXECUTOR]);
    assert.deepEqual(installAgents, [EXECUTOR]);
    assert.deepEqual(deliverAgents, [EXECUTOR]);
    assert.ok(readFileSync(planPath, "utf-8").includes("status: executing"));

    cleanupPlan(planPath);
  });

  it("surfaces a handoff failure through the tool host instead of throwing", async () => {
    const notifications: string[] = [];
    const target: HandoffTarget = {
      create: async () => {
        throw new Error("session creation exploded");
      },
      installAgent: () => {},
      deliver: async () => {},
      focus: () => {},
    };
    const { planPath, baseDir } = createPlanFile("planning-done");
    const contributions = unit.create(
      {
        ...caps(target, baseDir),
        toolHost: {
          notify: async (_sessionId: string, text: string) => {
            notifications.push(text);
          },
        },
      },
      facts({ orchestrator: EXECUTOR }),
    );

    await contributions.commands[0].handle({
      command: "go",
      sessionID: SESSION_ID,
      arguments: "",
    });

    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].includes("session creation exploded"));
    assert.ok(
      readFileSync(planPath, "utf-8").includes("status: planning-done"),
    );

    cleanupPlan(planPath);
  });
});
