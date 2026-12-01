import type { Projection } from "./lens.js";
import { invocationForRegion, regionsOfKind } from "./lens.js";

/** Defines span identity; projection changes invalidate every stored block. */
export function canon(snapshot: Projection, ordinal: number): string {
  const msg = snapshot.messages[ordinal];
  const content = regionsOfKind(msg, "content").map((region) => region.get());
  const thinking = regionsOfKind(msg, "thinking").map((region) => region.get());
  const toolNames: string[] = [];
  msg.regions.forEach((region, regionIndex) => {
    if (region.kind !== "tool-input" && region.kind !== "tool-output") {
      return;
    }
    toolNames.push(
      invocationForRegion(snapshot, ordinal, regionIndex)?.name ?? "",
    );
  });
  return JSON.stringify([msg.role, content, thinking, toolNames]);
}
