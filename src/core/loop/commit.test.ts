import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { restoreEnv, saveEnv } from "../../testkits/env.js";
import { _getBufferForTesting, _resetForTesting } from "../../utils/logger.js";
import { commitSettle } from "./commit.js";
import { createLoopEngine, type LoopSession, type Wake } from "./engine.js";
import type { Decision, SettledInput, SettleRequest } from "./settle.js";

let origDebug: string | undefined;

beforeEach(() => {
  origDebug = saveEnv("ZOO_DEBUG");
  process.env.ZOO_DEBUG = "1";
});

afterEach(() => {
  restoreEnv("ZOO_DEBUG", origDebug);
  _resetForTesting();
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const WAKER = "waker";

const WAKE: Decision = { kind: "wake", text: "go" };

const SILENT: Decision = { kind: "silence", reason: "empty" };

function request(signal: AbortSignal): SettleRequest {
  return { cause: "settled", hadActivity: true, signal };
}

function session(
  handle: (input: SettledInput) => Promise<Decision>,
  maxWakes = 3,
): LoopSession {
  const engine = createLoopEngine([{ name: WAKER, maxWakes, handle }]);
  return engine.createSession("s1");
}

function judgeEvents(): string[] {
  const names = new Set(["settle_cancelled", "wake_injected", "settle_silent"]);
  return _getBufferForTesting()
    .filter((entry) => names.has(String(entry.event)))
    .map((entry) => String(entry.event));
}

describe("commitSettle — cancelled before the verdict", () => {
  it("consults no strategy and commits nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    let consulted = 0;
    const delivered: Wake[] = [];
    const loop = session(async () => {
      consulted += 1;
      return WAKE;
    });

    const result = await commitSettle(
      loop,
      request(controller.signal),
      async (wake) => {
        delivered.push(wake);
        return "sent";
      },
    );

    assert.equal(result, null);
    assert.equal(consulted, 0, "no strategy is consulted");
    assert.deepEqual(delivered, [], "nothing is delivered");
    assert.equal(loop.used(WAKER), 0, "nothing is charged");
  });

  it("ends the settle between two strategies", async () => {
    const controller = new AbortController();
    let second = 0;
    const engine = createLoopEngine([
      {
        name: "first",
        maxWakes: 3,
        handle: async () => {
          controller.abort();
          return SILENT;
        },
      },
      {
        name: "second",
        maxWakes: 3,
        handle: async () => {
          second += 1;
          return WAKE;
        },
      },
    ]);
    const loop = engine.createSession("s1");
    let delivered = 0;

    const result = await commitSettle(
      loop,
      request(controller.signal),
      async () => {
        delivered += 1;
        return "sent";
      },
    );

    assert.equal(result, null);
    assert.equal(second, 0, "the later strategy is not consulted");
    assert.equal(delivered, 0);
    assert.equal(loop.used("second"), 0);
  });
});

describe("commitSettle — cancelled by the verdict", () => {
  it("drops the wake that arrived after the stop", async () => {
    const controller = new AbortController();
    const entered = deferred<void>();
    const gate = deferred<void>();
    const loop = session(async () => {
      entered.resolve();
      await gate.promise;
      return WAKE;
    });
    let delivered = 0;

    const pending = commitSettle(loop, request(controller.signal), async () => {
      delivered += 1;
      return "sent";
    });
    await entered.promise;
    controller.abort();
    gate.resolve();

    assert.equal(await pending, null);
    assert.equal(delivered, 0, "the cancelled verdict is not delivered");
    assert.equal(loop.used(WAKER), 0, "the cancelled verdict is not charged");
    assert.deepEqual(judgeEvents(), ["settle_cancelled"]);
  });
});

describe("commitSettle — commit", () => {
  it("charges the wake before the delivery starts", async () => {
    const loop = session(async () => WAKE);
    const charges: number[] = [];

    const result = await commitSettle(
      loop,
      request(new AbortController().signal),
      async (wake, signal) => {
        assert.equal(wake.name, WAKER);
        assert.equal(wake.text, "go");
        assert.equal(signal.aborted, false);
        charges.push(loop.used(WAKER));
        return "sent";
      },
    );

    assert.equal(result, "sent", "the delivery's result reaches the caller");
    assert.deepEqual(charges, [1], "the charge precedes the delivery");
    assert.equal(loop.used(WAKER), 1);
  });

  it("keeps the charge when the stop lands mid-delivery", async () => {
    const controller = new AbortController();
    const entered = deferred<void>();
    const release = deferred<void>();
    const loop = session(async () => WAKE, 1);

    const pending = commitSettle(loop, request(controller.signal), async () => {
      entered.resolve();
      await release.promise;
      return "sent";
    });
    await entered.promise;
    controller.abort();
    release.resolve();

    assert.equal(await pending, "sent", "the started delivery is awaited");
    assert.equal(loop.used(WAKER), 1, "the charge stands");

    let redelivered = 0;
    const again = await commitSettle(
      loop,
      request(new AbortController().signal),
      async () => {
        redelivered += 1;
        return "sent";
      },
    );
    assert.equal(again, null);
    assert.equal(redelivered, 0);
  });

  it("delivers nothing for a silent settle", async () => {
    const loop = session(async () => SILENT);
    let delivered = 0;

    const result = await commitSettle(
      loop,
      request(new AbortController().signal),
      async () => {
        delivered += 1;
        return "sent";
      },
    );

    assert.equal(result, null);
    assert.equal(delivered, 0);
    assert.equal(loop.used(WAKER), 0);
  });
});
