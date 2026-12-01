import type { Capabilities } from "./ports/index.js";
import type { CapabilityKey } from "./unit.js";

/** Capability values the host supplies; unset entries stay unbound. */
export interface CapabilityBindingsInput {
  values?: Partial<Capabilities>;
}

/** Values offered to units; `bind` returns only the keys the host set. */
export interface CapabilityBindings {
  readonly keys: ReadonlySet<CapabilityKey>;
  bind(): Partial<Capabilities>;
}

/**
 * Records which capability keys are set so selection can skip other units.
 */
export function capabilityBindings(
  input: CapabilityBindingsInput,
): CapabilityBindings {
  const values = input.values ?? {};

  const boundValues = Object.entries(values).filter(
    ([, value]) => value !== undefined,
  ) as [CapabilityKey, unknown][];

  const keys = new Set<CapabilityKey>(boundValues.map(([key]) => key));

  return {
    keys,
    bind(): Partial<Capabilities> {
      const bound: Record<string, unknown> = {};
      for (const [key, value] of boundValues) {
        bound[key] = value;
      }
      return bound as unknown as Partial<Capabilities>;
    },
  };
}
