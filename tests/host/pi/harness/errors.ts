export type HarnessErrorCode =
  | "pi.host_not_found"
  | "rpc.timeout"
  | "rpc.exited"
  | "rpc.spawn_failed"
  | "cli.invalid_argument"
  | "cli.unknown_scenario"
  | "cli.no_scenarios"
  | "scenario.unknown"
  | "scenario.failed";

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  readonly detail: string | undefined;

  constructor(code: HarnessErrorCode, message: string, detail?: string) {
    super(`${code}: ${message}`);
    this.name = "HarnessError";
    this.code = code;
    this.detail = detail;
  }
}
