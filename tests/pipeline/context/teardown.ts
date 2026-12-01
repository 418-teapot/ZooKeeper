import type { PipelineSandbox } from "./sandbox.js";

export function resetPipelineState(sandbox: PipelineSandbox): void {
  sandbox.reset();
}
