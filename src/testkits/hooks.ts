import {
  type HostTodoItem,
  type TinyClient,
  todoSourceFromClient,
} from "../adapters/opencode/todo-source.js";
import type { TodoSource } from "../core/todo/source.js";
import { todoSourceFromStore } from "../core/todo/source.js";
import type { TodoStateStore } from "../core/todo/store.js";
import type { TodoPhase } from "../core/todo/types.js";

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
