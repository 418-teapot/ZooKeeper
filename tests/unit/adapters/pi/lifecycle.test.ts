import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPiLifecycleMapping } from "../../../../src/adapters/pi/lifecycle.js";
import {
  createLifecycleKernel,
  defineExtensionService,
  defineSessionService,
} from "../../../../src/core/lifecycle/index.js";
import { createSessionLifecycle } from "../../../../src/core/session/lifecycle.js";
import { createSessionResourceCatalog } from "../../../../src/core/session/resources.js";

function buildLifecycle(log: string[], failSessionDispose = false) {
  const extension = defineExtensionService({
    name: "ext",
    deps: [],
    create: () => {
      log.push("create:ext");
      return {};
    },
    dispose: (_service, { reason }) => {
      log.push(`dispose:ext:${reason}`);
    },
  });
  const session = defineSessionService({
    name: "worker",
    deps: [],
    create: ({ sessionID }) => {
      log.push(`create:worker:${sessionID}`);
      return { sessionID };
    },
    start: (service, { reason }) => {
      log.push(`start:worker:${service.sessionID}:${reason}`);
    },
    dispose: (service, { reason, mode }) => {
      log.push(`dispose:worker:${service.sessionID}:${reason}:${mode}`);
      if (failSessionDispose) throw new Error("boom");
    },
  });
  return createSessionLifecycle(
    createLifecycleKernel({ extension: [extension], session: [session] }),
    createSessionResourceCatalog([]),
  );
}

function context(sessionID: string | undefined) {
  return { sessionManager: { getSessionId: () => sessionID } };
}

describe("pi lifecycle mapping", () => {
  it("starts the context's session with the host reason", async () => {
    const log: string[] = [];
    const mapping = createPiLifecycleMapping(buildLifecycle(log));

    const outcome = await mapping.handleEvent(
      { type: "session_start", reason: "resume" },
      context("session-1"),
    );

    assert.deepEqual(log, [
      "create:ext",
      "create:worker:session-1",
      "start:worker:session-1:resume",
    ]);
    assert.deepEqual(outcome, { action: "start", started: true });
  });

  it("forwards every pi start reason unchanged", async () => {
    for (const reason of ["startup", "reload", "new", "resume", "fork"]) {
      const log: string[] = [];
      const mapping = createPiLifecycleMapping(buildLifecycle(log));

      await mapping.handleEvent(
        { type: "session_start", reason },
        context("session-1"),
      );

      assert.deepEqual(log.slice(2), [`start:worker:session-1:${reason}`]);
    }
  });

  it("stops the extension with the shutdown reason", async () => {
    const log: string[] = [];
    const mapping = createPiLifecycleMapping(buildLifecycle(log));
    await mapping.handleEvent(
      { type: "session_start", reason: "startup" },
      context("session-1"),
    );

    const outcome = await mapping.handleEvent({
      type: "session_shutdown",
      reason: "quit",
    });

    assert.deepEqual(log.slice(3), [
      "dispose:worker:session-1:quit:release-runtime",
      "dispose:ext:quit",
    ]);
    assert.deepEqual(outcome, {
      action: "stop-extension",
      report: { errors: [] },
    });
  });

  it("creates nothing when no usable session id is available", async () => {
    for (const ctx of [undefined, {}, context(undefined), context("")]) {
      const log: string[] = [];
      const mapping = createPiLifecycleMapping(buildLifecycle(log));

      const outcome = await mapping.handleEvent(
        { type: "session_start", reason: "startup" },
        ctx,
      );

      assert.deepEqual(outcome, { action: "start", started: false });
      assert.deepEqual(log, []);
    }
  });

  it("does nothing for events it does not map", async () => {
    const log: string[] = [];
    const mapping = createPiLifecycleMapping(buildLifecycle(log));

    const outcomes = [
      await mapping.handleEvent({ type: "session_tree" }),
      await mapping.handleEvent({ type: "session_start" }),
      await mapping.handleEvent(null),
      await mapping.handleEvent(undefined),
      await mapping.handleEvent("session_shutdown"),
    ];

    for (const outcome of outcomes) {
      assert.deepEqual(outcome, { action: "none" });
    }
    assert.deepEqual(log, []);
  });

  it("reports cleanup failures instead of swallowing them", async () => {
    const log: string[] = [];
    const mapping = createPiLifecycleMapping(buildLifecycle(log, true));
    await mapping.handleEvent(
      { type: "session_start", reason: "startup" },
      context("session-1"),
    );

    const outcome = await mapping.handleEvent({
      type: "session_shutdown",
      reason: "quit",
    });

    assert.equal(outcome.action, "stop-extension");
    if (outcome.action !== "stop-extension") return;
    assert.equal(outcome.report.errors.length, 1);
    assert.deepEqual(
      {
        scope: outcome.report.errors[0]?.scope,
        sessionID: outcome.report.errors[0]?.sessionID,
        service: outcome.report.errors[0]?.service,
      },
      { scope: "session", sessionID: "session-1", service: "worker" },
    );
    assert.ok(log.includes("dispose:ext:quit"));
  });
});
