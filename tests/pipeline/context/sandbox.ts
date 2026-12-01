import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ContextRuntime,
  createContextRuntime,
} from "../../../src/core/context/runtime.js";
import {
  createStateStore,
  type StateStore,
} from "../../../src/core/context/store.js";
import {
  _flushForTesting,
  _resetForTesting as _resetLoggerForTesting,
  initLogger,
} from "../../../src/utils/logger.js";

const SANDBOX_HOST = "pipeline-test";

function removeRoot(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

export interface PipelineSandbox {
  readonly root: string;
  readonly store: StateStore;
  readonly runtime: ContextRuntime;
  reset(): void;
  restart(): void;
  dispose(): void;
}

export function createPipelineSandbox(label: string): PipelineSandbox {
  const root = mkdtempSync(join(tmpdir(), `zoo-pipeline-${label}-`));

  const store = createStateStore(join(root, "storage"));
  const logDir = join(root, "log");
  let runtime = createContextRuntime(store);

  return {
    root,
    store,
    get runtime() {
      return runtime;
    },
    reset(): void {
      removeRoot(root);
      mkdirSync(root, { recursive: true });
      _resetLoggerForTesting();
      initLogger(SANDBOX_HOST, { logDir });
      runtime = createContextRuntime(store);
    },
    restart(): void {
      runtime = createContextRuntime(store);
    },
    dispose(): void {
      if (existsSync(root)) _flushForTesting();
      _resetLoggerForTesting();
      removeRoot(root);
    },
  };
}
