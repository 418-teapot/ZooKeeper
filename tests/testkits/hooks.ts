import {
  createOpenCodeTodoSource,
  createOpenCodeTodoStore,
  type OpenCodeStorage,
} from "../../src/adapters/opencode/todo-store.js";
import { serializeSnapshot } from "../../src/core/todo/serialize.js";
import type { TodoSource } from "../../src/core/todo/source.js";
import { todoSourceFromStore } from "../../src/core/todo/source.js";
import type { TodoStateStore } from "../../src/core/todo/store.js";
import {
  isTodoStatus,
  type TodoItem,
  type TodoPhase,
} from "../../src/core/todo/types.js";

export interface HostTodo {
  content: string;
  status: string;
  priority?: string;
  id?: string;
  blocker?: string;
}

export function mockStorage(items: HostTodo[]): OpenCodeStorage {
  const tasks: TodoItem[] = items.map((item) => ({
    content: item.content,
    status: isTodoStatus(item.status) ? item.status : "abandoned",
    ...(item.blocker === undefined ? {} : { blocker: item.blocker }),
  }));
  const phases: TodoPhase[] =
    tasks.length > 0 ? [{ name: "Default", tasks }] : [];
  const snapshot = serializeSnapshot("init", phases);
  return {
    get: async () => snapshot,
    set: async () => {},
    remove: async () => {},
  };
}

export function sourceOf(items: HostTodo[]): TodoSource {
  return createOpenCodeTodoSource(createOpenCodeTodoStore(mockStorage(items)));
}

export function fakeStore(phases: TodoPhase[]): TodoStateStore {
  return {
    get: async () => phases,
    set: () => {},
    invalidate: () => {},
    serialize: <T>(fn: () => Promise<T>) => fn(),
  };
}

export function storeSource(phases: TodoPhase[]): TodoSource {
  return todoSourceFromStore(fakeStore(phases));
}
