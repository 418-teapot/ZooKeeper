import type { RpcRegistration } from "@opencode/plugin/promise/rpc";
import { Rpc } from "@opencode/plugin/rpc";
import type { TodoPhase } from "../../core/todo/types.js";
import { log } from "../../utils/logger.js";

/** Subagent run entry returned by `ZooRpc.methods.getSessionState`. */
export interface ZooRpcSubagentItem {
  id: string;
  childSessionID: string;
  agent: string;
  description: string;
  status: string;
  startedAt: number;
  completedAt?: number;
  model?: string;
  error?: string;
  tokensInput?: number;
  tokensOutput?: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
}

/** Input payload for `ZooRpc.methods.getSessionState`. */
export interface ZooRpcGetSessionStateInput {
  sessionID: string;
}

/** Output payload for `ZooRpc.methods.getSessionState`. */
export interface ZooRpcSessionState {
  sessionID: string;
  mode?: string;
  agent?: string;
  foldedCount: number;
  releasedCount: number;
  subagents: ZooRpcSubagentItem[];
  todos: TodoPhase[];
}

/** Payload for `ZooRpc.events.stateChanged`. */
export interface ZooRpcStateChangedEvent {
  sessionID: string;
  reason: string;
}

/** Payload for `ZooRpc.events.toast`. */
export interface ZooRpcToastEvent {
  message: string;
  variant: string;
  title?: string;
  sessionID?: string;
}

/** Payload for `ZooRpc.events.selectSession`. */
export interface ZooRpcSelectSessionEvent {
  sessionID: string;
}

/** Typed RPC contract shared by ZooKeeper's OpenCode server and TUI parts. */
export const ZooRpc = Rpc.define({
  id: "zookeeper",
  methods: {
    getSessionState: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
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
      },
    },
  },
  events: {
    stateChanged: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          reason: { type: "string" },
        },
        required: ["sessionID", "reason"],
        additionalProperties: false,
      },
    },
    toast: {
      schema: {
        type: "object",
        properties: {
          message: { type: "string" },
          variant: { type: "string" },
          title: { type: "string" },
          sessionID: { type: "string" },
        },
        required: ["message", "variant"],
        additionalProperties: false,
      },
    },
    selectSession: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
});

/** Event emitter sink returned by OpenCode's RPC registration. */
export type ZooRpcEventSink = RpcRegistration<typeof ZooRpc>["events"];

/** Typed emitter facade that broadcasts ZooKeeper RPC events to the TUI. */
export interface ZooRpcEmitter {
  emitStateChanged(data: ZooRpcStateChangedEvent): Promise<void>;
  emitToast(data: ZooRpcToastEvent): Promise<void>;
  emitSelectSession(data: ZooRpcSelectSessionEvent): Promise<void>;
}

/** Builds a fault-tolerant RPC event emitter; emit errors only log warnings. */
export function createZooRpcEmitter(
  events?: ZooRpcEventSink | null,
): ZooRpcEmitter {
  async function emitSafe(
    name: keyof (typeof ZooRpc)["events"],
    data: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (typeof events?.emit !== "function") return;
    try {
      await events.emit(name, data);
    } catch (err) {
      log.warn({
        hook: "opencode-rpc",
        event: "rpc_emit_failed",
        rpcEvent: name,
        error: String(err),
      });
    }
  }

  return {
    emitStateChanged(data) {
      return emitSafe("stateChanged", { ...data });
    },
    emitToast(data) {
      return emitSafe("toast", { ...data });
    },
    emitSelectSession(data) {
      return emitSafe("selectSession", { ...data });
    },
  };
}
