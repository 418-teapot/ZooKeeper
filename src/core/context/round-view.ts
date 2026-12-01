import type { HostMessage, Invocation, Projection } from "./lens.js";
import { project } from "./lens.js";
import { freezeProtectionMap, type ProtectionMap } from "./protection-map.js";
import type { NumberedItem } from "./view-refs.js";

/** Published round view: projection, line numbers and protection map. */
export interface RoundView {
  projection: Projection;
  numbered: NumberedItem[];
  protection?: ProtectionMap;
}

/** Copies the projection so that later region edits cannot reach it. */
export function freezeProjection(snapshot: Projection): Projection {
  const messages: HostMessage[] = snapshot.messages.map((message) => ({
    role: message.role,
    hidden: message.hidden,
    usage: message.usage === undefined ? undefined : { ...message.usage },
    compaction: message.compaction,
    regions: message.regions.map((region) => {
      const text = region.get();
      return { kind: region.kind, get: () => text };
    }),
  }));
  const invocations: Invocation[] = snapshot.invocations.map((invocation) => ({
    name: invocation.name,
    status: invocation.status,
    input: { ...invocation.input },
    output:
      invocation.output === undefined ? undefined : { ...invocation.output },
  }));
  return project(messages, invocations);
}

/** Copies the numbered items so that later changes cannot reach them. */
export function freezeNumberedView(numbered: NumberedItem[]): NumberedItem[] {
  return numbered.map(({ n, item }) => ({
    n,
    item:
      item.type === "original"
        ? { type: "original" as const, start: item.start, end: item.end }
        : {
            type: "summary" as const,
            block: {
              start: item.block.start,
              end: item.block.end,
              title: item.block.title,
              summary: item.block.summary,
            },
          },
  }));
}

/** Holds the latest round view of each session. */
export interface RoundViewRegistry {
  publish(sessionId: string, view: RoundView): void;
  get(sessionId: string): RoundView | undefined;
  clear(sessionId: string): void;
}

/** Creates a registry that freezes each view when it is published. */
export function createRoundViewRegistry(): RoundViewRegistry {
  const views = new Map<string, RoundView>();
  return {
    publish(sessionId, view) {
      views.set(sessionId, {
        projection: freezeProjection(view.projection),
        numbered: freezeNumberedView(view.numbered),
        ...(view.protection === undefined
          ? {}
          : { protection: freezeProtectionMap(view.protection) }),
      });
    },
    get(sessionId) {
      return views.get(sessionId);
    },
    clear(sessionId) {
      views.delete(sessionId);
    },
  };
}
