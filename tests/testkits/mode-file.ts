import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function withModeFile(
  contents: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "zoo-mode-test-"));
  const path = join(dir, "mode.json");
  writeFileSync(path, contents);
  process.env.ZOO_MODE_FILE = path;
  try {
    await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function withMissingModeFile(
  fn: () => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "zoo-mode-missing-"));
  const path = join(dir, "mode.json");
  process.env.ZOO_MODE_FILE = path;
  try {
    await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
