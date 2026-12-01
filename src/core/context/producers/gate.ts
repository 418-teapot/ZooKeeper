import type { Projection } from "../lens.js";
import { measureMessages } from "../measure.js";
import type { ProtectionMap } from "../protection-map.js";

/** Thresholds and exclusions that decide whether a producer runs. */
export interface ProducerGateOptions {
  minMessages: number;
  thresholdContext: number;
  contextLimit?: number;
  protection?: ProtectionMap;
  protectedTools?: string[];
  prunedOrdinals?: (ordinal: number) => boolean;
}

/** Marks created by one producer run and their reclaimable tokens. */
export interface ProducerRunResult {
  created: number;
  tokens: number;
}

/** Returns the protection map when the snapshot passes the gate, else null. */
export function checkProducerGate(
  snapshot: Projection,
  options: ProducerGateOptions,
): { protection: ProtectionMap } | null {
  const protection = options.protection;
  if (protection === undefined) return null;

  const messages = snapshot.messages;
  if (!messages || messages.length === 0) return null;
  const measured = measureMessages(messages);
  if (measured.messageCount <= options.minMessages) return null;

  if (options.contextLimit === undefined) return null;
  if (measured.total < options.contextLimit * options.thresholdContext) {
    return null;
  }
  return { protection };
}
