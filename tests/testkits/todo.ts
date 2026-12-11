import type { TodoPhase, TodoStatus } from "../../src/core/todo/types.js";

export function phase(
  name: string,
  ...tasks: Array<[string, TodoStatus]>
): TodoPhase {
  return {
    name,
    tasks: tasks.map(([content, status]) => ({ content, status })),
  };
}
