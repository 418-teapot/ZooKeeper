import { type LogEntry, log } from "../../utils/logger.js";
import type { ContextPruningConfig } from "../config-types.js";
import type { WorkPermit } from "../lifecycle/index.js";
import type { ToastPayload, ToolHost } from "../ports/tool-host.js";
import type { TransformOutput } from "../unit.js";
import { formatTokens } from "./context-report.js";
import { type FoldExpiryReason, fold } from "./fold.js";
import type {
  HostAdapter,
  HostMessage,
  Projection,
  RegionEdit,
  RenderEntry,
  ViewItem,
} from "./lens.js";
import { promptSideTokens } from "./measure.js";
import type { ModelLimitInfo } from "./model-limits.js";
import { type EligibilityConfig, evaluateNudge } from "./nudge.js";
import { runDedup } from "./producers/dedup.js";
import { runPurgeErrors } from "./producers/purge-errors.js";
import {
  configuredProtectionMap,
  type ProtectionMap,
} from "./protection-map.js";
import {
  computeEdits,
  flipReleasedMarks,
  pendingTokens,
  type ReleaseOptions,
  reclaimedTokens,
} from "./release.js";
import { planViewRender } from "./render-plan.js";
import {
  freezeNumberedView,
  freezeProjection,
  type RoundView,
} from "./round-view.js";
import type { ContextRuntime, RuntimeFlaggedState } from "./runtime.js";
import { checkSpan } from "./spanhash.js";
import { type Block, markStale, type SessionState } from "./state.js";
import { itemInterval, type NumberedItem, numberView } from "./view-refs.js";

function fractionOf(
  absolute: number,
  contextLimit: number | undefined,
): number | undefined {
  if (contextLimit === undefined || contextLimit <= 0) return undefined;
  return absolute / contextLimit;
}

interface StagedLog {
  event: string;
  fields: Record<string, unknown>;
}

interface PipelinePhaseContext {
  adapter: HostAdapter<unknown>;
  config: ContextPruningConfig;
  hasCompressTool?: boolean;
  toast?: (payload: ToastPayload) => void;
  sessionId: string;
  state: RuntimeFlaggedState;
  notices: string[];
  toasts: ToastPayload[];
  logs: StagedLog[];
  warn?: (entry: LogEntry) => void;
  messages: unknown;
  snapshot: Projection;
  view: HostMessage[];
  promptTokens: number;
  modelLimit: ModelLimitInfo | undefined;
  contextLimit: number | undefined;
  numbered: NumberedItem[];
  roundView: RoundView;
  protection?: ProtectionMap;
  foldedItems: ViewItem[];
  plan: RenderEntry[];
  eligibilityConfig: EligibilityConfig;
}

type PipelineInputs = Pick<
  PipelinePhaseContext,
  "adapter" | "config" | "hasCompressTool" | "toast" | "messages" | "warn"
>;

function readPhase(
  runtime: ContextRuntime,
  sessionId: string,
  state: RuntimeFlaggedState,
  inputs: PipelineInputs,
): PipelinePhaseContext {
  const { adapter, messages, config } = inputs;
  const snapshot = adapter.history(messages);
  const view = snapshot.messages;
  const modelLimit = runtime.modelLimit(sessionId);
  const protection = configuredProtectionMap(view, config);
  return {
    ...inputs,
    sessionId,
    state,
    messages,
    snapshot,
    view,
    promptTokens: promptSideTokens(view),
    modelLimit,
    contextLimit: modelLimit?.context,
    numbered: [],
    roundView: { projection: snapshot, numbered: [], protection },
    protection,
    foldedItems: [],
    plan: [],
    notices: [],
    toasts: [],
    logs: [],
    eligibilityConfig: {
      thresholdTokens: config.compress?.thresholdTokens,
    },
  };
}

function writtenTotals(
  state: RuntimeFlaggedState,
  edits: RegionEdit[],
  view: HostMessage[],
): { count: number; tokens: number } {
  const changing = new Set<string>();
  for (const edit of edits) {
    if (edit.regionIndex === undefined) continue;
    const region = view[edit.messageOrdinal]?.regions?.[edit.regionIndex];
    if (!region || region.get() === edit.text) continue;
    changing.add(`${edit.messageOrdinal}:${edit.regionIndex}`);
  }
  let count = 0;
  let tokens = 0;
  for (const mark of state.marks.values()) {
    if (mark.effective || mark.regionIndex === undefined) continue;
    if (!changing.has(`${mark.anchorOrdinal}:${mark.regionIndex}`)) continue;
    count++;
    tokens += mark.contentTokens ?? 0;
  }
  return { count, tokens };
}

function releasePhase(ctx: PipelinePhaseContext): void {
  const { adapter, config, state, sessionId } = ctx;
  const bypass = state.pendingViewChange === true;
  state.pendingViewChange = false;
  const curPendingTokens = pendingTokens(state);
  const releaseOptions: ReleaseOptions = {
    promptTokens: ctx.promptTokens,
    releasedPercent: config.releasedPercent,
    pendingViewChange: bypass,
    protection: ctx.protection,
  };
  const releaseEdits = computeEdits(state, ctx.view, releaseOptions);
  const written = writtenTotals(state, releaseEdits, ctx.view);
  ctx.messages = adapter.applyEdits(ctx.messages, releaseEdits);
  ctx.snapshot = adapter.history(ctx.messages);
  ctx.view = ctx.snapshot.messages;
  const released = flipReleasedMarks(state, releaseOptions);

  if (released.releasedCount > 0) {
    ctx.logs.push({
      event: "marks_released",
      fields: {
        sessionId,
        releasedCount: released.releasedCount,
        releasedTokens: released.releasedTokens,
        editCount: written.count,
        editTokens: written.tokens,
        pendingTokensBefore: curPendingTokens,
        promptTokens: ctx.promptTokens,
        ...(released.forced ? { forced: "view_change" } : {}),
      },
    });

    if (written.count > 0) {
      ctx.notices.push(
        `上下文清理：已折叠 ${written.count} 个工具调用，约回收 ${formatTokens(written.tokens)} tokens`,
      );
    }
  }
}

const EXPIRY_DIAGNOSTICS: Record<
  FoldExpiryReason,
  (snapshot: Projection, block: Block) => Record<string, unknown>
> = {
  boundary: () => ({ reason: "boundary-misaligned" }),
  "hash-invalid": (snapshot, block) => {
    const check = checkSpan(snapshot, block);
    return {
      reason: check.reason,
      storedHash: check.storedHash,
      currentHash: check.currentHash,
    };
  },
};

function foldPhase(ctx: PipelinePhaseContext): void {
  const { sessionId, state, snapshot } = ctx;
  const folded = fold(snapshot, state);
  if (folded.expired.length > 0) {
    for (const { id, reason } of folded.expired) {
      const block = state.blocks.get(id);
      if (block === undefined) continue;
      const entry = {
        hook: "context-pruning",
        event: "compress_block_stale",
        sessionId,
        blockId: id,
        start: block.start,
        end: block.end,
        historyLength: snapshot.messages.length,
        ...(block.title !== undefined ? { title: block.title } : {}),
      };
      ctx.warn?.({ ...entry, ...EXPIRY_DIAGNOSTICS[reason](snapshot, block) });
    }
    markStale(
      state,
      folded.expired.map((entry) => entry.id),
    );
  }
  if (folded.viewChanged) {
    state.pendingViewChange = true;
  }
  ctx.foldedItems = folded.items;
}

function producersPhase(ctx: PipelinePhaseContext): void {
  const { config, sessionId, state, snapshot } = ctx;
  const protection = ctx.protection;
  const covered = new Set<number>();
  for (const item of ctx.foldedItems) {
    if (item.type !== "summary") continue;
    const { start, end } = itemInterval(item);
    for (let ordinal = start; ordinal < end; ordinal++) covered.add(ordinal);
  }
  const prunedOrdinals = (ordinal: number): boolean => covered.has(ordinal);

  const dedupGate = config.dedup;
  if (
    dedupGate?.thresholdContext !== undefined &&
    dedupGate.minMessages !== undefined
  ) {
    const thresholdContext = fractionOf(
      dedupGate.thresholdContext,
      ctx.contextLimit,
    );
    if (thresholdContext !== undefined) {
      const result = runDedup(state, snapshot, {
        minMessages: dedupGate.minMessages,
        thresholdContext,
        contextLimit: ctx.contextLimit,
        protection,
        protectedTools: dedupGate.protectedTools,
        prunedOrdinals,
      });
      if (result.created > 0) {
        ctx.logs.push({
          event: "dedup_marked",
          fields: {
            sessionId,
            markedCount: result.created,
            markedTokens: result.tokens,
          },
        });
      }
    }
  }

  const purgeGate = config.purgeErrors;
  if (
    purgeGate?.thresholdContext !== undefined &&
    purgeGate.minMessages !== undefined
  ) {
    const thresholdContext = fractionOf(
      purgeGate.thresholdContext,
      ctx.contextLimit,
    );
    if (thresholdContext !== undefined) {
      const result = runPurgeErrors(state, snapshot, {
        minMessages: purgeGate.minMessages,
        thresholdContext,
        contextLimit: ctx.contextLimit,
        protection,
        protectedTools: purgeGate.protectedTools,
        prunedOrdinals,
      });
      if (result.created > 0) {
        ctx.logs.push({
          event: "purge-errors_marked",
          fields: {
            sessionId,
            markedCount: result.created,
            markedTokens: result.tokens,
          },
        });
      }
    }
  }
}

function publishPhase(ctx: PipelinePhaseContext): void {
  const { adapter, sessionId, state } = ctx;
  const numbered = numberView(
    ctx.foldedItems,
    (ordinal) => ctx.view[ordinal]?.hidden ?? true,
  );

  ctx.roundView = {
    projection: freezeProjection(ctx.snapshot),
    numbered: freezeNumberedView(numbered),
    protection: ctx.protection,
  };

  ctx.plan = planViewRender(ctx.view, ctx.foldedItems, numbered, state);
  ctx.messages = adapter.materialize(ctx.messages, ctx.plan);

  ctx.numbered = numbered;
  if (numbered.length > 0) {
    ctx.logs.push({
      event: "refs_assigned",
      fields: { sessionId, assigned: numbered.length },
    });
  }
}

function nudgePhase(ctx: PipelinePhaseContext): void {
  const { adapter, config, sessionId, state, view, toast, numbered } = ctx;
  const modelLimit = ctx.modelLimit;
  const nudgeConfig = config.nudge;
  if (!(ctx.hasCompressTool && nudgeConfig !== undefined && modelLimit)) {
    return;
  }
  const decision = evaluateNudge(state, view, nudgeConfig, {
    contextLimit: modelLimit.context,
    numbered,
    protection: ctx.protection,
    ...ctx.eligibilityConfig,
  });
  if (decision === null || decision.text === null) return;

  ctx.messages = adapter.appendUserMessage(
    ctx.messages,
    "zoo-nudge",
    sessionId,
    decision.text,
  );

  ctx.logs.push({
    event: "nudge_injected",
    fields: {
      sessionId,
      nudgeLevel: decision.level,
      tokens: decision.promptTokens,
      measuredTokens: decision.measuredTokens,
      anchor: decision.anchor,
      ...(decision.eligibility
        ? {
            startRef: decision.eligibility.startRef,
            endRef: decision.eligibility.endRef,
            reclaimTokens: decision.eligibility.reclaimTokens,
          }
        : {}),
    },
  });

  if (toast && decision.level !== null) {
    const percent = Math.round(
      (decision.promptTokens / modelLimit.context) * 100,
    );
    ctx.toasts.push({
      source: "context-pruning",
      level: decision.level === "urgent" ? "warning" : "info",
      text:
        decision.level === "urgent"
          ? `上下文吃紧：已用 ${percent}%`
          : `上下文渐满：已用 ${percent}%`,
    });
  }
}

interface PruneSummary {
  prunedToolCount: number;
  totalEff: number;
}

function summarizePhase(ctx: PipelinePhaseContext): PruneSummary {
  const state = ctx.state;
  let prunedToolCount = 0;
  for (const mark of state.marks.values()) {
    if (mark.effective) prunedToolCount += 1;
  }
  return { prunedToolCount, totalEff: reclaimedTokens(state) };
}

interface Round {
  ctx: PipelinePhaseContext;
  summary: PruneSummary;
}

function runRoundPhases(
  runtime: ContextRuntime,
  sessionId: string,
  state: RuntimeFlaggedState,
  inputs: PipelineInputs,
): Round {
  const ctx = readPhase(runtime, sessionId, state, inputs);
  releasePhase(ctx);
  foldPhase(ctx);
  producersPhase(ctx);
  publishPhase(ctx);
  nudgePhase(ctx);
  return { ctx, summary: summarizePhase(ctx) };
}

/** Runs the round phases; returns the input when the run is skipped. */
export async function contextPruningTransformHandler(
  runtime: ContextRuntime,
  permit: WorkPermit,
  adapter: HostAdapter<unknown>,
  messages: unknown,
  config: ContextPruningConfig,
  notify?: (text: string) => void,
  hasCompressTool?: boolean,
  toast?: (payload: ToastPayload) => void,
): Promise<unknown> {
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return messages;
  }
  if (!permit.isActive()) return messages;

  const committed = await runtime.commit(permit, (state) =>
    runRoundPhases(runtime, permit.sessionID, state, {
      adapter,
      messages,
      config,
      hasCompressTool,
      toast,
      warn: (entry) => log.warn(entry),
    }),
  );
  if (committed === undefined) return messages;

  runtime.publishRoundView(permit.sessionID, committed.ctx.roundView);

  for (const entry of committed.ctx.logs) {
    log.info({ hook: "context-pruning", event: entry.event, ...entry.fields });
  }
  for (const text of committed.ctx.notices) notify?.(text);
  for (const payload of committed.ctx.toasts) toast?.(payload);

  log.info({
    hook: "context-pruning",
    event: "prune_completed",
    sessionId: permit.sessionID,
    prunedToolCount: committed.summary.prunedToolCount,
    totalPruneTokens: committed.summary.totalEff,
    totalReclaimedTokens: committed.summary.totalEff,
  });

  return committed.ctx.messages;
}

/** Writes the transform result into the output and logs a crash instead. */
export async function handleContextPruning(
  runtime: ContextRuntime,
  permit: WorkPermit,
  output: TransformOutput,
  config: ContextPruningConfig,
  toolHost: ToolHost | undefined,
  hasCompressTool: boolean | undefined,
  adapter: HostAdapter<unknown>,
): Promise<void> {
  const sessionID = permit.sessionID;
  if (!permit.isActive()) return;
  try {
    output.messages = await contextPruningTransformHandler(
      runtime,
      permit,
      adapter,
      output.messages,
      config,
      toolHost
        ? (text: string) => {
            void toolHost.notify(sessionID, text);
          }
        : undefined,
      hasCompressTool,
      toolHost
        ? (payload: ToastPayload) => {
            toolHost.toast?.(sessionID, payload);
          }
        : undefined,
    );
  } catch (err) {
    log.error({
      hook: "plugin",
      event: "handler_crashed",
      sessionId: sessionID,
      handler: "contextPruning",
      error: String(err),
    });
  }
}

/** Prepared round data that the view page renders. */
export interface RoundPreview {
  lens: HostMessage[];
  rendered: Projection;
  plan: RenderEntry[];
  items: ViewItem[];
  numbered: NumberedItem[];
}

/** Inputs of one prepared round; the session state is not committed. */
export interface RoundPreviewInput {
  runtime: ContextRuntime;
  sessionId: string;
  state: SessionState;
  adapter: HostAdapter<unknown>;
  messages: unknown;
  config: ContextPruningConfig;
  hasCompressTool?: boolean;
}

/** Prepares a round on a state clone; returns undefined for empty messages. */
export function previewRound(
  input: RoundPreviewInput,
): RoundPreview | undefined {
  const { messages } = input;
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return undefined;
  }
  const { ctx } = runRoundPhases(
    input.runtime,
    input.sessionId,
    structuredClone(input.state),
    {
      adapter: input.adapter,
      messages,
      config: input.config,
      hasCompressTool: input.hasCompressTool,
    },
  );
  return {
    lens: ctx.view,
    rendered: input.adapter.history(ctx.messages),
    plan: ctx.plan,
    items: ctx.foldedItems,
    numbered: ctx.numbered,
  };
}
