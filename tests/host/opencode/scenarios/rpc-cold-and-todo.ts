import type { ZooRpcStateChangedEvent } from "../../../../src/adapters/opencode/rpc.js";
import {
  createOpenCodeHost,
  onZooStateChanged,
  promptAndWaitSettled,
  readZooSessionState,
  type ScenarioDefinition,
  withTimeout,
} from "../harness/runtime.js";

export const rpcColdAndTodo: ScenarioDefinition = {
  id: "rpc-cold-and-todo",
  title: "冷会话 RPC 零值返回与 todo 工具驱动状态变更事件",
  risk: "未知冷会话误返回默认 agent，或 todo 写入未同步到 ZooRpc 与 stateChanged 事件",
  async run(ctx) {
    const host = await createOpenCodeHost({ directory: ctx.directory });
    const receivedEvents: ZooRpcStateChangedEvent[] = [];
    let resolveTodoEvent: ((ev: ZooRpcStateChangedEvent) => void) | undefined;
    const todoEventPromise = new Promise<ZooRpcStateChangedEvent>((resolve) => {
      resolveTodoEvent = resolve;
    });

    const unsub = onZooStateChanged(host.zoo, (data) => {
      receivedEvents.push(data);
      if (data.reason === "todo") {
        resolveTodoEvent?.(data);
      }
    });

    try {
      const coldSessionID = "ses_unknown_cold_probe";
      const cold = await readZooSessionState(
        host.zoo,
        coldSessionID,
        ctx.directory,
      );
      ctx.checks.add({
        id: "cold_session_zero_values",
        title: "未知冷会话调用 getSessionState 返回零值且不误返回默认 agent",
        status:
          cold.sessionID === coldSessionID &&
          cold.agent === undefined &&
          cold.foldedCount === 0 &&
          cold.releasedCount === 0 &&
          cold.subagents.length === 0 &&
          cold.todos.length === 0,
        detail: `cold=${JSON.stringify(cold)}`,
        evidence: "ZooRpc.getSessionState",
      });

      const session = await host.oc.session.create({
        location: { directory: ctx.directory },
        agent: "dolphin",
        title: "rpc-todo-test",
      });

      let turn = 0;
      ctx.mockLlm.setResponder(() => {
        turn += 1;
        if (turn === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_todo_init",
                name: "todo",
                arguments: {
                  op: "init",
                  list: [
                    {
                      phase: "Phase 1",
                      tasks: ["Task A", "Task B"],
                    },
                  ],
                },
              },
            ],
          };
        }
        if (turn === 2) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_todo_done_a",
                name: "todo",
                arguments: { op: "done", task: "Task A" },
              },
              {
                id: "call_todo_done_b",
                name: "todo",
                arguments: { op: "done", task: "Task B" },
              },
            ],
          };
        }
        return { type: "text", text: "Todo initialized and completed." };
      });

      const settled = await promptAndWaitSettled(host.oc, host.collector, {
        sessionID: session.id,
        text: "请初始化并完成任务列表",
      });

      const todoEvent = await withTimeout(
        todoEventPromise,
        5_000,
        "rpc stateChanged todo event",
      );
      ctx.checks.add({
        id: "rpc_state_changed_todo_event",
        title: "zoo.events.on('stateChanged') 收到 reason='todo' 事件",
        status:
          settled.type === "session.execution.succeeded" &&
          todoEvent.sessionID === session.id &&
          todoEvent.reason === "todo",
        detail: `event=${JSON.stringify(todoEvent)} totalEvents=${receivedEvents.length}`,
        evidence: "ZooRpc.events.stateChanged",
      });

      const live = await readZooSessionState(
        host.zoo,
        session.id,
        ctx.directory,
      );
      const phase = live.todos[0];
      ctx.checks.add({
        id: "rpc_session_state_todos",
        title: "ZooRpc.getSessionState 返回最新持久化 todos 与 agent",
        status:
          live.sessionID === session.id &&
          live.agent === "dolphin" &&
          live.todos.length === 1 &&
          phase?.name === "Phase 1" &&
          phase.tasks.length === 2 &&
          phase.tasks[0]?.content === "Task A" &&
          phase.tasks[0]?.status === "completed" &&
          phase.tasks[1]?.content === "Task B" &&
          phase.tasks[1]?.status === "completed",
        detail: `live=${JSON.stringify(live)}`,
        evidence: "ZooRpc.getSessionState",
      });
    } finally {
      unsub();
      await host.dispose();
    }
  },
};
