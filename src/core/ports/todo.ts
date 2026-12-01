import type { TodoSource } from "../todo/source.js";
import type { TodoStateStore } from "../todo/store.js";

/** get returns a copy; only set persists edits, inside serialize. */
export type TodoStateAccess = Pick<TodoStateStore, "get" | "set" | "serialize">;

/** Todo state access plus the source that supplies items. */
export interface TodoPort {
  todoStore: TodoStateAccess;
  todoSource: TodoSource;
}
