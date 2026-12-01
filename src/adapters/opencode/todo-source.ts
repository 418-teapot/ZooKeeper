import type { TodoSource } from "../../core/todo/source.js";
import type { TodoStatus } from "../../core/todo/types.js";
import { isTodoStatus } from "../../core/todo/types.js";

/** Todo fields the host returns before status mapping. */
export interface HostTodoItem {
  content: string;
  status: string;
  priority: string;
  id: string;
}

/** Minimal host client surface the todo source reads session todos with. */
export interface TinyClient {
  session: {
    todo: (opts: { path: { id: string } }) => Promise<{
      data: HostTodoItem[];
    }>;
  };
}

function toCoreStatus(status: string): TodoStatus | null {
  if (status === "cancelled") {
    return "abandoned";
  }
  return isTodoStatus(status) ? status : null;
}

/** Builds the todo source; cancelled host statuses become abandoned. */
export function todoSourceFromClient(client: TinyClient): TodoSource {
  return async (sessionID) => {
    const response = await client.session.todo({
      path: { id: sessionID },
    });
    return response.data.flatMap((todo) => {
      const status = toCoreStatus(todo.status);
      return status === null ? [] : [{ content: todo.content, status }];
    });
  };
}
