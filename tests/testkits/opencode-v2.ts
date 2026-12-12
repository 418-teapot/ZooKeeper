import type { AgentEditor } from "@opencode/plugin/promise/agent";
import type {
  CommandDefinition,
  CommandEditor,
} from "@opencode/plugin/promise/command";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import type { SkillEditor } from "@opencode/plugin/promise/skill";
import type { ToolEditor, ToolHooks } from "@opencode/plugin/promise/tool";
import type { OpenCodeModelEntry } from "../../src/adapters/opencode/hooks.js";
import type { OpenCodePluginContext } from "../../src/adapters/opencode/publisher.js";
import type { ZooRpc } from "../../src/adapters/opencode/rpc.js";
import type { OpenCodeStorage } from "../../src/adapters/opencode/todo-store.js";

/** Async event queue with deterministic close on AbortSignal. */
export function createAsyncEventQueue() {
  type Entry = { event: unknown; settle?: () => void };
  const pending: Array<(result: IteratorResult<unknown>) => void> = [];
  const buffered: Entry[] = [];
  let activeSettle: (() => void) | undefined;
  let closed = false;

  function settleActive(): void {
    const fn = activeSettle;
    activeSettle = undefined;
    fn?.();
  }

  const queue = {
    push(event: unknown): void {
      if (closed) return;
      const waiter = pending.shift();
      if (waiter) {
        waiter({ value: event, done: false });
      } else {
        buffered.push({ event });
      }
    },
    emit(event: unknown): Promise<void> {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const waiter = pending.shift();
        if (waiter) {
          activeSettle = resolve;
          waiter({ value: event, done: false });
        } else {
          buffered.push({ event, settle: resolve });
        }
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      settleActive();
      while (buffered.length > 0) {
        buffered.shift()?.settle?.();
      }
      while (pending.length > 0) {
        pending.shift()?.({ value: undefined, done: true });
      }
    },
    iterable(signal?: AbortSignal): AsyncIterable<unknown> {
      if (signal) {
        if (signal.aborted) {
          queue.close();
        } else {
          signal.addEventListener("abort", () => queue.close(), { once: true });
        }
      }
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            settleActive();
            if (buffered.length > 0) {
              const entry = buffered.shift();
              activeSettle = entry?.settle;
              return Promise.resolve({
                value: entry?.event,
                done: false,
              });
            }
            if (closed) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve) => {
              pending.push(resolve);
            });
          },
          return: () => {
            queue.close();
            return Promise.resolve({ value: undefined, done: true });
          },
        }),
      };
    },
  };

  return queue;
}

/** Configuration for building an in-memory OpenCode V2 plugin context. */
export interface FakeOpenCodeContextOptions {
  directory?: string;
  agents?: Record<
    string,
    { mode?: "primary" | "subagent" | "all"; hidden?: boolean }
  >;
  tools?: Record<string, Record<string, unknown>>;
  models?:
    | OpenCodeModelEntry[]
    | (() => Promise<{ readonly data: ReadonlyArray<OpenCodeModelEntry> }>);
  storage?: Partial<OpenCodeStorage>;
  session?: Partial<OpenCodePluginContext["session"]>;
  onAgentTransform?: () => void;
  onSkillTransform?: () => void;
  onToolTransform?: () => void;
  onCommandTransform?: () => void;
  onHookRegister?: (name: string) => void;
}

/** Builds a complete in-memory OpenCode V2 plugin context for tests. */
export function createFakeOpenCodeContext(
  options: FakeOpenCodeContextOptions = {},
) {
  const events: string[] = [];
  const agents = new Map<string, Record<string, unknown>>();
  for (const [id, info] of Object.entries(options.agents ?? {})) {
    agents.set(id, {
      id,
      name: id,
      mode: info.mode ?? "primary",
      hidden: info.hidden ?? false,
      permissions: [],
      request: { settings: {}, headers: {}, body: {} },
    });
  }
  let defaultAgent: string | undefined;
  const skills = new Map<string, Record<string, unknown>>();
  const tools = new Map<string, Record<string, unknown>>(
    Object.entries(options.tools ?? {}),
  );
  const commands = new Map<string, CommandDefinition>();
  const storageMap = new Map<string, unknown>();

  let contextHook:
    | ((input: SessionHooks["context"]) => Promise<void> | void)
    | undefined;
  let beforeExecuteHook:
    | ((input: ToolHooks["execute.before"]) => Promise<void> | void)
    | undefined;
  let afterExecuteHook:
    | ((input: ToolHooks["execute.after"]) => Promise<void> | void)
    | undefined;
  let rpcHandlers: RpcHandlers<typeof ZooRpc> | undefined;
  const rpcEvents: Array<{ name: string; payload: unknown }> = [];

  const eventQueue = createAsyncEventQueue();
  let eventSubscribed = false;
  let eventAborted = false;

  const reg = (label: string): Promise<Registration> =>
    Promise.resolve({
      dispose: async () => {
        events.push(`dispose:${label}`);
      },
    });

  const ctx: OpenCodePluginContext = {
    location: { directory: options.directory ?? "/workspace" },
    storage: {
      get: async (key) => storageMap.get(key),
      set: async (key, value) => {
        storageMap.set(key, value);
      },
      remove: async (key) => {
        storageMap.delete(key);
      },
      ...options.storage,
    },
    session: {
      get: async () => ({}),
      context: async () => [],
      create: async () => ({ id: "ses-new" }),
      prompt: async () => ({}),
      switchAgent: async () => {},
      ...options.session,
      hook: (name, cb) => {
        options.onHookRegister?.(`session:${name}`);
        if (name === "context") {
          contextHook = cb as typeof contextHook;
        }
        return reg(`session-hook:${name}`);
      },
    },
    agent: {
      transform: (cb) => {
        options.onAgentTransform?.();
        const editor: AgentEditor = {
          list: () => [...agents.values()] as never,
          get: (id) => agents.get(id) as never,
          default: (id) => {
            defaultAgent = id;
          },
          update: (id, fn) => {
            const existing = agents.get(id);
            if (existing) fn(existing as never);
          },
          remove: (id) => {
            agents.delete(id);
          },
        };
        cb(editor);
        return reg("agent-transform");
      },
    },
    skill: {
      transform: (cb) => {
        options.onSkillTransform?.();
        const editor: SkillEditor = {
          list: () => [...skills.values()] as never,
          get: (id) => skills.get(id) as never,
          add: (skill) => {
            skills.set(skill.id, { ...skill });
          },
          update: (id, fn) => {
            const existing = skills.get(id);
            if (existing) fn(existing as never);
          },
          remove: (id) => {
            skills.delete(id);
          },
        };
        cb(editor);
        return reg("skill-transform");
      },
    },
    tool: {
      transform: (cb) => {
        options.onToolTransform?.();
        const editor: ToolEditor = {
          list: () => [...tools.values()] as never,
          get: (id) => tools.get(id) as never,
          namespace: () => {},
          add: (tool) => {
            tools.set(tool.name, { ...tool });
          },
          update: (id, fn) => {
            const existing = tools.get(id);
            if (existing) fn(existing as never);
          },
          remove: (id) => {
            tools.delete(id);
          },
        };
        cb(editor);
        return reg("tool-transform");
      },
      hook: (name, cb) => {
        options.onHookRegister?.(`tool:${name}`);
        if (name === "execute.before") {
          beforeExecuteHook = cb as typeof beforeExecuteHook;
        } else if (name === "execute.after") {
          afterExecuteHook = cb as typeof afterExecuteHook;
        }
        return reg(`tool-hook:${name}`);
      },
    },
    command: {
      transform: (cb) => {
        options.onCommandTransform?.();
        const editor: CommandEditor = {
          add: (def) => {
            commands.set(def.name, def);
          },
        };
        cb(editor);
        return reg("command-transform");
      },
    },
    model: {
      list: async () => {
        if (typeof options.models === "function") {
          return options.models();
        }
        return { data: options.models ?? [] };
      },
    },
    event: {
      subscribe: (opts) => {
        eventSubscribed = true;
        const signal = opts?.signal;
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              eventAborted = true;
              events.push("abort:event-stream");
            },
            { once: true },
          );
        }
        return eventQueue.iterable(signal) as never;
      },
    },
    rpc: {
      register: async (_def, handlers) => {
        rpcHandlers = handlers as RpcHandlers<typeof ZooRpc>;
        return {
          events: {
            emit: async (name: string, payload: unknown) => {
              rpcEvents.push({ name, payload });
            },
          },
          dispose: async () => {
            events.push("dispose:rpc");
          },
        };
      },
    },
  };

  return {
    ctx,
    events,
    agents,
    getDefaultAgent: () => defaultAgent,
    skills,
    tools,
    commands,
    storageMap,
    getContextHook: () => contextHook,
    getBeforeExecuteHook: () => beforeExecuteHook,
    getAfterExecuteHook: () => afterExecuteHook,
    pushEvent: (event: unknown) => eventQueue.push(event),
    emitEvent: (event: unknown) => eventQueue.emit(event),
    closeEvents: () => eventQueue.close(),
    isEventSubscribed: () => eventSubscribed,
    isEventAborted: () => eventAborted,
    getRpcHandlers: () => rpcHandlers,
    rpcEvents,
  };
}
