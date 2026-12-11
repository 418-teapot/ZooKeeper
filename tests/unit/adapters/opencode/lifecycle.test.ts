import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createOpenCodeLifecycleMapping } from "../../../../src/adapters/opencode/lifecycle.js";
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
  const kernel = createLifecycleKernel({
    extension: [extension],
    session: [session],
  });
  return createSessionLifecycle(kernel, createSessionResourceCatalog([]));
}

function sessionEvent(type: string, id?: string) {
  return { type, properties: { info: id === undefined ? {} : { id } } };
}

describe("OpenCode lifecycle mapping", () => {
  it("starts the created session with the host event as the reason", async () => {
    const log: string[] = [];
    const mapping = createOpenCodeLifecycleMapping(buildLifecycle(log));

    const outcome = await mapping.handleEvent(
      sessionEvent("session.created", "session-1"),
    );

    assert.deepEqual(log, [
      "create:ext",
      "create:worker:session-1",
      "start:worker:session-1:session.created",
    ]);
    assert.deepEqual(outcome, { action: "start", started: true });
  });

  it("stops only the deleted session", async () => {
    const log: string[] = [];
    const mapping = createOpenCodeLifecycleMapping(buildLifecycle(log));
    await mapping.handleEvent(sessionEvent("session.created", "session-1"));
    await mapping.handleEvent(sessionEvent("session.created", "session-2"));

    const outcome = await mapping.handleEvent(
      sessionEvent("session.deleted", "session-1"),
    );

    assert.deepEqual(log.slice(5), [
      "dispose:worker:session-1:session.deleted:delete-session",
    ]);
    assert.deepEqual(outcome, {
      action: "stop-session",
      sessionID: "session-1",
      report: { errors: [] },
    });

    await mapping.dispose();
    assert.deepEqual(log.slice(6), [
      "dispose:worker:session-2:dispose:release-runtime",
      "dispose:ext:dispose",
    ]);
  });

  it("creates nothing when the event carries no usable session id", async () => {
    for (const event of [
      { type: "session.created" },
      { type: "session.created", properties: {} },
      sessionEvent("session.created"),
      { type: "session.created", properties: { info: { id: "" } } },
    ]) {
      const log: string[] = [];
      const mapping = createOpenCodeLifecycleMapping(buildLifecycle(log));

      const outcome = await mapping.handleEvent(event);

      assert.deepEqual(outcome, { action: "start", started: false });
      assert.deepEqual(log, []);
    }
  });

  it("does nothing for events it does not map", async () => {
    const log: string[] = [];
    const mapping = createOpenCodeLifecycleMapping(buildLifecycle(log));

    const outcomes = [
      await mapping.handleEvent(sessionEvent("session.updated", "session-1")),
      await mapping.handleEvent({ type: "session.idle" }),
      await mapping.handleEvent(null),
      await mapping.handleEvent(undefined),
      await mapping.handleEvent("session.deleted"),
    ];

    for (const outcome of outcomes) {
      assert.deepEqual(outcome, { action: "none" });
    }
    assert.deepEqual(log, []);
  });

  it("reports dispose cleanup failures instead of swallowing them", async () => {
    const log: string[] = [];
    const mapping = createOpenCodeLifecycleMapping(buildLifecycle(log, true));
    await mapping.handleEvent(sessionEvent("session.created", "session-1"));

    const report = await mapping.dispose();

    assert.equal(report.errors.length, 1);
    assert.deepEqual(
      {
        scope: report.errors[0]?.scope,
        sessionID: report.errors[0]?.sessionID,
        service: report.errors[0]?.service,
      },
      { scope: "session", sessionID: "session-1", service: "worker" },
    );
    assert.deepEqual(log.slice(3), [
      "dispose:worker:session-1:dispose:release-runtime",
      "dispose:ext:dispose",
    ]);
  });
});
