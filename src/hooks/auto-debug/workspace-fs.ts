import { readdir } from "node:fs/promises";
import type {
  AutoDebugDirEntry,
  AutoDebugFs,
} from "../../core/ports/autodebug.js";

function isMissing(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/** Directory reader that reports a missing case root as an empty list. */
export const defaultAutoDebugFs: AutoDebugFs = {
  async listDir(path: string): Promise<AutoDebugDirEntry[]> {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
      }));
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  },
};
