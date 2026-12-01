import type { TodoStateStore } from "./store.js";
import type { TodoItemView } from "./types.js";

/** Read a session's tasks as a flat list. */
export type TodoSource = (sessionID: string) => Promise<TodoItemView[]>;

/** Adapt a todo store to a per-session reader. */
export function todoSourceFromStore(
  store: Pick<TodoStateStore, "get">,
): TodoSource {
  return async (sessionID) =>
    (await store.get(sessionID)).flatMap((phase) =>
      phase.tasks.map((task) =>
        task.blocker === undefined
          ? { content: task.content, status: task.status }
          : {
              content: task.content,
              status: task.status,
              blocker: task.blocker,
            },
      ),
    );
}
