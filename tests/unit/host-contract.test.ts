import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { initPluginLogger } from "../../src/core/config-parse.js";
import { buildPlugin } from "../../src/opencode.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../src/utils/logger.js";
import {
  mockApi,
  piScope,
  resetPiTestState,
  startPi,
} from "../testkits/pi-wiring.js";

afterEach(() => {
  resetPiTestState();
});

const PROFILE = {
  agents: ["mola"],
  skills: ["wiki-query"],
  hooks: ["subagent-delegation"],
  tools: ["compress"],
  commands: ["go"],
};

const ZOO: Record<string, unknown> = { mode: { poly: PROFILE } };

const RAW: Record<string, unknown> = { agent: { mola: { mode: "primary" } } };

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
  }>,
): Promise<Observed> {
  _resetForTesting();
  const { capabilities, resident } = await body();
  const entry = _getBufferForTesting().find(
    (e) => e.event === "selection_invalid",
  );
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

const OPENCODE_CAPABILITY_KEYS = [
  "tool.definition",
  "tool",
  "tool.execute.before",
  "tool.execute.after",
  "experimental.chat.messages.transform",
  "experimental.text.complete",
  "command.execute.before",
] as const;

const OPENCODE_RESIDENT_KEYS = [
  "config",
  "dispose",
  "event",
  "experimental.chat.system.transform",
] as const;

function observeOpenCode(
  zoo: Record<string, unknown>,
  agentTable: Record<string, unknown>,
): Promise<Observed> {
  return observe(async () => {
    const client = {
      config: { get: async () => ({ data: { agent: agentTable } }) },
    };
    const plugin = (await buildPlugin({ client }, zoo, RAW)) as Record<
      string,
      any
    >;
    return {
      capabilities: OPENCODE_CAPABILITY_KEYS.filter(
        (key) => typeof plugin[key] === "function",
      ),
      resident: OPENCODE_RESIDENT_KEYS.filter(
        (key) => typeof plugin[key] === "function",
      ),
    };
  });
}

function observePi(zoo: Record<string, unknown>): Promise<Observed> {
  return observe(async () => {
    initPluginLogger(zoo, "pi");
    const api = mockApi();
    await startPi(piScope(zoo, RAW), api as any);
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

describe("host contract — disabled selection", () => {
  it("closes every profile-driven capability on both hosts", async () => {
    const openCode = await observeOpenCode({}, {});
    const pi = await observePi({});

    assert.deepEqual(openCode.capabilities, []);
    assert.deepEqual(pi.capabilities, []);
    assert.deepEqual(openCode.resident, [...OPENCODE_RESIDENT_KEYS]);
    assert.ok(pi.resident.includes("zoo-notice"));
    assert.ok(pi.resident.includes("event-handlers"));
  });

  it("records no invalid reason on either host", async () => {
    const openCode = await observeOpenCode({}, {});
    const pi = await observePi({});

    assert.equal(openCode.reason, null);
    assert.equal(pi.reason, null);
  });
});

describe("host contract — invalid selection (orchestrator not enabled)", () => {
  it("closes every profile-driven capability on both hosts", async () => {
    const openCode = await observeOpenCode(ZOO, {
      mola: { mode: "primary" },
    });
    const pi = await observePi(ZOO);

    assert.deepEqual(openCode.capabilities, []);
    assert.deepEqual(pi.capabilities, []);
    assert.deepEqual(openCode.resident, [...OPENCODE_RESIDENT_KEYS]);
    assert.ok(pi.resident.includes("zoo-notice"));
    assert.ok(pi.resident.includes("event-handlers"));
  });

  it("records the same structured reason on both hosts", async () => {
    const openCode = await observeOpenCode(ZOO, {
      mola: { mode: "primary" },
    });
    const pi = await observePi(ZOO);

    const expected: Reason = {
      orchestrator: "dolphin",
      cause: "not-enabled",
      primaries: ["mola"],
    };
    assert.deepEqual(openCode.reason, expected);
    assert.deepEqual(pi.reason, expected);
    assert.deepEqual(openCode.reason, pi.reason);
  });
});
