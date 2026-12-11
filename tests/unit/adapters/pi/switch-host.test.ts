import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { PiCommandCtx } from "../../../../src/adapters/pi/handoff-target.js";
import {
  createPiSwitchHost,
  createSwitchOpsStore,
  type PiSwitchHostDeps,
  type PiSwitchState,
} from "../../../../src/adapters/pi/switch-host.js";
import { SessionAgentRegistry } from "../../../../src/core/session/agent.js";

function makeDeps(over: Partial<PiSwitchHostDeps> = {}): {
  deps: PiSwitchHostDeps;
  refreshes: string[];
  bound: Array<[string, unknown]>;
} {
  const refreshes: string[] = [];
  const bound: Array<[string, unknown]> = [];
  const deps: PiSwitchHostDeps = {
    getBaselineTools: () => ["edit", "bash"],
    refreshFleetWidget: (sessionID) => refreshes.push(sessionID),
    getCommandCtx: () => undefined,
    setContext: (sessionID, ctx) => bound.push([sessionID, ctx]),
    ...over,
  };
  return { deps, refreshes, bound };
}

function replacingCtx(
  freshWidgets: Array<[string, unknown]> = [],
  cancelled = false,
  onNewSession?: (parentSession: string | undefined) => void,
): {
  cmdCtx: PiCommandCtx;
  fresh: () => unknown;
  parentSessions: Array<string | undefined>;
} {
  let fresh: unknown;
  const parentSessions: Array<string | undefined> = [];
  return {
    cmdCtx: {
      newSession: async (options) => {
        parentSessions.push(options?.parentSession);
        onNewSession?.(options?.parentSession);
        fresh = {
          sendUserMessage: async () => {},
          ui: {
            setWidget: (key: string, content: unknown) =>
              freshWidgets.push([key, content]),
          },
          sessionManager: { getSessionId: () => "sess-new" },
        };
        await options?.withSession?.(fresh as never);
        return { cancelled };
      },
    },
    fresh: () => fresh,
    parentSessions,
  };
}

function freshSessionCtx(): never {
  return {
    sendUserMessage: async () => {},
    ui: { setWidget: () => {} },
    sessionManager: { getSessionId: () => "sess-new" },
  } as never;
}

let state: PiSwitchState;

function makeState(): PiSwitchState {
  return {
    sessionAgents: new SessionAgentRegistry(),
    switchOps: createSwitchOpsStore(),
  };
}

beforeEach(() => {
  state = makeState();
});

describe("createPiSwitchHost — session addressing", () => {
  it("resolves the command context of the session being replaced", async () => {
    const asked: string[] = [];
    const replacement = replacingCtx();
    const h = makeDeps({
      getCommandCtx: (sessionID) => {
        asked.push(sessionID);
        return replacement.cmdCtx;
      },
    });
    const { host } = createPiSwitchHost(h.deps, state);

    await host.switchPrimary("sess-old", "mola", []);

    assert.deepEqual(asked, ["sess-old"]);
    assert.deepEqual(replacement.parentSessions, ["sess-old"]);
  });

  it("fails closed when the replaced session has no command context", async () => {
    state.sessionAgents.bind("sess-old", "dolphin");
    const h = makeDeps();
    const { host } = createPiSwitchHost(h.deps, state);

    await assert.rejects(
      () => host.switchPrimary("sess-old", "mola", ["edit"]),
      /newSession/,
    );
    assert.equal(host.getPrimary("sess-old"), "dolphin");
  });

  it("reads the session primary via getPrimary", () => {
    const h = makeDeps();
    const { host } = createPiSwitchHost(h.deps, state);

    assert.equal(host.getPrimary("sess-old"), undefined);
    state.sessionAgents.bind("sess-old", "dolphin");
    assert.equal(host.getPrimary("sess-old"), "dolphin");
  });
});

describe("createPiSwitchHost — session replacement", () => {
  it("writes target primary before calling newSession", async () => {
    let primaryAtNewSession: string | undefined;
    state.sessionAgents.bind("sess-old", "mola");
    const replacement = replacingCtx([], false, () => {
      primaryAtNewSession = state.sessionAgents.resolve("sess-old");
    });
    const h = makeDeps({ getCommandCtx: () => replacement.cmdCtx });
    const { host } = createPiSwitchHost(h.deps, state);

    await host.switchPrimary("sess-old", "dolphin", []);

    assert.equal(primaryAtNewSession, "dolphin");
    assert.equal(host.getPrimary("sess-old"), "dolphin");
  });

  it("binds the fresh context and refreshes the fleet widget without ui.setWidget", async () => {
    const freshWidgets: Array<[string, unknown]> = [];
    const replacement = replacingCtx(freshWidgets);
    const h = makeDeps({ getCommandCtx: () => replacement.cmdCtx });
    const { host } = createPiSwitchHost(h.deps, state);

    await host.switchPrimary("sess-old", "dolphin", []);

    assert.deepEqual(h.bound, [["sess-new", replacement.fresh()]]);
    assert.deepEqual(h.refreshes, ["sess-new"]);
    assert.deepEqual(freshWidgets, []);
  });

  it("trims denied tools from baseline, returns removed, and defers activeTools", async () => {
    const replacement = replacingCtx();
    const oldHost = makeDeps({
      getBaselineTools: () => ["webfetch", "edit", "bash"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(oldHost.deps, state);

    const result = await host.switchPrimary("sess-old", "mola", [
      "webfetch",
      "websearch",
    ]);

    assert.deepEqual(result, { removed: ["webfetch"] });
    assert.equal(oldHost.bound.length, 1);
    assert.deepEqual(oldHost.refreshes, ["sess-new"]);

    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["edit", "bash"]);
    assert.deepEqual(fresh.drainPendingOps("sess-new"), undefined);
  });

  it("maps canonical shell deny verb to pi bash tool when trimming baseline", async () => {
    const replacement = replacingCtx();
    const oldHost = makeDeps({
      getBaselineTools: () => ["read", "edit", "bash"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(oldHost.deps, state);

    const result = await host.switchPrimary("sess-old", "mola", ["shell"]);

    assert.deepEqual(result, { removed: ["bash"] });
    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["read", "edit"]);
  });

  it("keeps the full baseline when deniedTools is empty", async () => {
    const replacement = replacingCtx();
    const h = makeDeps({
      getBaselineTools: () => ["webfetch", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(h.deps, state);

    const result = await host.switchPrimary("sess-old", "mola", []);

    assert.deepEqual(result, { removed: [] });
    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["webfetch", "edit"]);
  });

  it("skips tool trim when the baseline is undefined or empty", async () => {
    for (const baseline of [undefined, []] as Array<string[] | undefined>) {
      const localState = makeState();
      const replacement = replacingCtx();
      const h = makeDeps({
        getBaselineTools: () => baseline,
        getCommandCtx: () => replacement.cmdCtx,
      });
      const { host } = createPiSwitchHost(h.deps, localState);

      const result = await host.switchPrimary("sess-old", "dolphin", [
        "webfetch",
      ]);

      assert.deepEqual(result, { removed: [] });
      assert.deepEqual(h.refreshes, ["sess-new"]);
      const fresh = createPiSwitchHost(makeDeps().deps, localState);
      fresh.claimPending("sess-new", {
        reason: "new",
        parentSession: "sess-old",
      });
      assert.equal(fresh.drainPendingOps("sess-new"), undefined);
    }
  });

  it("round-trips A→B→A without accumulating denies against baseline", async () => {
    const replacement = replacingCtx();
    const h = makeDeps({
      getBaselineTools: () => ["webfetch", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(h.deps, state);
    const fresh = createPiSwitchHost(makeDeps().deps, state);

    const r1 = await host.switchPrimary("sess-1", "dolphin", ["webfetch"]);
    assert.deepEqual(r1, { removed: ["webfetch"] });
    fresh.claimPending("sess-2", { reason: "new", parentSession: "sess-1" });
    assert.deepEqual(fresh.drainPendingOps("sess-2"), ["edit"]);

    const r2 = await host.switchPrimary("sess-2", "mola", []);
    assert.deepEqual(r2, { removed: [] });
    fresh.claimPending("sess-3", { reason: "new", parentSession: "sess-2" });
    assert.deepEqual(fresh.drainPendingOps("sess-3"), ["webfetch", "edit"]);
  });

  it("carries the target and the trim from the old runtime to the new one", async () => {
    const replacement = replacingCtx();
    const oldHost = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const old = createPiSwitchHost(oldHost.deps, state);
    await old.host.switchPrimary("sess-old", "mola", ["edit"]);

    const fresh = createPiSwitchHost(makeDeps().deps, state);
    assert.equal(state.sessionAgents.resolve("sess-new"), undefined);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.equal(state.sessionAgents.resolve("sess-new"), "mola");
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["lynx"]);
  });

  it("an unrelated session start neither claims nor drains the replacement", async () => {
    const replacement = replacingCtx();
    const h = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(h.deps, state);
    await host.switchPrimary("sess-old", "mola", ["edit"]);

    const fresh = createPiSwitchHost(makeDeps().deps, state);
    const starts: Array<[string, string | undefined]> = [
      ["reload", "sess-old"],
      ["resume", "sess-old"],
      ["startup", undefined],
      ["new", undefined],
      ["new", "sess-other"],
    ];
    for (const [reason, parentSession] of starts) {
      fresh.claimPending("sess-elsewhere", { reason, parentSession });
      assert.equal(
        state.sessionAgents.resolve("sess-elsewhere"),
        undefined,
        `${reason}/${parentSession} must not bind the target`,
      );
      assert.equal(
        fresh.drainPendingOps("sess-elsewhere"),
        undefined,
        `${reason}/${parentSession} must not take the trim`,
      );
    }

    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.equal(state.sessionAgents.resolve("sess-new"), "mola");
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["lynx"]);
  });

  it("claims once: a second start of the same replacement binds nothing", async () => {
    const replacement = replacingCtx();
    const h = makeDeps({ getCommandCtx: () => replacement.cmdCtx });
    const { host } = createPiSwitchHost(h.deps, state);
    await host.switchPrimary("sess-old", "mola", []);

    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    fresh.claimPending("sess-again", {
      reason: "new",
      parentSession: "sess-old",
    });

    assert.equal(state.sessionAgents.resolve("sess-new"), "mola");
    assert.equal(
      state.sessionAgents.resolve("sess-again"),
      undefined,
      "the claimed replacement belongs to one session",
    );
  });

  it("claims a target without a queued trim", async () => {
    const replacement = replacingCtx();
    const h = makeDeps({
      getBaselineTools: () => undefined,
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(h.deps, state);
    await host.switchPrimary("sess-old", "mola", ["edit"]);

    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });

    assert.equal(state.sessionAgents.resolve("sess-new"), "mola");
    assert.equal(fresh.drainPendingOps("sess-new"), undefined);
  });

  it("drops the stale operations of a previous replacement", async () => {
    state.switchOps.begin("sess-ancient");
    state.switchOps.stash({ activeTools: ["stale"] });
    const replacement = replacingCtx();
    const h = makeDeps({
      getBaselineTools: () => undefined,
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(h.deps, state);

    await host.switchPrimary("sess-old", "mola", []);

    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.equal(
      fresh.drainPendingOps("sess-new"),
      undefined,
      "the stale trim is dropped",
    );
  });

  it("draining with nothing queued is a no-op", () => {
    const h = makeDeps();
    assert.equal(
      createPiSwitchHost(h.deps, state).drainPendingOps("sess-new"),
      undefined,
    );
  });

  it("a cancelled replacement rolls back primary, drops pending ops, and throws", async () => {
    state.sessionAgents.bind("sess-old", "dolphin");
    const replacement = replacingCtx([], true);
    const h = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const { host } = createPiSwitchHost(h.deps, state);

    await assert.rejects(
      () => host.switchPrimary("sess-old", "mola", ["edit"]),
      /Primary switch cancelled: the new session was not created\./,
    );

    assert.equal(host.getPrimary("sess-old"), "dolphin");
    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.equal(state.sessionAgents.resolve("sess-new"), undefined);
    assert.equal(fresh.drainPendingOps("sess-new"), undefined);
  });

  it("a cancelled replacement restores undefined when no primary existed before", async () => {
    const replacement = replacingCtx([], true);
    const h = makeDeps({ getCommandCtx: () => replacement.cmdCtx });
    const { host } = createPiSwitchHost(h.deps, state);

    await assert.rejects(
      () => host.switchPrimary("sess-old", "mola", []),
      /cancelled/,
    );

    assert.equal(host.getPrimary("sess-old"), undefined);
  });

  it("a rejected replacement rolls back primary, drops pending ops, and rethrows", async () => {
    state.sessionAgents.bind("sess-old", "dolphin");
    const h = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => ({
        async newSession(options) {
          await options?.withSession?.(freshSessionCtx());
          throw new Error("replacement failed");
        },
      }),
    });
    const { host } = createPiSwitchHost(h.deps, state);

    await assert.rejects(
      () => host.switchPrimary("sess-old", "mola", ["edit"]),
      /replacement failed/,
    );

    assert.equal(host.getPrimary("sess-old"), "dolphin");
    const fresh = createPiSwitchHost(makeDeps().deps, state);
    fresh.claimPending("sess-later", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.equal(state.sessionAgents.resolve("sess-later"), undefined);
    assert.equal(fresh.drainPendingOps("sess-later"), undefined);
  });

  it("keeps a claimed trim and rolls back parent primary when the replacement threw after claim", async () => {
    state.sessionAgents.bind("sess-old", "dolphin");
    const fresh = createPiSwitchHost(makeDeps().deps, state);
    const h = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => ({
        async newSession(options) {
          fresh.claimPending("sess-new", {
            reason: "new",
            parentSession: "sess-old",
          });
          await options?.withSession?.(freshSessionCtx());
          throw new Error("post-replacement failed");
        },
      }),
    });
    const { host } = createPiSwitchHost(h.deps, state);

    await assert.rejects(
      () => host.switchPrimary("sess-old", "mola", ["edit"]),
      /post-replacement failed/,
    );

    assert.equal(host.getPrimary("sess-old"), "dolphin");
    assert.equal(state.sessionAgents.resolve("sess-new"), "mola");
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["lynx"]);
  });

  it("does not throw TypeError when newSession unexpectedly resolves to undefined", async () => {
    state.sessionAgents.bind("sess-old", "dolphin");
    const h = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => ({
        async newSession(options) {
          await options?.withSession?.(freshSessionCtx());
          return undefined as never;
        },
      }),
    });
    const { host } = createPiSwitchHost(h.deps, state);

    const result = await host.switchPrimary("sess-old", "mola", ["edit"]);

    assert.deepEqual(result, { removed: ["edit"] });
    assert.equal(host.getPrimary("sess-old"), "mola");
  });
});

describe("createSwitchOpsStore — pending slot", () => {
  it("refuses a stash that no replacement opened", () => {
    const store = createSwitchOpsStore();

    assert.throws(
      () => store.stash({ activeTools: ["edit"] }),
      /尚未开始一次会话替换/,
    );
  });

  it("stashes the target and the trim of the replacement it opened", () => {
    const store = createSwitchOpsStore();
    store.begin("sess-old");
    store.stash({ primary: "mola" });
    store.stash({ activeTools: ["edit"] });

    assert.equal(
      store.claim("sess-new", { reason: "new", parentSession: "sess-old" }),
      "mola",
    );
    assert.deepEqual(store.drain("sess-new"), ["edit"]);
  });
});

describe("createPiSwitchHost — process handoff slot", () => {
  it("shares the pending trim across factory instances of one process", async () => {
    const replacement = replacingCtx();
    const oldHost = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const old = createPiSwitchHost(oldHost.deps, state);
    await old.host.switchPrimary("sess-old", "mola", ["edit"]);

    const freshHost = makeDeps();
    const fresh = createPiSwitchHost(freshHost.deps, state);
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.deepEqual(fresh.drainPendingOps("sess-new"), ["lynx"]);
  });

  it("a second process state never sees another process's trim", async () => {
    const replacement = replacingCtx();
    const oldHost = makeDeps({
      getBaselineTools: () => ["lynx", "edit"],
      getCommandCtx: () => replacement.cmdCtx,
    });
    const old = createPiSwitchHost(oldHost.deps, state);
    await old.host.switchPrimary("sess-old", "mola", ["edit"]);

    const freshHost = makeDeps();
    const fresh = createPiSwitchHost(freshHost.deps, makeState());
    fresh.claimPending("sess-new", {
      reason: "new",
      parentSession: "sess-old",
    });
    assert.equal(
      fresh.drainPendingOps("sess-new"),
      undefined,
      "another process state must not take this queue",
    );
  });
});
