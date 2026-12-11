import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { unit } from "../../../../src/commands/switch/index.js";
import { applySwitch } from "../../../../src/commands/switch/switch.js";
import type { ModeProfile } from "../../../../src/core/config-types.js";
import type { SwitchHost } from "../../../../src/core/ports/switch.js";
import type { ToolHost } from "../../../../src/core/ports/tool-host.js";
import {
  type CommandUnitDescriptor,
  definePromptAgent,
} from "../../../../src/core/unit.js";
import {
  _getBufferForTesting,
  _resetForTesting as _resetLoggerForTesting,
  initLogger,
} from "../../../../src/utils/logger.js";
import { composeForTest, facts } from "../../../testkits/compose.js";

let _loggerDir: string;

beforeEach(() => {
  _loggerDir = join(tmpdir(), `switch-log-${Date.now()}-${Math.random()}`);
  mkdirSync(_loggerDir, { recursive: true });
  initLogger("pi", { logDir: _loggerDir });
});

afterEach(() => {
  _resetLoggerForTesting();
  try {
    rmSync(_loggerDir, { recursive: true, force: true });
  } catch {}
});

interface SwitchCall {
  sessionID: string;
  name: string;
  deniedTools: readonly string[];
}

function mockHost(
  initialPrimaries: Record<string, string> = {},
  overrides: Partial<SwitchHost> = {},
): {
  host: SwitchHost;
  calls: SwitchCall[];
  setPrimary: (sessionID: string, name: string | undefined) => void;
} {
  const primaries = new Map<string, string>(Object.entries(initialPrimaries));
  const calls: SwitchCall[] = [];
  const host: SwitchHost = {
    getPrimary: (sessionID) => primaries.get(sessionID),
    switchPrimary: async (sessionID, name, deniedTools) => {
      calls.push({ sessionID, name, deniedTools });
      primaries.set(sessionID, name);
      return { removed: [] };
    },
    ...overrides,
  };
  return {
    host,
    calls,
    setPrimary: (sessionID, name) => {
      if (name === undefined) primaries.delete(sessionID);
      else primaries.set(sessionID, name);
    },
  };
}

function makeDeps(
  overrides: Partial<Parameters<CommandUnitDescriptor["create"]>[0]> = {},
): Parameters<CommandUnitDescriptor["create"]>[0] {
  return {
    limits: {},
    contextConfig: {},
    directory: "/tmp/zoo",
    resolveAgent: () => undefined,
    ...overrides,
  };
}

function makeUses(
  primaries: string[],
): Parameters<CommandUnitDescriptor["create"]>[1] {
  return facts({ primaries });
}

describe("switch unit — command set follows the selection", () => {
  it("contributes one /<agent> command per selected primary", () => {
    const { host } = mockHost();
    const contributions = unit.create(
      makeDeps({ switchHost: host }),
      makeUses(["dolphin", "mola"]),
    );
    assert.equal(contributions.kind, "command");
    assert.deepEqual(contributions.commands.map((c) => c.name).sort(), [
      "dolphin",
      "mola",
    ]);
  });

  it("marks every /<agent> command as replacing the session", () => {
    const { host } = mockHost();
    const contributions = unit.create(
      makeDeps({ switchHost: host }),
      makeUses(["dolphin", "mola"]),
    );

    assert.deepEqual(
      contributions.commands.map((command) => command.replacesSession),
      [true, true],
    );
  });

  it("keeps the primaries in the selection's order", () => {
    const { host } = mockHost();
    const contributions = unit.create(
      makeDeps({ switchHost: host }),
      makeUses(["mola", "dolphin"]),
    );
    assert.deepEqual(
      contributions.commands.map((c) => c.name),
      ["mola", "dolphin"],
    );
  });

  it("contributes zero commands for an empty primary set (fail-closed)", () => {
    const { host } = mockHost();
    const contributions = unit.create(
      makeDeps({ switchHost: host }),
      makeUses([]),
    );
    assert.equal(contributions.kind, "command");
    assert.deepEqual(contributions.commands, []);
  });

  it("derives its commands from the selection, not the raw profile", () => {
    const { host } = mockHost();
    const profile: ModeProfile = {
      name: "test",
      agents: ["dolphin", "mola", "beaver"],
      skills: [],
      hooks: [],
      tools: [],
      commands: ["switch"],
    };
    const result = composeForTest(
      profile,
      [
        definePromptAgent("dolphin", ""),
        definePromptAgent("mola", ""),
        definePromptAgent("beaver", ""),
        unit,
      ],
      makeDeps({ switchHost: host }),
      { dolphin: "primary", mola: "primary", beaver: "subagent" },
    );
    assert.deepEqual(Object.keys(result.commands), ["dolphin", "mola"]);
  });

  it("is skipped by the composition when the switch host is absent", () => {
    const profile: ModeProfile = {
      name: "test",
      agents: [],
      skills: [],
      hooks: [],
      tools: [],
      commands: ["switch"],
    };
    const result = composeForTest(
      profile,
      [unit],
      makeDeps({ agentModes: { dolphin: "primary" } }),
    );
    assert.deepEqual(result.commands, {});
    assert.deepEqual(result.report.skipped, [
      { name: "switch", missing: ["switchHost"] },
    ]);
  });
});

describe("switch unit — primary switch delegation", () => {
  it("delegates to switchPrimary with deniedTools and logs primary_switched", async () => {
    const { host, calls } = mockHost(
      { "sess-switch": "mola" },
      {
        switchPrimary: async (sessionID, name, deniedTools) => {
          calls.push({ sessionID, name, deniedTools });
          return { removed: ["webfetch"] };
        },
      },
    );
    const contributions = unit.create(
      makeDeps({
        switchHost: host,
        agentModes: { dolphin: "primary", mola: "primary" },
        agentPermissions: { dolphin: ["webfetch", "websearch"] },
      }),
      makeUses(["dolphin", "mola"]),
    );
    const dolphin = contributions.commands.find((c) => c.name === "dolphin");
    assert.ok(dolphin, "dolphin switch command must exist");

    await dolphin.handle({
      command: "dolphin",
      sessionID: "sess-switch",
      arguments: "",
    });

    assert.deepEqual(calls, [
      {
        sessionID: "sess-switch",
        name: "dolphin",
        deniedTools: ["webfetch", "websearch"],
      },
    ]);
    const entries = _getBufferForTesting().filter(
      (entry) => entry.event === "primary_switched",
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.hook, "switch-command");
    assert.equal(entries[0]?.sessionId, "sess-switch");
    assert.equal(entries[0]?.from, "mola");
    assert.equal(entries[0]?.to, "dolphin");
    assert.deepEqual(entries[0]?.removed, ["webfetch"]);
  });

  it("delegates when the session has no previous primary", async () => {
    const { host, calls } = mockHost();
    await applySwitch("dolphin", [], host, "sess-new");

    assert.deepEqual(calls, [
      { sessionID: "sess-new", name: "dolphin", deniedTools: [] },
    ]);
    assert.equal(host.getPrimary("sess-new"), "dolphin");
    const entries = _getBufferForTesting().filter(
      (entry) => entry.event === "primary_switched",
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.from, undefined);
    assert.equal(entries[0]?.to, "dolphin");
    assert.deepEqual(entries[0]?.removed, []);
  });

  it("same-agent switch is a no-op: skips switchPrimary and logs skipped", async () => {
    const { host, calls } = mockHost({ sess: "dolphin" });
    await applySwitch("dolphin", ["webfetch"], host, "sess");

    assert.deepEqual(calls, []);
    assert.equal(host.getPrimary("sess"), "dolphin");
    const entries = _getBufferForTesting().filter(
      (entry) => entry.event === "primary_switched",
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.name, "dolphin");
    assert.equal(entries[0]?.skipped, true);
  });

  it("propagates errors thrown by switchPrimary without logging primary_switched", async () => {
    const { host } = mockHost(
      { sess: "mola" },
      {
        switchPrimary: async () => {
          throw new Error("switch failed");
        },
      },
    );

    await assert.rejects(
      () => applySwitch("dolphin", ["webfetch"], host, "sess"),
      /switch failed/,
    );
    assert.equal(host.getPrimary("sess"), "mola");
    const entries = _getBufferForTesting().filter(
      (entry) => entry.event === "primary_switched",
    );
    assert.deepEqual(entries, []);
  });

  it("command handler catches switchPrimary errors and notifies via toolHost", async () => {
    const notifications: Array<{ sessionID: string; message: string }> = [];
    const toolHost: ToolHost = {
      notify: async (sessionID, message) => {
        notifications.push({ sessionID, message });
      },
    };
    const { host } = mockHost(
      { "sess-err": "mola" },
      {
        switchPrimary: async () => {
          throw new Error("cancelled by user");
        },
      },
    );
    const contributions = unit.create(
      makeDeps({ switchHost: host, toolHost }),
      makeUses(["dolphin", "mola"]),
    );
    const dolphin = contributions.commands.find((c) => c.name === "dolphin");
    assert.ok(dolphin);

    await dolphin.handle({
      command: "dolphin",
      sessionID: "sess-err",
      arguments: "",
    });

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.sessionID, "sess-err");
    assert.match(notifications[0]?.message ?? "", /cancelled by user/);
  });
});
