import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  createZooRpcEmitter,
  ZooRpc,
  type ZooRpcEmitter,
} from "../../../../src/adapters/opencode/rpc.js";
import {
  _getBufferForTesting,
  _resetForTesting,
} from "../../../../src/utils/logger.js";

afterEach(() => {
  _resetForTesting();
});

describe("ZooRpc contract", () => {
  it("defines the zookeeper RPC id, getSessionState method, and events", () => {
    assert.equal(ZooRpc.id, "zookeeper");

    assert.deepEqual(ZooRpc.methods.getSessionState.input, {
      type: "object",
      properties: { sessionID: { type: "string" } },
      required: ["sessionID"],
      additionalProperties: false,
    });

    assert.deepEqual(ZooRpc.methods.getSessionState.output, {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        mode: { type: "string" },
        agent: { type: "string" },
        foldedCount: { type: "number" },
        releasedCount: { type: "number" },
        subagents: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              childSessionID: { type: "string" },
              agent: { type: "string" },
              description: { type: "string" },
              status: { type: "string" },
              startedAt: { type: "number" },
              completedAt: { type: "number" },
              model: { type: "string" },
              error: { type: "string" },
              tokensInput: { type: "number" },
              tokensOutput: { type: "number" },
              tokensCacheRead: { type: "number" },
              tokensCacheWrite: { type: "number" },
            },
            required: [
              "id",
              "childSessionID",
              "agent",
              "description",
              "status",
              "startedAt",
            ],
            additionalProperties: false,
          },
        },
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              tasks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    content: { type: "string" },
                    status: {
                      type: "string",
                      enum: [
                        "pending",
                        "in_progress",
                        "completed",
                        "abandoned",
                        "blocked",
                      ],
                    },
                    blocker: { type: "string" },
                  },
                  required: ["content", "status"],
                  additionalProperties: false,
                },
              },
            },
            required: ["name", "tasks"],
            additionalProperties: false,
          },
        },
      },
      required: [
        "sessionID",
        "foldedCount",
        "releasedCount",
        "subagents",
        "todos",
      ],
      additionalProperties: false,
    });

    assert.deepEqual(ZooRpc.events.stateChanged.schema, {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        reason: { type: "string" },
      },
      required: ["sessionID", "reason"],
      additionalProperties: false,
    });

    assert.deepEqual(ZooRpc.events.toast.schema, {
      type: "object",
      properties: {
        message: { type: "string" },
        variant: { type: "string" },
        title: { type: "string" },
        sessionID: { type: "string" },
      },
      required: ["message", "variant"],
      additionalProperties: false,
    });

    assert.deepEqual(ZooRpc.events.selectSession.schema, {
      type: "object",
      properties: { sessionID: { type: "string" } },
      required: ["sessionID"],
      additionalProperties: false,
    });
  });
});

describe("createZooRpcEmitter", () => {
  it("emits stateChanged, toast, and selectSession events", async () => {
    const emitted: Array<{ name: string; data: unknown }> = [];
    const emitter: ZooRpcEmitter = createZooRpcEmitter({
      emit: async (name, data) => {
        emitted.push({ name, data });
      },
    });

    await emitter.emitStateChanged({ sessionID: "ses-1", reason: "subagent" });
    await emitter.emitToast({
      message: "[zoo][context] ok",
      variant: "info",
      title: "ZooKeeper",
      sessionID: "ses-1",
    });
    await emitter.emitSelectSession({ sessionID: "ses-2" });

    assert.deepEqual(emitted, [
      {
        name: "stateChanged",
        data: { sessionID: "ses-1", reason: "subagent" },
      },
      {
        name: "toast",
        data: {
          message: "[zoo][context] ok",
          variant: "info",
          title: "ZooKeeper",
          sessionID: "ses-1",
        },
      },
      { name: "selectSession", data: { sessionID: "ses-2" } },
    ]);
  });

  it("no-ops safely when events handle is missing", async () => {
    const emitter = createZooRpcEmitter(undefined);
    await assert.doesNotReject(
      emitter.emitStateChanged({ sessionID: "ses-1", reason: "fold" }),
    );
    await assert.doesNotReject(
      emitter.emitToast({ message: "hi", variant: "warning" }),
    );
    await assert.doesNotReject(
      emitter.emitSelectSession({ sessionID: "ses-2" }),
    );
  });

  it("logs a warning and resolves when emit throws synchronously or rejects", async () => {
    const syncFail = createZooRpcEmitter({
      emit: () => {
        throw new Error("sync boom");
      },
    });
    await assert.doesNotReject(
      syncFail.emitToast({ message: "hi", variant: "info" }),
    );

    const asyncFail = createZooRpcEmitter({
      emit: async () => {
        throw new Error("async boom");
      },
    });
    await assert.doesNotReject(
      asyncFail.emitSelectSession({ sessionID: "ses-1" }),
    );

    const warns = _getBufferForTesting().filter(
      (entry) => entry.level === "warn" && entry.event === "rpc_emit_failed",
    );
    assert.equal(warns.length, 2);
    assert.equal(warns[0]?.rpcEvent, "toast");
    assert.equal(warns[1]?.rpcEvent, "selectSession");
  });
});
