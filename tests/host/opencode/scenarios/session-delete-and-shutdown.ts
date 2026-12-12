import {
  createOpenCodeHost,
  onZooStateChanged,
  promptAndWaitSettled,
  readZooSessionState,
  type ScenarioDefinition,
  withTimeout,
} from "../harness/runtime.js";

export const sessionDeleteAndShutdown: ScenarioDefinition = {
  id: "session-delete-and-shutdown",
  title: "会话删除清理持久化 Todo 与宿主正常释放退出",
  risk: "session.deleted 未清理持久化 todo 存储，或 oc.close() 释放悬挂",
  async run(ctx) {
    const host = await createOpenCodeHost({ directory: ctx.directory });
    let closedCleanly = false;
    try {
      const session = await host.oc.session.create({
        location: { directory: ctx.directory },
        agent: "dolphin",
        title: "delete-and-shutdown-test",
      });

      let step = 0;
      ctx.mockLlm.setResponder(() => {
        step += 1;
        if (step === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_todo_seed",
                name: "todo",
                arguments: {
                  op: "init",
                  list: [{ phase: "Cleanup", tasks: ["Persisted item"] }],
                },
              },
            ],
          };
        }
        return { type: "text", text: "Seeded persisted todo." };
      });

      await promptAndWaitSettled(host.oc, host.collector, {
        sessionID: session.id,
        text: "请写入一条持久化 todo",
      });

      const beforeDelete = await readZooSessionState(
        host.zoo,
        session.id,
        ctx.directory,
      );
      ctx.checks.add({
        id: "todo_persisted_before_delete",
        title: "删除前 ZooRpc.getSessionState 存在持久化 todo",
        status: beforeDelete.todos.length === 1,
        detail: `todos=${JSON.stringify(beforeDelete.todos)}`,
        evidence: "ZooRpc.getSessionState",
      });

      let resolveTodoRemoved: (() => void) | undefined;
      const todoRemovedPromise = new Promise<void>((resolve) => {
        resolveTodoRemoved = resolve;
      });
      const unsub = onZooStateChanged(host.zoo, (data) => {
        if (data.sessionID === session.id && data.reason === "todo") {
          resolveTodoRemoved?.();
        }
      });

      try {
        const deletedEventPromise = host.collector.waitFor(
          (ev) =>
            ev.type === "session.deleted" &&
            (ev.data as { sessionID?: unknown } | undefined)?.sessionID ===
              session.id,
          5_000,
          "session.deleted",
        );

        await host.oc.session.remove({ sessionID: session.id });
        await deletedEventPromise;
        await withTimeout(
          todoRemovedPromise,
          5_000,
          "rpc stateChanged after session.deleted",
        );
      } finally {
        unsub();
      }

      const afterDelete = await readZooSessionState(
        host.zoo,
        session.id,
        ctx.directory,
      );
      ctx.checks.add({
        id: "todo_cleared_after_delete",
        title: "session.remove 后持久化 Todo 被清理（todos=[]）",
        status:
          afterDelete.todos.length === 0 &&
          afterDelete.foldedCount === 0 &&
          afterDelete.releasedCount === 0 &&
          afterDelete.subagents.length === 0,
        detail: `afterDelete=${JSON.stringify(afterDelete)}`,
        evidence: ["oc.session.remove", "ZooRpc.getSessionState"],
      });

      const disposeStart = Date.now();
      await host.dispose();
      closedCleanly = true;
      const disposeMs = Date.now() - disposeStart;
      ctx.checks.add({
        id: "host_shutdown_clean",
        title: "oc.close() 正常释放退出无报错或悬挂",
        status: disposeMs < 5_000,
        detail: `disposeMs=${disposeMs}`,
        evidence: "oc.close",
      });
    } finally {
      if (!closedCleanly) {
        await host.dispose().catch(() => {});
      }
    }
  },
};
