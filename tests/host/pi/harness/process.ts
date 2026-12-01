import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const POLL_INTERVAL_MS = 25;

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function descendantPids(pid: number): number[] | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    readdirSync(join("/proc", String(pid), "task"));
  } catch {
    return null;
  }
  const found = new Set<number>();
  const queue = [pid];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    let threads: string[];
    try {
      threads = readdirSync(join("/proc", String(current), "task"));
    } catch {
      continue;
    }
    for (const thread of threads) {
      let text: string;
      try {
        text = readFileSync(
          join("/proc", String(current), "task", thread, "children"),
          "utf8",
        );
      } catch {
        continue;
      }
      for (const field of text.split(/\s+/)) {
        if (!/^\d+$/.test(field)) continue;
        const child = Number(field);
        if (found.has(child)) continue;
        found.add(child);
        queue.push(child);
      }
    }
  }
  return [...found];
}

export async function waitForGone(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  if (!isAlive(pid)) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    if (!isAlive(pid)) return true;
  }
  return !isAlive(pid);
}
