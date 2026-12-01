import type {
  HostMessage,
  RegionEdit,
  RegionKind,
  TextRegion,
} from "./lens.js";
import { refPrefix } from "./view-refs.js";

/** Origin of a region; it decides whether a line ref can be injected. */
export type RegionProvenance =
  | "text"
  | "image"
  | "thinking"
  | "summary"
  | "reasoning"
  | "tool"
  | "other";

/** Text region whose text can be replaced. */
export interface WritableRegion extends TextRegion {
  set(text: string): void;
}

const regionProvenance = new WeakMap<TextRegion, RegionProvenance>();

/** Records the origin of a region for the injection checks. */
export function recordRegionProvenance(
  region: TextRegion,
  provenance: RegionProvenance,
): void {
  regionProvenance.set(region, provenance);
}

/** Creates a region that reads and writes the host text through closures. */
export function createWritableRegion(
  kind: RegionKind,
  read: () => string,
  write: (text: string) => void,
  provenance: RegionProvenance,
): WritableRegion {
  const region: WritableRegion = {
    kind,
    get: () => read(),
    set: (text) => {
      write(text);
    },
  };
  recordRegionProvenance(region, provenance);
  return region;
}

/** Reports whether a line ref can be injected into the region. */
export function isInjectableRegion(region: TextRegion): boolean {
  if (!region) return false;
  const provenance = regionProvenance.get(region);
  if (provenance === "text") return region.kind === "content";
  if (provenance === "tool") return region.kind === "tool-output";
  return false;
}

/** Returns the region that receives the line ref; tool output wins. */
export function pickInjectableRegion(
  msg: HostMessage,
): WritableRegion | undefined {
  for (const region of msg.regions) {
    if (region.kind === "tool-output" && isInjectableRegion(region)) {
      return region as WritableRegion;
    }
  }
  for (const region of msg.regions) {
    if (region.kind === "content" && isInjectableRegion(region)) {
      return region as WritableRegion;
    }
  }
  return undefined;
}

/** Prepends the ref of the line to the message text; false when none fits. */
export function injectLinePrefix(msg: HostMessage, line: number): boolean {
  const region = pickInjectableRegion(msg);
  if (region === undefined) return false;
  region.set(refPrefix(line) + region.get());
  return true;
}

/** Edits index the projection of the same conversation; misses are skipped. */
export function applyRegionEdits(
  lens: HostMessage[],
  edits: RegionEdit[],
): void {
  for (const edit of edits) {
    if (edit.regionIndex === undefined) continue;
    const region = lens[edit.messageOrdinal]?.regions?.[edit.regionIndex];
    if (!region) continue;
    (region as WritableRegion).set(edit.text);
  }
}
