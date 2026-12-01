import type { Projection } from "../lens.js";
import { netReclaimTokens } from "../measure.js";
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../message-parts.js";
import { isProtectedOrdinal } from "../protection-map.js";
import { addPendingMark, markKey, type SessionState } from "../state.js";
import type { ProducerGateOptions, ProducerRunResult } from "./gate.js";
import { checkProducerGate } from "./gate.js";

const VOLATILE_FIELDS = new Set(["timestamp", "ts", "date"]);

/** Gate options of the duplicate tool-call producer. */
export type DedupProducerOptions = ProducerGateOptions;

/** Marks created by one dedup run and their reclaimable tokens. */
export type DedupRunResult = ProducerRunResult;
interface DedupEntry {
  ordinal: number;
  regionIndex: number;
  output: string;
  estimatedTokens: number;
}

function normalizeInput(input: unknown): unknown {
  if (input === null || input === undefined) return undefined;
  if (Array.isArray(input)) {
    return input.map(normalizeInput).filter((v) => v !== undefined);
  }
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (VOLATILE_FIELDS.has(key)) continue;
      const val = normalizeInput(record[key]);
      if (val !== undefined) {
        sorted[key] = val;
      }
    }
    return sorted;
  }
  return input;
}

function parseInputText(text: string): unknown {
  if (!text) return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function makeSignature(tool: string, input: unknown): string {
  return `${tool}::${JSON.stringify(normalizeInput(input))}`;
}

/** Marks repeated tool outputs, keeping the last call of each signature. */
export function runDedup(
  state: SessionState,
  snapshot: Projection,
  options: DedupProducerOptions,
): DedupRunResult {
  const messages = snapshot.messages;
  const prunedOrdinals = options.prunedOrdinals;

  const gate = checkProducerGate(snapshot, options);
  if (gate === null) return { created: 0, tokens: 0 };
  const protection = gate.protection;

  const alreadyMarked = new Set(state.marks.keys());

  const sigMap = new Map<string, DedupEntry[]>();
  for (const invocation of snapshot.invocations) {
    const output = invocation.output;
    if (output === undefined) continue;
    const outputRegion = messages[output.ordinal]?.regions[output.regionIndex];
    if (outputRegion?.kind !== "tool-output") continue;
    const input = invocation.input;
    const inputRegion = messages[input.ordinal]?.regions[input.regionIndex];
    if (inputRegion?.kind !== "tool-input") continue;
    if (prunedOrdinals?.(output.ordinal)) continue;
    if (isProtectedOrdinal(protection, output.ordinal)) continue;

    const status = invocation.status;
    if (status !== undefined && status !== "completed") continue;
    const tool = invocation.name;
    if (options.protectedTools?.includes(tool)) continue;
    const key = markKey(output.ordinal, output.regionIndex);
    if (alreadyMarked.has(key)) continue;

    const outputText = outputRegion.get();
    const estimatedTokens = netReclaimTokens(
      outputText,
      PRUNED_TOOL_OUTPUT_REPLACEMENT,
    );
    const signature = makeSignature(tool, parseInputText(inputRegion.get()));

    let entries = sigMap.get(signature);
    if (!entries) {
      entries = [];
      sigMap.set(signature, entries);
    }
    entries.push({
      ordinal: output.ordinal,
      regionIndex: output.regionIndex,
      output: outputText,
      estimatedTokens,
    });
  }

  let created = 0;
  let tokens = 0;
  const now = Date.now();

  for (const entries of sigMap.values()) {
    if (entries.length < 2) continue;

    entries.sort(
      (a, b) => a.ordinal - b.ordinal || a.regionIndex - b.regionIndex,
    );

    for (let i = 0; i < entries.length - 1; i++) {
      const entry = entries[i];

      if (entry.estimatedTokens <= 0) continue;

      if (
        addPendingMark(
          state,
          entry.ordinal,
          entry.regionIndex,
          entry.output,
          entry.estimatedTokens,
          now,
        )
      ) {
        created += 1;
        tokens += entry.estimatedTokens;
      }
    }
  }

  return { created, tokens };
}
