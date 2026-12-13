import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AntigravityRuntimeState,
  compileAntigravityBundle,
} from "../../src/antigravity.js";
import { initPluginLogger } from "../../src/core/config-parse.js";
import { buildPlugin } from "../../src/opencode.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../src/utils/logger.js";
import { createFakeOpenCodeContext } from "../testkits/opencode-v2.js";
import {
  mockApi,
  piScope,
  resetPiTestState,
  startPi,
} from "../testkits/pi-wiring.js";

afterEach(() => {
  resetPiTestState();
});

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const PROFILE = {
  agents: ["mola"],
  skills: ["wiki-query"],
  hooks: ["subagent-delegation"],
  tools: ["compress"],
  commands: ["go"],
};

const RAW: Record<string, unknown> = {
  mode: "poly",
  profile: PROFILE,
  agents: { mola: { mode: "primary" } },
};

interface Reason {
  readonly orchestrator: unknown;
  readonly cause: unknown;
  readonly primaries: unknown;
}

interface Observed {
  readonly capabilities: readonly string[];
  readonly resident: readonly string[];
  readonly reason: Reason | null;
}

async function observe(
  body: () => Promise<{
    capabilities: readonly string[];
    resident: readonly string[];
    cleanup?: () => Promise<void>;
  }>,
): Promise<Observed> {
  _resetForTesting();
  const { capabilities, resident, cleanup } = await body();
  const entry = _getBufferForTesting().find(
    (e) => e.event === "selection_invalid",
  );
  await cleanup?.();
  const reason =
    entry === undefined
      ? null
      : {
          orchestrator: entry.orchestrator,
          cause: entry.cause,
          primaries: entry.primaries,
        };
  return { capabilities, resident, reason };
}

function observeOpenCode(raw: Record<string, unknown>): Promise<Observed> {
  return observe(async () => {
    const capabilities: string[] = [];
    const resident: string[] = [];
    const fake = createFakeOpenCodeContext({
      agents: { mola: { mode: "primary" } },
      onAgentTransform: () => capabilities.push("agent:transform"),
      onSkillTransform: () => capabilities.push("skill:transform"),
      onToolTransform: () => capabilities.push("tool:transform"),
      onCommandTransform: () => capabilities.push("command:transform"),
      onHookRegister: (name) => {
        if (name === "session:context") {
          resident.push(name);
        } else {
          capabilities.push(name);
        }
      },
    });
    const plugin = await buildPlugin(fake.ctx, {}, raw);
    if (fake.getRpcHandlers()) resident.push("rpc");
    if (fake.isEventSubscribed()) resident.push("event");
    return {
      capabilities,
      resident,
      cleanup: () => plugin.cleanup(),
    };
  });
}

function observePi(raw: Record<string, unknown>): Promise<Observed> {
  return observe(async () => {
    initPluginLogger({}, "pi");
    const api = mockApi();
    await startPi(piScope({}, raw), api as any);
    return {
      capabilities: [
        ...api.tools.map((tool) => (tool as { name: string }).name),
        ...api.commands.map((command) => command.name),
      ],
      resident: [
        ...(Object.keys(api.handlers).length > 0 ? ["event-handlers"] : []),
        ...api.renderers.map((entry) => entry.customType),
      ],
    };
  });
}

function observeAntigravity(raw: Record<string, unknown>): Promise<Observed> {
  return observe(async () => {
    initPluginLogger({}, "antigravity");
    const plan = await compileAntigravityBundle({
      projectDir: REPO_ROOT,
      runtimeState: raw as unknown as AntigravityRuntimeState,
      tierMap: null,
      version: null,
    });
    return {
      capabilities: [...Object.keys(plan.writes), ...Object.keys(plan.copies)],
      resident: [],
    };
  });
}

describe("host contract — disabled selection", () => {
  it("closes every profile-driven capability on all hosts", async () => {
    const openCode = await observeOpenCode({});
    const pi = await observePi({});
    const antigravity = await observeAntigravity({});

    assert.deepEqual(openCode.capabilities, []);
    assert.deepEqual(pi.capabilities, []);
    assert.deepEqual(antigravity.capabilities, []);
    assert.deepEqual(openCode.resident, ["session:context", "rpc", "event"]);
    assert.ok(pi.resident.includes("zoo-notice"));
    assert.ok(pi.resident.includes("event-handlers"));
  });

  it("records no invalid reason on any host", async () => {
    const openCode = await observeOpenCode({});
    const pi = await observePi({});
    const antigravity = await observeAntigravity({});

    assert.equal(openCode.reason, null);
    assert.equal(pi.reason, null);
    assert.equal(antigravity.reason, null);
  });
});

describe("host contract — invalid selection (orchestrator not enabled)", () => {
  it("closes every profile-driven capability on all hosts", async () => {
    const openCode = await observeOpenCode(RAW);
    const pi = await observePi(RAW);
    const antigravity = await observeAntigravity(RAW);

    assert.deepEqual(openCode.capabilities, []);
    assert.deepEqual(pi.capabilities, []);
    assert.deepEqual(antigravity.capabilities, []);
    assert.deepEqual(openCode.resident, ["session:context", "rpc", "event"]);
    assert.ok(pi.resident.includes("zoo-notice"));
    assert.ok(pi.resident.includes("event-handlers"));
  });

  it("records the same structured reason on all hosts", async () => {
    const openCode = await observeOpenCode(RAW);
    const pi = await observePi(RAW);
    const antigravity = await observeAntigravity(RAW);

    const expected: Reason = {
      orchestrator: "dolphin",
      cause: "not-enabled",
      primaries: ["mola"],
    };
    assert.deepEqual(openCode.reason, expected);
    assert.deepEqual(pi.reason, expected);
    assert.deepEqual(antigravity.reason, expected);
    assert.deepEqual(openCode.reason, pi.reason);
  });
});
