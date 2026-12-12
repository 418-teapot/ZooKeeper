import { setTimeout as delay } from "node:timers/promises";
import { OpenCode, type OpenCodeEvent } from "@opencode/sdk";
import {
  ZooRpc,
  type ZooRpcSessionState,
  type ZooRpcStateChangedEvent,
} from "../../../../src/adapters/opencode/rpc.js";
import type { CheckSink } from "./checks.js";
import type { IsolatedPaths } from "./env.js";
import type { MockLlmServer } from "./mock-llm.js";

export type OpenCodeInstance = OpenCode.Interface;
function createZooRpc(oc: OpenCodeInstance) {
  return oc.rpc(ZooRpc);
}
export type ZooRpcClient = ReturnType<typeof createZooRpc>;

export interface ScenarioContext {
  readonly repoRoot: string;
  readonly paths: IsolatedPaths;
  readonly directory: string;
  readonly mockLlm: MockLlmServer;
  readonly checks: CheckSink;
}

export interface ScenarioDefinition {
  readonly id: string;
  readonly title: string;
  readonly risk: string;
  readonly runtimeOverrides?: Record<string, unknown>;
  run(ctx: ScenarioContext): Promise<void>;
}

export interface EventWaiter {
  readonly events: OpenCodeEvent[];
  waitFor(
    predicate: (event: OpenCodeEvent) => boolean,
    timeoutMs?: number,
    description?: string,
  ): Promise<OpenCodeEvent>;
  close(): Promise<void>;
}

/** Races a promise against a hard timeout and clears the timer on settle. */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`操作超时（${timeoutMs}ms）：${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Creates an isolated embedded OpenCode instance and awaits plugin activation. */
export async function createOpenCodeHost(options: {
  directory: string;
  timeoutMs?: number;
}): Promise<{
  oc: OpenCodeInstance;
  zoo: ZooRpcClient;
  collector: EventWaiter;
  dispose: () => Promise<void>;
}> {
  const oc = await withTimeout(
    OpenCode.create({
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false, fff: false },
      config: { project: false, claude: false },
      instructions: { claude: false },
    }),
    10_000,
    "OpenCode.create",
  );

  const collector = startEventCollector(oc);
  try {
    await waitForZooKeeperPlugin(
      oc,
      options.directory,
      options.timeoutMs ?? 8_000,
    );
    const zoo = oc.rpc(ZooRpc);
    return {
      oc,
      zoo,
      collector,
      async dispose() {
        await withTimeout(collector.close(), 5_000, "collector.close");
        await withTimeout(oc.close(), 5_000, "oc.close");
      },
    };
  } catch (err) {
    await withTimeout(collector.close(), 5_000, "collector.close").catch(
      () => {},
    );
    await withTimeout(oc.close(), 5_000, "oc.close").catch(() => {});
    throw err;
  }
}

/** Polls `oc.plugin.list` until `zookeeper` is active or throws on failure. */
export async function waitForZooKeeperPlugin(
  oc: OpenCodeInstance,
  directory: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await oc.plugin.list({ location: { directory } });
    const entry = res.data.find((plugin) => plugin.id === "zookeeper");
    if (entry) {
      if (entry.state.status === "active") return;
      if (entry.state.status === "failed") {
        throw new Error(`zookeeper 插件激活失败：${entry.state.error}`);
      }
    }
    await delay(25);
  }
  const latest = await oc.plugin.list({ location: { directory } });
  throw new Error(
    `等待 zookeeper 插件激活超时（${timeoutMs}ms）：${JSON.stringify(latest.data)}`,
  );
}

/** Collects OpenCode host events in the background for deterministic awaiting. */
export function startEventCollector(oc: OpenCodeInstance): EventWaiter {
  const events: OpenCodeEvent[] = [];
  const waiters: Array<{
    predicate: (event: OpenCodeEvent) => boolean;
    resolve: (event: OpenCodeEvent) => void;
    reject: (err: Error) => void;
  }> = [];
  const controller = new AbortController();

  const loop = (async () => {
    try {
      const stream = oc.event.subscribe({
        signal: controller.signal,
      } as Parameters<OpenCodeInstance["event"]["subscribe"]>[0]);
      for await (const event of stream) {
        if (controller.signal.aborted) break;
        events.push(event);
        for (let i = waiters.length - 1; i >= 0; i--) {
          const waiter = waiters[i];
          if (waiter?.predicate(event)) {
            waiters.splice(i, 1);
            waiter.resolve(event);
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const failure = err instanceof Error ? err : new Error(String(err));
        for (const waiter of waiters.splice(0)) {
          waiter.reject(failure);
        }
      }
    }
  })();

  return {
    events,
    waitFor(predicate, timeoutMs = 10_000, description = "event") {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);

      return new Promise<OpenCodeEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`等待事件超时（${timeoutMs}ms）：${description}`));
        }, timeoutMs);

        const entry = {
          predicate,
          resolve: (ev: OpenCodeEvent) => {
            clearTimeout(timer);
            resolve(ev);
          },
          reject: (err: Error) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        waiters.push(entry);
      });
    },
    async close() {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      for (const waiter of waiters.splice(0)) {
        waiter.reject(new Error("EventCollector closed"));
      }
      await loop;
    },
  };
}

/** Sends a prompt and waits for the matching session execution completion. */
export async function promptAndWaitSettled(
  oc: OpenCodeInstance,
  collector: EventWaiter,
  input: {
    sessionID: string;
    text: string;
    timeoutMs?: number;
  },
): Promise<OpenCodeEvent> {
  const fromIndex = collector.events.length;
  const donePromise = collector.waitFor(
    (ev) => {
      const idx = collector.events.indexOf(ev);
      if (idx < fromIndex) return false;
      if (
        ev.type !== "session.execution.succeeded" &&
        ev.type !== "session.execution.failed" &&
        ev.type !== "session.execution.interrupted"
      ) {
        return false;
      }
      const data = ev.data as { sessionID?: unknown } | undefined;
      return data?.sessionID === input.sessionID;
    },
    input.timeoutMs ?? 15_000,
    `session ${input.sessionID} settled`,
  );
  await oc.session.prompt({
    sessionID: input.sessionID,
    text: input.text,
  });
  return donePromise;
}

/** Typed wrapper around `ZooRpc.getSessionState`. */
export async function readZooSessionState(
  zoo: ZooRpcClient,
  sessionID: string,
  directory: string,
): Promise<ZooRpcSessionState> {
  return (await zoo.getSessionState(
    { sessionID },
    { location: { directory } },
  )) as ZooRpcSessionState;
}

/** Typed wrapper around `ZooRpc.events.on("stateChanged", ...)`. */
export function onZooStateChanged(
  zoo: ZooRpcClient,
  handler: (event: ZooRpcStateChangedEvent) => void,
): () => void {
  return zoo.events.on("stateChanged", (ev) => {
    handler(ev.data as unknown as ZooRpcStateChangedEvent);
  });
}
