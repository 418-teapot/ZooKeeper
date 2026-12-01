import { normalizeSnapshotValue } from "./normalize.js";

const QUOTE_LIMIT = 120;

function quote(value: unknown): string {
  const text =
    typeof value === "string"
      ? JSON.stringify(value)
      : (JSON.stringify(value) ?? String(value));
  if (text.length <= QUOTE_LIMIT) return text;
  return `${text.slice(0, QUOTE_LIMIT)}…`;
}

function diffValues(
  actual: unknown,
  expected: unknown,
  path: string,
  out: string[],
): void {
  if (actual === expected) return;

  if (typeof actual !== typeof expected) {
    out.push(`${path}: expected ${quote(expected)} but got ${quote(actual)}`);
    return;
  }

  if (actual === null || expected === null) {
    out.push(`${path}: expected ${quote(expected)} but got ${quote(actual)}`);
    return;
  }

  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) {
      out.push(`${path}: expected ${quote(expected)} but got ${quote(actual)}`);
      return;
    }
    if (actual.length !== expected.length) {
      out.push(
        `${path}: expected ${expected.length} items but got ${actual.length}`,
      );
    }
    const max = Math.max(actual.length, expected.length);
    for (let i = 0; i < max; i++) {
      if (i >= actual.length || i >= expected.length) continue;
      diffValues(actual[i], expected[i], `${path}[${i}]`, out);
    }
    return;
  }

  if (typeof actual === "object") {
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(e)]);
    for (const key of keys) {
      if (!(key in a)) {
        out.push(`${path}.${key}: expected ${quote(e[key])} but got <missing>`);
        continue;
      }
      if (!(key in e)) {
        out.push(`${path}.${key}: expected <missing> but got ${quote(a[key])}`);
        continue;
      }
      diffValues(a[key], e[key], `${path}.${key}`, out);
    }
    return;
  }

  out.push(`${path}: expected ${quote(expected)} but got ${quote(actual)}`);
}

export function compareSnapshots(actual: unknown, expected: unknown): string[] {
  const out: string[] = [];
  diffValues(
    normalizeSnapshotValue(actual),
    normalizeSnapshotValue(expected),
    "$",
    out,
  );
  return out;
}
