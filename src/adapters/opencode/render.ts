import type { RegionEdit, RenderEntry } from "../../core/context/lens.js";
import { applyLineInjections } from "../../core/context/render-plan.js";
import { applyRegionEdits } from "../../core/context/writable-regions.js";
import { history } from "./history.js";
import type { ContextMessageEntry, ContextTextPart } from "./types.js";

/** Copies entries and their parts so host arrays stay untouched by edits. */
export function copyEntries(
  entries: ContextMessageEntry[],
): ContextMessageEntry[] {
  return entries.map((entry) => {
    if (entry === null || entry === undefined) return entry;
    const parts = entry.parts?.map(copyPart);
    return {
      ...entry,
      info: { ...entry.info },
      ...(parts === undefined ? {} : { parts }),
    };
  });
}

function copyPart(part: ContextTextPart): ContextTextPart {
  if (part === null || part === undefined) return part;
  const state = (part as { state?: Record<string, unknown> }).state;
  return state === undefined
    ? { ...part }
    : ({ ...part, state: { ...state } } as ContextTextPart);
}

/** Applies region edits in place to the copied history of these entries. */
export function applyEdits(
  entries: ContextMessageEntry[],
  edits: RegionEdit[],
): void {
  applyRegionEdits(history(entries).messages, edits);
}

function summaryEntry(text: string, id?: number): ContextMessageEntry {
  return {
    info: { role: "user", id: `zoo-fold-b${id ?? 0}`, synthetic: true },
    parts: [{ type: "text", text }],
  };
}

/** Renders the plan in place; summary rows become synthetic user entries. */
export function materialize(
  entries: ContextMessageEntry[],
  plan: RenderEntry[],
): ContextMessageEntry[] {
  applyLineInjections(history(entries).messages, plan);

  const out: ContextMessageEntry[] = [];
  for (const entry of plan) {
    out.push(
      entry.kind === "summary"
        ? summaryEntry(entry.text, entry.id)
        : entries[entry.ordinal],
    );
  }
  entries.length = 0;
  entries.push(...out);
  return entries;
}
