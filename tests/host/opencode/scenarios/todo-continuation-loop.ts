import { setTimeout as delay } from "node:timers/promises";
import { CONTINUATION_PROMPT } from "../../../../src/hooks/todo-continuation/decide.js";
import {
  createOpenCodeHost,
  promptAndWaitSettled,
  type ScenarioDefinition,
  withTimeout,
} from "../harness/runtime.js";

const EXPECTED_MAX_WAKES = 3;

function lastUserText(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((p) =>
          p &&
          typeof p === "object" &&
          typeof (p as { text?: unknown }).text === "string"
            ? (p as { text: string }).text
            : "",
        )
        .join("");
    }
  }
  return "";
}

export const todoContinuationLoop: ScenarioDefinition = {
  id: "todo-continuation-loop",
  title: "dolphin 未完成 todo 自动续跑注入与 max_wakes 收敛",
  risk: "未完成 todo 结束回合未触发自动续跑，或续跑突破 max_wakes 导致无限循环",
  async run(ctx) {
    const host = await createOpenCodeHost({ directory: ctx.directory });
    let watchTimer: ReturnType<typeof setInterval> | undefined;
    try {
      const session = await host.oc.session.create({
        location: { directory: ctx.directory },
        agent: "dolphin",
        title: "todo-continuation-test",
      });

      let continuationWakes = 0;
      let initialStarted = false;
      let resolveConverged: (() => void) | undefined;
      const convergedPromise = new Promise<void>((resolve) => {
        resolveConverged = resolve;
      });

      watchTimer = setInterval(() => {
        const succeededCount = host.collector.events.filter(
          (ev) =>
            ev.type === "session.execution.succeeded" &&
            (ev.data as { sessionID?: unknown } | undefined)?.sessionID ===
              session.id,
        ).length;
        if (succeededCount >= EXPECTED_MAX_WAKES + 1) {
          resolveConverged?.();
        }
      }, 25);

      ctx.mockLlm.setResponder((req) => {
        const lastMsg = req.messages.at(-1);
        const userText = lastUserText(req.messages);
        const isContinuation = userText.includes(CONTINUATION_PROMPT);

        if (isContinuation) {
          if (lastMsg?.role === "user") {
            continuationWakes += 1;
            return {
              type: "tool_calls",
              calls: [
                {
                  id: `call_view_wake_${continuationWakes}`,
                  name: "todo",
                  arguments: { op: "view" },
                },
              ],
            };
          }
          return {
            type: "text",
            text: `Continuation wake ${continuationWakes} done.`,
          };
        }

        if (!initialStarted && lastMsg?.role === "user") {
          initialStarted = true;
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_init_open_todo",
                name: "todo",
                arguments: {
                  op: "init",
                  list: [{ phase: "Work", tasks: ["Unfinished task"] }],
                },
              },
            ],
          };
        }
        return { type: "text", text: "Initial turn finished with open todo." };
      });

      const firstSettled = await promptAndWaitSettled(host.oc, host.collector, {
        sessionID: session.id,
        text: "请初始化任务并开始工作",
      });

      await withTimeout(
        convergedPromise,
        10_000,
        "todo continuation max_wakes",
      );
      clearInterval(watchTimer);
      watchTimer = undefined;

      // Wait briefly to confirm no extra wake fires past max_wakes.
      await delay(250);

      const continuationStarts = ctx.mockLlm.requests.filter(
        (r) =>
          r.messages.at(-1)?.role === "user" &&
          lastUserText(r.messages).includes(CONTINUATION_PROMPT),
      );
      const totalSucceeded = host.collector.events.filter(
        (ev) =>
          ev.type === "session.execution.succeeded" &&
          (ev.data as { sessionID?: unknown } | undefined)?.sessionID ===
            session.id,
      ).length;

      ctx.checks.add({
        id: "continuation_wake_injected",
        title:
          "存在未完成 todo 时自动通过 session.prompt 注入续跑提示并触发后续请求",
        status:
          firstSettled.type === "session.execution.succeeded" &&
          continuationWakes >= 1 &&
          continuationStarts.length >= 1,
        detail: `continuationWakes=${continuationWakes} continuationStarts=${continuationStarts.length}`,
        evidence: ["mock-llm request.messages", "session.execution.succeeded"],
      });

      ctx.checks.add({
        id: "continuation_bounded_by_max_wakes",
        title: `续跑次数严格受 max_wakes=${EXPECTED_MAX_WAKES} 限制并收敛`,
        status:
          continuationWakes === EXPECTED_MAX_WAKES &&
          continuationStarts.length === EXPECTED_MAX_WAKES &&
          totalSucceeded === EXPECTED_MAX_WAKES + 1,
        detail: `continuationWakes=${continuationWakes} totalSucceeded=${totalSucceeded} expectedWakes=${EXPECTED_MAX_WAKES}`,
        evidence: ["mock-llm requests", "oc.event.subscribe"],
      });
    } finally {
      if (watchTimer !== undefined) clearInterval(watchTimer);
      await host.dispose();
    }
  },
};
