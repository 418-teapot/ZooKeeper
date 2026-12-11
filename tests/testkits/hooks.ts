import {
  type HostTodoItem,
  type TinyClient,
  todoSourceFromClient,
} from "../../src/adapters/opencode/todo-source.js";
import type { TodoSource } from "../../src/core/todo/source.js";
import { todoSourceFromStore } from "../../src/core/todo/source.js";
import type { TodoStateStore } from "../../src/core/todo/store.js";
import type { TodoPhase } from "../../src/core/todo/types.js";

export type HostTodo = HostTodoItem;

export function mockClient(items: HostTodo[]): TinyClient {
  return {
    session: {
      todo: async () => ({ data: items }),
    },
  };
}

export function sourceOf(items: HostTodo[]): TodoSource {
  return todoSourceFromClient(mockClient(items));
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
