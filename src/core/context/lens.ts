/** Message role; host-specific values are allowed. */
export type Role = "user" | "assistant" | (string & {});

/** Region classes that measurement and edits treat independently. */
export type RegionKind = "content" | "thinking" | "tool-input" | "tool-output";

/** Position of a region inside the projection. */
export interface InvocationRef {
  ordinal: number;
  regionIndex: number;
}

/** Tool call joined to its input and output regions. */
export interface Invocation {
  name: string;
  status?: string;
  input: InvocationRef;
  output?: InvocationRef;
}

/** Host transcript with tool-call joins indexed for region lookup. */
export interface Projection {
  messages: HostMessage[];
  invocations: Invocation[];
  byRegion: Map<string, Invocation>;
}

/** Text segment read on demand, returning its current content. */
export interface TextRegion {
  kind: RegionKind;
  get(): string;
}

/** Host usage numbers of one message; absent fields are unknown. */
export interface TokenUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** One transcript entry with measurable regions and optional usage. */
export interface HostMessage {
  role: Role;
  hidden: boolean;
  regions: TextRegion[];
  usage?: TokenUsage;
  compaction?: boolean;
}

/** Span and text of a stored block, as a folded view needs them. */
export interface BlockSpan {
  start: number;
  end: number;
  title?: string;
  summary: string;
}

/** One view line: either original messages or one folded block. */
export type ViewItem =
  | { type: "original"; start: number; end: number }
  | { type: "summary"; block: BlockSpan };

/** Rendered line pointing at a source message or a block summary. */
export type RenderEntry =
  | { kind: "source"; ordinal: number; line?: number }
  | { kind: "summary"; text: string; id?: number };

/** Text replacement applied to one region of one message. */
export interface RegionEdit {
  messageOrdinal: number;
  regionIndex?: number;
  text: string;
}

/**
 * Host operations the context pipeline needs.
 *
 * Mutating calls return a new conversation instead of editing the input in
 * place.
 */
export interface HostAdapter<THostConversation> {
  history(conversation: THostConversation): Projection;
  /** Must not mutate the input conversation; preview uses live input. */
  applyEdits(
    conversation: THostConversation,
    edits: RegionEdit[],
  ): THostConversation;
  materialize(
    conversation: THostConversation,
    plan: RenderEntry[],
  ): THostConversation;
  appendUserMessage(
    conversation: THostConversation,
    id: string,
    sessionId: string,
    text: string,
  ): THostConversation;
}

/**
 * Groups ordinals into units that keep tool calls together.
 *
 * Returns contiguous, non-overlapping spans covering every ordinal.
 */
export function computeUnits(
  invocations: Invocation[],
  messageCount: number,
): Array<{ start: number; end: number }> {
  if (messageCount <= 0) return [];

  const parent = Array.from({ length: messageCount }, (_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const next = parent[x];
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) parent[rootB] = rootA;
    else parent[rootA] = rootB;
  };

  for (const invocation of invocations) {
    const output = invocation.output;
    if (output === undefined) continue;
    const inputOrdinal = invocation.input.ordinal;
    const outputOrdinal = output.ordinal;
    if (
      inputOrdinal < 0 ||
      inputOrdinal >= messageCount ||
      outputOrdinal < 0 ||
      outputOrdinal >= messageCount
    ) {
      continue;
    }
    union(inputOrdinal, outputOrdinal);
  }

  const bounds = new Map<number, { min: number; max: number }>();
  for (let ordinal = 0; ordinal < messageCount; ordinal++) {
    const root = find(ordinal);
    const bound = bounds.get(root);
    if (bound === undefined) bounds.set(root, { min: ordinal, max: ordinal });
    else bound.max = ordinal;
  }
  const hulls = [...bounds.values()].sort((a, b) => a.min - b.min);

  const units: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const hull of hulls) {
    const start = hull.min;
    const end = hull.max + 1;
    const last = units[units.length - 1];
    if (last !== undefined && start < last.end) {
      if (end > last.end) last.end = end;
      cursor = last.end;
      continue;
    }
    while (cursor < start) {
      units.push({ start: cursor, end: cursor + 1 });
      cursor += 1;
    }
    units.push({ start, end });
    cursor = end;
  }
  while (cursor < messageCount) {
    units.push({ start: cursor, end: cursor + 1 });
    cursor += 1;
  }
  return units;
}

/** Builds the lookup key of one region reference. */
export function regionKey(ref: InvocationRef): string {
  return `${ref.ordinal}:${ref.regionIndex}`;
}

/** Joins messages with invocations and indexes them by region key. */
export function project(
  messages: HostMessage[],
  invocations: Invocation[],
): Projection {
  const byRegion = new Map<string, Invocation>();
  for (const invocation of invocations) {
    byRegion.set(regionKey(invocation.input), invocation);
    if (invocation.output !== undefined) {
      byRegion.set(regionKey(invocation.output), invocation);
    }
  }
  return { messages, invocations, byRegion };
}

/** Returns the invocation that owns a region, if any. */
export function invocationForRegion(
  projection: Projection,
  ordinal: number,
  regionIndex: number,
): Invocation | undefined {
  return projection.byRegion.get(regionKey({ ordinal, regionIndex }));
}

/** Returns the regions of a message that match one kind. */
export function regionsOfKind(
  msg: HostMessage,
  kind: RegionKind,
): TextRegion[] {
  return msg.regions.filter((region) => region.kind === kind);
}
