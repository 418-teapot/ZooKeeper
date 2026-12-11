import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { unit } from "../../../../src/commands/switch/index.js";
import { applySwitch } from "../../../../src/commands/switch/switch.js";
import type { ModeProfile } from "../../../../src/core/config-types.js";
import type { SwitchHost } from "../../../../src/core/ports/switch.js";
import {
  type CommandUnitDescriptor,
  definePromptAgent,
} from "../../../../src/core/unit.js";
import {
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

function mockHost(
  initialTools: string[] = [],
  overrides: Partial<SwitchHost> = {},
): {
  host: SwitchHost;
  calls: {
    newSession: Array<{ parentSession?: string }>;
    withSessionWidget: Array<[string, string[] | undefined]>;
    setActiveTools: string[][];
    order: string[];
  };
  hostCalls: {
    setActiveTools: string[][];
  };
  active: () => string[];
  primary: (sessionID: string) => string | undefined;
  newSessionCount: () => number;
} {
  const primaries = new Map<string, string>();
  const calls: {
    newSession: Array<{ parentSession?: string }>;
    withSessionWidget: Array<[string, string[] | undefined]>;
    setActiveTools: string[][];
    order: string[];
  } = {
    newSession: [],
    withSessionWidget: [],
    setActiveTools: [],
    order: [],
  };
  const hostCalls: {
    setActiveTools: string[][];
  } = {
    setActiveTools: [],
  };
  const baseline = [...initialTools];
  let active = [...initialTools];
  const host: SwitchHost = {
    getBaselineTools: () => [...baseline],
    setActiveTools: (names) => {
      hostCalls.setActiveTools.push(names);
    },
    getPrimary: (sessionID) => primaries.get(sessionID),
    setPrimary: (sessionID, name) => {
      calls.order.push(`setPrimary:${sessionID}:${name ?? "none"}`);
      if (name === undefined) primaries.delete(sessionID);
      else primaries.set(sessionID, name);
    },
    newSession: async (options) => {
      calls.order.push(`newSession:${options.parentSession ?? "none"}`);
      calls.newSession.push({ parentSession: options.parentSession });
      await options.withSession?.({
        setWidget: (key, lines) => calls.withSessionWidget.push([key, lines]),
        setActiveTools: (names) => {
          calls.setActiveTools.push(names);
          active = names;
        },
      });
      return { cancelled: false };
    },
    ...overrides,
  };
  return {
    host,
    calls,
    hostCalls,
    active: () => active,
    primary: (sessionID) => primaries.get(sessionID),
    newSessionCount: () => calls.newSession.length,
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

  it("is skipped by the composition when the pi switch host is absent (OpenCode)", () => {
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

describe("switch unit — new-session switch flow", () => {
  it("setPrimary runs BEFORE newSession; newSession parents to the current session id", async () => {
    const { host, calls, primary } = mockHost(["webfetch", "edit", "bash"]);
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

    host.setPrimary("sess-switch", "mola");
    calls.order.length = 0;
    await dolphin.handle({
      command: "dolphin",
      sessionID: "sess-switch",
      arguments: "",
    });

    assert.deepEqual(calls.order, [
      "setPrimary:sess-switch:dolphin",
      "newSession:sess-switch",
    ]);
    assert.equal(primary("sess-switch"), "dolphin");
    assert.deepEqual(calls.newSession, [{ parentSession: "sess-switch" }]);
  });

  it("trims tools and sets status inside withSession", async () => {
    const { host, calls } = mockHost(["webfetch", "edit", "bash"]);
    const contributions = unit.create(
      makeDeps({
        switchHost: host,
        agentModes: { dolphin: "primary", mola: "primary" },
        agentPermissions: { dolphin: ["webfetch", "websearch"] },
      }),
      makeUses(["dolphin", "mola"]),
    );
    const dolphin = contributions.commands.find((c) => c.name === "dolphin");
    assert.ok(dolphin);
    host.setPrimary("sess-switch", "mola");

    await dolphin.handle({
      command: "dolphin",
      sessionID: "sess-switch",
      arguments: "",
    });

    assert.deepEqual(calls.setActiveTools, [["edit", "bash"]]);
    assert.deepEqual(calls.withSessionWidget, [["zoo", ["dolphin"]]]);
  });

  it("leaves the active set unchanged when the target has no denies", async () => {
    const { host, calls } = mockHost(["webfetch", "edit"]);
    const contributions = unit.create(
      makeDeps({
        switchHost: host,
        agentModes: { dolphin: "primary", mola: "primary" },
        agentPermissions: { mola: [] },
      }),
      makeUses(["dolphin", "mola"]),
    );
    const mola = contributions.commands.find((c) => c.name === "mola");
    assert.ok(mola);
    host.setPrimary("sess-switch", "dolphin");
    await mola.handle({
      command: "mola",
      sessionID: "sess-switch",
      arguments: "",
    });
    assert.deepEqual(calls.setActiveTools, [["webfetch", "edit"]]);
    assert.equal(host.getPrimary("sess-switch"), "mola");
  });

  it("skips the tool trim when the baseline is unavailable", async () => {
    const { host, calls } = mockHost([], { getBaselineTools: () => undefined });
    host.setPrimary("sess", "mola");
    await applySwitch("dolphin", ["webfetch"], host, "sess");
    assert.deepEqual(calls.setActiveTools, [], "trim must be skipped");
    assert.deepEqual(calls.withSessionWidget, [["zoo", ["dolphin"]]]);
    assert.equal(host.getPrimary("sess"), "dolphin");
  });

  it("skips the tool trim when the baseline is an empty array (first-switch capture)", async () => {
    const { host, calls } = mockHost([], { getBaselineTools: () => [] });
    host.setPrimary("sess", "mola");
    await applySwitch("dolphin", ["webfetch"], host, "sess");
    assert.deepEqual(calls.setActiveTools, [], "trim must be skipped");
    assert.deepEqual(calls.withSessionWidget, [["zoo", ["dolphin"]]]);
    assert.equal(host.getPrimary("sess"), "dolphin");
  });

  it("same-agent switch is a no-op: no newSession call", async () => {
    const { host, calls } = mockHost(["webfetch", "edit"]);
    host.setPrimary("sess", "dolphin");
    await applySwitch("dolphin", ["webfetch"], host, "sess");
    assert.deepEqual(calls.newSession, [], "no replacement for the same agent");
    assert.deepEqual(calls.setActiveTools, []);
    assert.deepEqual(calls.withSessionWidget, []);
    assert.equal(host.getPrimary("sess"), "dolphin");
    assert.deepEqual(calls.order, ["setPrimary:sess:dolphin"]);
  });

  it("withSession touches ONLY the facade ops, never the process-level host API", async () => {
    const { host, calls, hostCalls } = mockHost(["webfetch", "edit", "bash"]);
    const contributions = unit.create(
      makeDeps({
        switchHost: host,
        agentModes: { dolphin: "primary", mola: "primary" },
        agentPermissions: { dolphin: ["webfetch", "websearch"] },
      }),
      makeUses(["dolphin", "mola"]),
    );
    const dolphin = contributions.commands.find((c) => c.name === "dolphin");
    assert.ok(dolphin);
    host.setPrimary("sess-switch", "mola");

    await dolphin.handle({
      command: "dolphin",
      sessionID: "sess-switch",
      arguments: "",
    });

    assert.deepEqual(calls.setActiveTools, [["edit", "bash"]]);
    assert.deepEqual(calls.withSessionWidget, [["zoo", ["dolphin"]]]);
    assert.deepEqual(hostCalls.setActiveTools, []);
  });

  it("cancelled replacement → rolls back the primary and throws", async () => {
    let withSessionRan = false;
    const { host, calls } = mockHost([], {
      newSession: async (options) => {
        withSessionRan = true;
        await options.withSession?.({
          setWidget: (key, lines) => calls.withSessionWidget.push([key, lines]),
          setActiveTools: (names) => calls.setActiveTools.push(names),
        });
        return { cancelled: true };
      },
    });
    host.setPrimary("sess", "mola");
    await assert.rejects(
      () => applySwitch("dolphin", ["webfetch"], host, "sess"),
      /cancelled/,
    );
    assert.equal(host.getPrimary("sess"), "mola");
    assert.equal(withSessionRan, true);
  });

  it("missing newSession API → error with no state change", async () => {
    const { host, calls } = mockHost(["webfetch", "edit"]);
    const { newSession: _omitted, ...bareHost } = host;
    host.setPrimary("sess", "mola");
    await assert.rejects(
      () =>
        applySwitch(
          "dolphin",
          ["webfetch"],
          bareHost as unknown as SwitchHost,
          "sess",
        ),
      /newSession/,
    );
    assert.equal(host.getPrimary("sess"), "mola", "primary must not change");
    assert.deepEqual(calls.setActiveTools, [], "no trim before the check");
    assert.deepEqual(calls.withSessionWidget, []);
  });
});

describe("applySwitch — new-session flow", () => {
  it("removes only the denied tools and keeps the rest in the new session", async () => {
    const { host, calls } = mockHost(["a", "b", "c", "d"]);
    host.setPrimary("sess", "a");
    await applySwitch("mola", ["b", "d"], host, "sess");
    assert.deepEqual(calls.setActiveTools, [["a", "c"]]);
    assert.equal(host.getPrimary("sess"), "mola");
    assert.deepEqual(calls.withSessionWidget, [["zoo", ["mola"]]]);
  });

  it("renders the widget with the active primary in the new session", async () => {
    const { host, calls } = mockHost([]);
    host.setPrimary("sess", "mola");
    await applySwitch("dolphin", [], host, "sess");
    assert.deepEqual(calls.withSessionWidget, [["zoo", ["dolphin"]]]);
  });

  it("round-trips A→B→A→B creating two new sessions without accumulating denies", async () => {
    const { host, active, newSessionCount } = mockHost([
      "webfetch",
      "websearch",
      "edit",
      "bash",
    ]);
    host.setPrimary("sess", "dolphin");
    await applySwitch("mola", [], host, "sess");
    assert.deepEqual(active(), ["webfetch", "websearch", "edit", "bash"]);
    await applySwitch("dolphin", ["webfetch", "websearch"], host, "sess");
    assert.deepEqual(active(), ["edit", "bash"]);
    assert.equal(newSessionCount(), 2, "each switch creates a new session");
  });

  it("restores a tool denied by A but not by B when switching back to B", async () => {
    const { host, active } = mockHost(["webfetch", "edit"]);
    host.setPrimary("sess", "dolphin");
    await applySwitch("mola", [], host, "sess");
    assert.deepEqual(active(), ["webfetch", "edit"]);
    await applySwitch("dolphin", ["webfetch"], host, "sess");
    assert.deepEqual(active(), ["edit"]);
  });

  it("a denied tool absent from the baseline stays absent", async () => {
    const { host, active } = mockHost(["edit"]);
    host.setPrimary("sess", "dolphin");
    await applySwitch("mola", [], host, "sess");
    assert.deepEqual(active(), ["edit"]);
    await applySwitch("dolphin", ["webfetch", "websearch"], host, "sess");
    assert.deepEqual(active(), ["edit"]);
  });
});
