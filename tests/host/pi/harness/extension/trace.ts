import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const TRACE_PATH = process.env.ZOO_E2E_TRACE ?? "";

const LOAD_ID = randomUUID();

let seq = 0;

export function loadId(): string {
  return LOAD_ID;
}

export function tracePath(): string {
  return TRACE_PATH;
}

export function record(
  event: string,
  data: Record<string, unknown> = {},
): void {
  if (TRACE_PATH === "") return;
  seq += 1;
  const line = {
    ts: new Date().toISOString(),
    pid: process.pid,
    loadId: LOAD_ID,
    seq,
    event,
    ...data,
  };
  try {
    appendFileSync(TRACE_PATH, `${JSON.stringify(line)}\n`);
  } catch {}
}

export function sessionIdOf(ctx: ExtensionContext): string | undefined {
  const id = ctx.sessionManager.getSessionId();
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function excerpt(value: unknown, max = 400): string {
  const text = typeof value === "string" ? value : "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
