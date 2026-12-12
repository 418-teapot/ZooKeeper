import type { ScenarioDefinition } from "../harness/runtime.js";
import { contextAndCompressRoundtrip } from "./context-and-compress-roundtrip.js";
import { rpcColdAndTodo } from "./rpc-cold-and-todo.js";
import { sessionDeleteAndShutdown } from "./session-delete-and-shutdown.js";
import { startupSurface } from "./startup-surface.js";
import { todoContinuationLoop } from "./todo-continuation-loop.js";

export const SCENARIOS: readonly ScenarioDefinition[] = [
  startupSurface,
  rpcColdAndTodo,
  contextAndCompressRoundtrip,
  todoContinuationLoop,
  sessionDeleteAndShutdown,
];
