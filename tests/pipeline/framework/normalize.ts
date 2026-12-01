const REF_TOKEN_RE = /m\d{4}|\[m\d+\]/g;

export function normalizeRefs(text: string): string {
  return text.replace(REF_TOKEN_RE, "[mN]");
}

export function normalizeSnapshotValue(value: unknown): unknown {
  if (typeof value === "string") return normalizeRefs(value);
  if (Array.isArray(value)) return value.map(normalizeSnapshotValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = normalizeSnapshotValue(child);
    }
    return out;
  }
  return value;
}
