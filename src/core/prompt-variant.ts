/** Base wording and its GPT-specific replacement. */
export interface PromptVariantPair {
  readonly base: string;
  readonly gpt: string;
}

/** True when the last segment of `modelId` names a GPT model. */
export function isGptModel(modelId: string): boolean {
  const lastSegment = modelId.includes("/")
    ? modelId.slice(modelId.lastIndexOf("/") + 1)
    : modelId;
  return lastSegment.toLowerCase().includes("gpt");
}

/** Swaps variant wordings toward GPT or base text for the given model. */
export function applyModelVariant(
  text: string,
  modelId: string | undefined,
  variants: readonly PromptVariantPair[] | undefined,
): string {
  const useGpt = modelId !== undefined && isGptModel(modelId);
  let result = text;
  for (const pair of variants ?? []) {
    result = useGpt
      ? result.split(pair.base).join(pair.gpt)
      : result.split(pair.gpt).join(pair.base);
  }
  return result;
}

function wordingsOverlap(a: string, b: string): boolean {
  return a.includes(b) || b.includes(a);
}

/** Variants split by overlap check: the ones safe to apply, and the rest. */
export interface DisjointVariantList {
  readonly kept: readonly PromptVariantPair[];
  readonly dropped: readonly PromptVariantPair[];
}

/** Drops a pair whose wording nests inside itself or a kept pair. */
export function filterDisjointVariants(
  variants: readonly PromptVariantPair[],
): DisjointVariantList {
  const kept: PromptVariantPair[] = [];
  const dropped: PromptVariantPair[] = [];
  for (const pair of variants) {
    const selfConflict = wordingsOverlap(pair.base, pair.gpt);
    const keptConflict = kept.some(
      (other) =>
        wordingsOverlap(pair.base, other.base) ||
        wordingsOverlap(pair.base, other.gpt) ||
        wordingsOverlap(pair.gpt, other.base) ||
        wordingsOverlap(pair.gpt, other.gpt),
    );
    if (selfConflict || keptConflict) {
      dropped.push(pair);
      continue;
    }
    kept.push(pair);
  }
  return { kept, dropped };
}
