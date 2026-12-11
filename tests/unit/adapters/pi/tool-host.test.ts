import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createPiSessionContexts } from "../../../../src/adapters/pi/session-contexts.js";
import { createPiToolHost } from "../../../../src/adapters/pi/tool-host.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

function sessionCtx(notices: string[]): unknown {
  return {
    ui: {
      notify: (message: string) => {
        notices.push(message);
      },
    },
  };
}

describe("createPiToolHost", () => {
  it("offers no history fallback (the tools read the transform's round view)", () => {
    const host = createPiToolHost(createPiSessionContexts());
    assert.equal(host.fetchHistory, undefined);
  });

  it("notifies by appending a zoo-notice custom entry when appendEntry is available", async () => {
    const appended: Array<{ customType: string; data?: unknown }> = [];
    const host = createPiToolHost(
      createPiSessionContexts(),
      (customType, data) => {
        appended.push({ customType, data });
      },
    );
    await host.notify("sess-1", "上下文压缩完成");

    assert.deepEqual(appended, [
      { customType: "zoo-notice", data: { content: "上下文压缩完成" } },
    ]);
  });

  it("no-ops gracefully when appendEntry is absent", async () => {
    const host = createPiToolHost(createPiSessionContexts());
    await assert.doesNotReject(async () => host.notify("s", "noop"));
  });

  it("swallows appendEntry failures and logs a warning", async () => {
    const host = createPiToolHost(createPiSessionContexts(), () => {
      throw new Error("session gone");
    });
    await host.notify("s", "boom");

    const logs = _getBufferForTesting().filter(
      (entry) => entry.event === "notify_failed",
    );
    assert.equal(logs.length, 1);
  });
});

describe("toast (pi ui.notify channel)", () => {
  it("renders source and level through ui.notify when available", () => {
    const notices: Array<{ message: string; type?: string }> = [];
    const contexts = createPiSessionContexts();
    contexts.bind("sess-1", {
      ui: {
        notify: (message: string, type?: "info" | "warning" | "error") => {
          notices.push({ message, type });
        },
      },
    });
    const host = createPiToolHost(contexts);

    assert.doesNotThrow(() =>
      host.toast?.("sess-1", {
        source: "context-pruning",
        level: "warning",
        text: "上下文吃紧：已用 90%",
      }),
    );
    assert.deepEqual(notices, [
      {
        message: "[zoo][context-pruning] 上下文吃紧：已用 90%",
        type: "warning",
      },
    ]);
  });

  it("toasts on the ui of the session the call names", () => {
    const first: string[] = [];
    const second: string[] = [];
    const contexts = createPiSessionContexts();
    contexts.bind("sess-1", sessionCtx(first));
    contexts.bind("sess-2", sessionCtx(second));
    const host = createPiToolHost(contexts);

    host.toast?.("sess-1", { source: "x", level: "info", text: "to 1" });
    host.toast?.("sess-2", { source: "x", level: "info", text: "to 2" });

    assert.deepEqual(first, ["[zoo][x] to 1"]);
    assert.deepEqual(second, ["[zoo][x] to 2"]);
  });

  it("drops a toast for a session that bound no context", () => {
    const notices: string[] = [];
    const contexts = createPiSessionContexts();
    contexts.bind("sess-1", sessionCtx(notices));
    const host = createPiToolHost(contexts);

    assert.doesNotThrow(() =>
      host.toast?.("sess-2", { source: "x", level: "info", text: "hi" }),
    );
    assert.deepEqual(notices, []);
  });

  it("silently drops when the context carries no ui.notify", () => {
    const contexts = createPiSessionContexts();
    contexts.bind("s", { ui: {} });
    const host = createPiToolHost(contexts);
    assert.doesNotThrow(() =>
      host.toast?.("s", { source: "x", level: "info", text: "hi" }),
    );
    const bare = createPiToolHost(createPiSessionContexts());
    assert.doesNotThrow(() =>
      bare.toast?.("s", { source: "x", level: "info", text: "hi" }),
    );
    assert.equal(
      _getBufferForTesting().some((entry) => entry.event === "toast_failed"),
      false,
      "silent drop must not log a failure",
    );
  });

  it("swallows ui.notify failures and logs a warning", () => {
    const contexts = createPiSessionContexts();
    contexts.bind("s", {
      ui: {
        notify: () => {
          throw new Error("tui gone");
        },
      },
    });
    const host = createPiToolHost(contexts);
    assert.doesNotThrow(() =>
      host.toast?.("s", { source: "x", level: "info", text: "boom" }),
    );

    const logs = _getBufferForTesting().filter(
      (entry) => entry.event === "toast_failed",
    );
    assert.equal(logs.length, 1);
  });
});
