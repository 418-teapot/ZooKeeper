import type { Projection } from "../lens.js";
import { netReclaimTokens } from "../measure.js";
import { PRUNED_TOOL_ERROR_INPUT_REPLACEMENT } from "../message-parts.js";
import { isProtectedOrdinal } from "../protection-map.js";
import { addPendingMark, markKey, type SessionState } from "../state.js";
import type { ProducerGateOptions, ProducerRunResult } from "./gate.js";
import { checkProducerGate } from "./gate.js";

/** Gate options of the failed tool-call producer. */
export type PurgeErrorsProducerOptions = ProducerGateOptions;

/** Marks created by one purge run and their reclaimable tokens. */
export type PurgeErrorsRunResult = ProducerRunResult;

/** Marks the input of failed tool calls that are not marked yet. */
export function runPurgeErrors(
  state: SessionState,
  snapshot: Projection,
  options: PurgeErrorsProducerOptions,
): PurgeErrorsRunResult {
  const messages = snapshot.messages;
  const prunedOrdinals = options.prunedOrdinals;

  const gate = checkProducerGate(snapshot, options);
  if (gate === null) return { created: 0, tokens: 0 };
  const protection = gate.protection;

  let created = 0;
  let tokens = 0;
  const now = Date.now();

  for (const invocation of snapshot.invocations) {
    if (invocation.status !== "error") continue;
    const inputRef = invocation.input;
    if (prunedOrdinals?.(inputRef.ordinal)) continue;
    if (isProtectedOrdinal(protection, inputRef.ordinal)) continue;
    if (options.protectedTools?.includes(invocation.name)) continue;

    const inputRegion =
      messages[inputRef.ordinal]?.regions[inputRef.regionIndex];
    if (inputRegion?.kind !== "tool-input") continue;

    if (state.marks.has(markKey(inputRef.ordinal, inputRef.regionIndex))) {
      continue;
    }
    const outputRef = invocation.output;
    if (
      outputRef !== undefined &&
      state.marks.has(markKey(outputRef.ordinal, outputRef.regionIndex))
    ) {
      continue;
    }

    const input = inputRegion.get();
    const inputReclaim = netReclaimTokens(
      input,
      PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    );
    if (inputReclaim <= 0) continue;

    if (
      addPendingMark(
        state,
        inputRef.ordinal,
        inputRef.regionIndex,
        input,
        inputReclaim,
        now,
      )
    ) {
      created += 1;
      tokens += inputReclaim;
    }
  }

  return { created, tokens };
}
