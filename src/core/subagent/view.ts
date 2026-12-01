import { homedir } from "node:os";
import {
  type DisplayHue,
  type PresentationStatus,
  SPINNER_FRAMES,
  STATUS_PRESENTATION,
  spinnerFrameIndex,
  TREE_BRANCH,
  TREE_LAST,
  TREE_PIPE,
} from "../display.js";
import type { RunSnapshot, RunStatus, RunSummary } from "./registry.js";
import type {
  MessageEndFact,
  RunFact,
  RunLog,
  ToolStartFact,
} from "./run-log.js";
import { contextTokens } from "./run-log.js";

/** Status to shared presentation mapping for run badges. */
export const RUN_PRESENTATION: Record<RunStatus, PresentationStatus> = {
  running: "active",
  done: "succeeded",
  error: "failed",
  aborted: "cancelled",
};

/** Compact token count: plain below 1000, then one decimal in k units. */
export function formatTokenCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const val = n / 1000;
  if (val >= 1000) return `${Math.round(val)}k`;
  return `${val.toFixed(1)}k`;
}

/** Styled piece of a card line; `agent` marks a colorizable name. */
export interface CardSegment {
  text: string;
  hue?: DisplayHue;
  agent?: string;
}

/** One rendered card row with its base color. */
export interface CardLine {
  text: string;
  hue: DisplayHue;
  segments?: CardSegment[];
  markdown?: boolean;
  truncateToWidth?: boolean;
  selected?: boolean;
}

/** Output lines shown while a card is collapsed. */
export const GLANCE_LINES = 3;

function formatSeconds(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Elapsed time as `m:ss`; an unset start renders `-:--`. */
export function formatElapsed(
  startedAt: number,
  now: number = Date.now(),
): string {
  if (!startedAt || startedAt <= 0) return "-:--";
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return formatSeconds(seconds);
}

function fit(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const keep = Math.max(1, limit - 1);
  return `${text.slice(0, keep)}…`;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function currentToolLine(tool: string | undefined): CardLine | undefined {
  if (tool === undefined || tool.length === 0) return undefined;
  return { text: tool, hue: "accent" };
}

const ESC = "\u001b";

const ANSI_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

function clean(text: string): string {
  return text.replace(ANSI_RE, "").replace(/\s+/g, " ").trim();
}

function shortenHome(path: string): string {
  const home = homedir();
  if (home.length > 0 && path.startsWith(home)) {
    const rest = path.slice(home.length);
    return rest.length === 0 ? "~" : `~${rest}`;
  }
  return path;
}

/** One-line tool call summary clipped to `width` columns. */
export function summarizeToolCall(
  name: string,
  args: Record<string, unknown> | undefined,
  width: number,
): string {
  const argsObj =
    args !== null && typeof args === "object" && !Array.isArray(args)
      ? args
      : {};
  let summary: string;
  switch (name) {
    case "bash": {
      const command =
        typeof argsObj.command === "string" ? argsObj.command : "";
      summary = command.length > 0 ? `$ ${clean(command)}` : "$ …";
      break;
    }
    case "read":
    case "write":
    case "edit": {
      const rawPath = argsObj.file_path ?? argsObj.path;
      const path =
        typeof rawPath === "string" && rawPath.length > 0
          ? shortenHome(clean(rawPath))
          : "…";
      summary = `${name} ${path}`;
      break;
    }
    default: {
      const json = JSON.stringify(argsObj) ?? "";
      summary = `${name} ${clean(json)}`;
      break;
    }
  }
  return fit(summary, Math.max(1, Math.floor(width)));
}

/** Count turns and tool calls; tokens reflect the last reported usage. */
export function deriveCounters(
  facts: readonly RunFact[],
  excludeToolCallIds?: ReadonlySet<string>,
): {
  turnCount: number;
  toolCallCount: number;
  tokens?: number;
} {
  let turnCount = 0;
  let toolCallCount = 0;
  let tokens: number | undefined;
  for (const fact of facts) {
    if (
      fact.type === "tool_start" &&
      !isExcludedDelegation(fact, excludeToolCallIds)
    ) {
      toolCallCount += 1;
    }
    if (fact.type !== "message_end") continue;
    turnCount += 1;
    const reported = contextTokens(fact.usage);
    if (reported !== undefined) tokens = reported;
  }
  return {
    turnCount,
    toolCallCount,
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

function messageText(fact: MessageEndFact): string {
  return fact.content
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text",
    )
    .map((part) => part.text)
    .join("");
}

function lastNonEmptyLine(text: string): string | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim().length > 0) return lines[i].trim();
  }
  return undefined;
}

interface TimelineEntry {
  at: number;
  lines: CardLine[];
}

function isExcludedDelegation(
  fact: ToolStartFact,
  childIds: ReadonlySet<string> | undefined,
): boolean {
  if (childIds === undefined || childIds.size === 0) return false;
  if (fact.toolName !== "subagent") return false;
  return fact.toolCallId !== undefined && childIds.has(fact.toolCallId);
}

function outputEntries(
  facts: readonly RunFact[],
  expanded: boolean,
  glance: number,
  width: number,
): TimelineEntry[] {
  const messages = facts.filter(
    (fact): fact is MessageEndFact => fact.type === "message_end",
  );
  const projected = messages
    .map((fact) => ({
      at: fact.at,
      line: lastNonEmptyLine(messageText(fact)),
    }))
    .filter(
      (entry): entry is { at: number; line: string } =>
        entry.line !== undefined,
    );
  const window = expanded ? projected : projected.slice(-glance);
  return window.map((entry) => ({
    at: entry.at,
    lines: [{ text: fit(entry.line, width), hue: "muted" as const }],
  }));
}

function toolEntries(
  facts: readonly RunFact[],
  expanded: boolean,
  glance: number,
  width: number,
  childIds: ReadonlySet<string>,
): TimelineEntry[] {
  const starts = facts
    .filter((fact): fact is ToolStartFact => fact.type === "tool_start")
    .filter((fact) => !isExcludedDelegation(fact, childIds));
  const window = expanded ? starts : starts.slice(-glance);
  const summaryWidth = Math.max(1, width - 2);
  return window.map((fact) => ({
    at: fact.at,
    lines: [
      {
        text: `→ ${summarizeToolCall(fact.toolName, fact.args, summaryWidth)}`,
        hue: "accent" as const,
      },
    ],
  }));
}

function statsText(
  facts: readonly RunFact[],
  startedAt: number,
  now: number,
  excludeToolCallIds?: ReadonlySet<string>,
): string {
  const counters = deriveCounters(facts, excludeToolCallIds);
  const elapsed = formatElapsed(startedAt, now);
  const parts = [
    `${counters.turnCount} ${plural(counters.turnCount, "turn")}`,
    `${counters.toolCallCount} ${plural(counters.toolCallCount, "tool")}`,
  ];
  if (counters.tokens !== undefined) {
    parts.push(`${formatTokenCount(counters.tokens)} token`);
  }
  parts.push(elapsed);
  return `⟳ ${parts.join(" · ")}`;
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}

/** Running title with spinner, agent, model, and label. */
export function renderProgressTitle(
  agent: string | undefined,
  label: string | undefined,
  frameSeq: number,
  model?: string,
): CardLine {
  const name = agent ?? "…";
  const labelPart =
    label !== undefined && label.length > 0 ? ` · ${label}` : "";
  const modelPart =
    model !== undefined && model.length > 0 ? ` · ${model}` : "";
  return {
    text: `${SPINNER_FRAMES[spinnerFrameIndex(frameSeq)]} subagent(${name})${modelPart}${labelPart}`,
    hue: "running",
  };
}

/** Settled title with marker, identity, and stats. */
export function renderTitle(
  marker: string,
  agent: string | undefined,
  label: string | undefined,
  hue: DisplayHue = "success",
  model?: string,
  stats?: string,
): CardLine {
  const name = agent ?? "…";
  const labelPart =
    label !== undefined && label.length > 0 ? ` · ${label}` : "";
  const modelPart =
    model !== undefined && model.length > 0 ? ` · ${model}` : "";
  const statsPart =
    stats !== undefined && stats.length > 0 ? ` · ${stats}` : "";
  const rest = ` subagent(${name})${modelPart}${labelPart}${statsPart}`;
  return {
    text: `${marker}${rest}`,
    hue,
    segments: [{ text: marker, hue }, { text: rest }],
  };
}

/** Run fields a card renders. */
export interface CardMeta {
  agent?: string;
  model?: string;
  status: RunStatus;
  startedAt: number;
  endedAt?: number;
  currentTool?: string;
  error?: string;
}

/** Render context; omitted glance lines and frame fall back to defaults. */
export interface CardOptions {
  width: number;
  expanded: boolean;
  glanceLines?: number;
  now?: number;
  frame?: number;
  rootId: string;
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>;
}

/** Render one run card, including its child runs. */
export function projectCard(
  log: RunLog,
  meta: CardMeta,
  opts: CardOptions,
): CardLine[] {
  const facts = log.facts();
  const now = opts.now ?? Date.now();
  const glance = opts.glanceLines ?? GLANCE_LINES;
  const frame = opts.frame ?? 0;
  const lines: CardLine[] = [];
  const childrenByParent = opts.childrenByParent;
  const children = childrenByParent.get(opts.rootId) ?? [];
  const childIds = new Set(children.map((child) => child.id));
  const childGroups = childEntries(children, frame, childrenByParent);

  if (meta.status === "running") {
    const tool = currentToolLine(meta.currentTool);
    const current: TimelineEntry[] =
      tool !== undefined ? [{ at: now, lines: [tool] }] : [];
    const output = outputEntries(facts, opts.expanded, glance, opts.width);
    const timeline = [
      ...toolEntries(facts, opts.expanded, glance, opts.width, childIds),
      ...output,
      ...childGroups.anchored,
      ...current,
    ].sort((a, b) => a.at - b.at);
    for (const entry of timeline) lines.push(...entry.lines);
    lines.push(...childGroups.unanchored);
    if (output.length === 0) {
      lines.push({ text: "(no output yet)", hue: "muted" });
    }
    lines.push({
      text: statsText(facts, meta.startedAt, now, childIds),
      hue: "muted",
    });
    return lines;
  }

  const presentation = STATUS_PRESENTATION[RUN_PRESENTATION[meta.status]];
  const title = renderTitle(
    presentation.glyph,
    meta.agent,
    undefined,
    presentation.hue,
    meta.model,
    statsText(facts, meta.startedAt, meta.endedAt ?? now, childIds),
  );
  lines.push(
    meta.status === "done"
      ? badgeFailures(title, countDescendantErrors(children, childrenByParent))
      : title,
  );
  if (meta.status === "error" && meta.error !== undefined) {
    lines.push({ text: meta.error, hue: "error", truncateToWidth: true });
  }
  for (const entry of [...childGroups.anchored].sort((a, b) => a.at - b.at)) {
    lines.push(...entry.lines);
  }
  lines.push(...childGroups.unanchored);

  let finalText = "";
  for (let i = facts.length - 1; i >= 0; i--) {
    const fact = facts[i];
    if (fact.type === "message_end") {
      finalText = messageText(fact);
      break;
    }
  }
  if (finalText.trim().length === 0) {
    lines.push({ text: "(no output)", hue: "muted" });
  } else if (opts.expanded) {
    lines.push({ text: finalText, hue: "muted", markdown: true });
  } else {
    lines.push({
      text: firstNonEmptyLine(finalText) ?? "",
      hue: "muted",
      truncateToWidth: true,
    });
  }

  return lines;
}

/** Running child shown in the collapsed fleet line. */
export interface FleetRunningSummary {
  agent: string;
  label?: string;
  elapsedMs?: number;
}

/** Render the collapsed one-line fleet summary. */
export function renderFleetCollapsed(
  primary: string,
  primaryColorized: string | undefined,
  summary: RunSummary,
  currentRunning?: FleetRunningSummary[],
  frameSeq: number = 0,
): CardLine {
  const primaryPart = primaryColorized ?? primary;
  const segments: CardSegment[] = [{ text: `◆ ${primaryPart}` }];

  if (summary.running > 0 && currentRunning !== undefined) {
    const spinner = SPINNER_FRAMES[spinnerFrameIndex(frameSeq)];
    const runningHue = STATUS_PRESENTATION.active.hue;
    for (const run of currentRunning) {
      segments.push({ text: " · " });
      segments.push({ text: spinner, hue: runningHue });
      segments.push({ text: " " });
      segments.push({ text: run.agent, agent: run.agent });
      const elapsed =
        run.elapsedMs === undefined
          ? "-:--"
          : formatSeconds(Math.max(0, Math.floor(run.elapsedMs / 1000)));
      segments.push({ text: ` ${elapsed}` });
    }
  }
  if (summary.done > 0) {
    segments.push({ text: " · " });
    segments.push({
      text: STATUS_PRESENTATION.succeeded.glyph,
      hue: STATUS_PRESENTATION.succeeded.hue,
    });
    segments.push({ text: ` ${summary.done}` });
  }
  if (summary.failed > 0) {
    segments.push({ text: summary.done > 0 ? " " : " · " });
    segments.push({
      text: STATUS_PRESENTATION.failed.glyph,
      hue: STATUS_PRESENTATION.failed.hue,
    });
    segments.push({ text: ` ${summary.failed}` });
  }
  if (summary.aborted > 0) {
    segments.push({
      text: summary.done > 0 || summary.failed > 0 ? " " : " · ",
    });
    segments.push({
      text: STATUS_PRESENTATION.cancelled.glyph,
      hue: STATUS_PRESENTATION.cancelled.hue,
    });
    segments.push({ text: ` ${summary.aborted}` });
  }

  const hue: DisplayHue =
    summary.running > 0
      ? "running"
      : summary.failed > 0
        ? "error"
        : summary.done > 0
          ? "success"
          : "muted";

  return { text: segments.map((s) => s.text).join(""), hue, segments };
}

function fleetGlyph(
  run: RunSnapshot,
  frameSeq: number,
): { glyph: string; hue: DisplayHue } {
  const presentation = STATUS_PRESENTATION[RUN_PRESENTATION[run.status]];
  if (presentation.spinner === true) {
    return {
      glyph: SPINNER_FRAMES[spinnerFrameIndex(frameSeq)],
      hue: presentation.hue,
    };
  }
  return { glyph: presentation.glyph, hue: presentation.hue };
}

/** Render fleet rows with tree prefixes; the selected row is flagged. */
export function renderFleetRows(
  entries: RunSnapshot[],
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>,
  selectedId: string | undefined,
  frameSeq: number,
  now: number,
): CardLine[] {
  const lines: CardLine[] = [];
  for (const run of entries) {
    const { glyph, hue } = fleetGlyph(run, frameSeq);
    lines.push(
      fleetRowLine(
        "",
        glyph,
        hue,
        fleetRowBody(run, now),
        run.id === selectedId,
      ),
    );
    lines.push(
      ...fleetChildRows(
        childrenByParent.get(run.id) ?? [],
        "",
        childrenByParent,
        selectedId,
        frameSeq,
        now,
      ),
    );
  }
  return lines;
}

function fleetChildRows(
  children: RunSnapshot[],
  ancestorPrefix: string,
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>,
  selectedId: string | undefined,
  frameSeq: number,
  now: number,
): CardLine[] {
  const lines: CardLine[] = [];
  children.forEach((child, index) => {
    const isLast = index === children.length - 1;
    const branch = isLast ? TREE_LAST : TREE_BRANCH;
    const { glyph, hue } = fleetGlyph(child, frameSeq);
    lines.push(
      fleetRowLine(
        `${ancestorPrefix}${branch} `,
        glyph,
        hue,
        fleetRowBody(child, now),
        child.id === selectedId,
      ),
    );
    const nested = childrenByParent.get(child.id);
    if (nested === undefined || nested.length === 0) return;
    const childPrefix = `${ancestorPrefix}${isLast ? "   " : TREE_PIPE}`;
    lines.push(
      ...fleetChildRows(
        nested,
        childPrefix,
        childrenByParent,
        selectedId,
        frameSeq,
        now,
      ),
    );
  });
  return lines;
}

function fleetRowLine(
  prefix: string,
  glyph: string,
  hue: DisplayHue,
  body: string,
  selected: boolean,
): CardLine {
  const segments: CardSegment[] = [{ text: prefix }, { text: glyph, hue }];
  const agentName = agentPrefixOf(body);
  if (agentName === undefined) {
    segments.push({ text: ` ${body}` });
  } else {
    segments.push({ text: " " });
    segments.push({ text: agentName, agent: agentName });
    segments.push({ text: body.slice(agentName.length) });
  }
  return {
    text: segments.map((s) => s.text).join(""),
    hue,
    segments,
    selected,
  };
}

function agentPrefixOf(body: string): string | undefined {
  const match = /^[^\s·]+/.exec(body);
  return match?.[0];
}

function fleetRowBody(run: RunSnapshot, now: number): string {
  const labelPart =
    run.label !== undefined && run.label.length > 0 ? ` · ${run.label}` : "";
  if (
    run.status === "aborted" &&
    run.endedAt !== undefined &&
    run.endedAt === run.startedAt
  ) {
    return `${run.agent}${labelPart}`;
  }
  const elapsed = formatElapsed(run.startedAt, run.endedAt ?? now);
  return `${run.agent}${labelPart} · ${elapsed}`;
}

function childActivity(child: RunSnapshot): string | undefined {
  if (child.status !== "running") return undefined;
  if (child.currentTool !== undefined && child.currentTool.length > 0) {
    return child.currentTool;
  }
  return lastUnfinishedTool(child.log.facts());
}

function lastUnfinishedTool(facts: readonly RunFact[]): string | undefined {
  const open: string[] = [];
  for (const fact of facts) {
    if (fact.type === "tool_start") {
      open.push(fact.toolName);
    } else if (fact.type === "tool_end") {
      const index = open.lastIndexOf(fact.toolName);
      if (index !== -1) open.splice(index, 1);
    }
  }
  return open.length > 0 ? open[open.length - 1] : undefined;
}

function childSubtreeLines(
  child: RunSnapshot,
  isLast: boolean,
  ancestorPrefix: string,
  frameSeq: number,
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>,
): CardLine[] {
  const { glyph, hue } = fleetGlyph(child, frameSeq);
  const labelPart =
    child.label !== undefined && child.label.length > 0
      ? ` · ${child.label}`
      : "";
  const activity = childActivity(child);
  const activityPart = activity !== undefined ? ` · ${activity}` : "";
  const branch = isLast ? TREE_LAST : TREE_BRANCH;
  const body = `subagent(${child.agent})${labelPart}${activityPart}`;
  const lines: CardLine[] = [
    { text: `${ancestorPrefix}${branch} ${glyph} ${body}`, hue },
  ];
  const children = childrenByParent.get(child.id) ?? [];
  const childPrefix = `${ancestorPrefix}${isLast ? "   " : TREE_PIPE}`;
  children.forEach((descendant, index) => {
    lines.push(
      ...childSubtreeLines(
        descendant,
        index === children.length - 1,
        childPrefix,
        frameSeq,
        childrenByParent,
      ),
    );
  });
  return lines;
}

function childEntries(
  children: RunSnapshot[],
  frameSeq: number,
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>,
): { anchored: TimelineEntry[]; unanchored: CardLine[] } {
  const anchored: TimelineEntry[] = [];
  const unanchored: CardLine[] = [];
  children.forEach((child, index) => {
    const lines = childSubtreeLines(
      child,
      index === children.length - 1,
      "",
      frameSeq,
      childrenByParent,
    );
    if (child.startedAt > 0) {
      anchored.push({ at: child.startedAt, lines });
    } else {
      unanchored.push(...lines);
    }
  });
  return { anchored, unanchored };
}

function countDescendantErrors(
  children: RunSnapshot[],
  childrenByParent: ReadonlyMap<string, RunSnapshot[]>,
): number {
  let count = 0;
  for (const child of children) {
    if (child.status === "error") count += 1;
    count += countDescendantErrors(
      childrenByParent.get(child.id) ?? [],
      childrenByParent,
    );
  }
  return count;
}

function badgeFailures(title: CardLine, failures: number): CardLine {
  if (failures <= 0) return title;
  const badge = `■ ${failures} failed`;
  const segments: CardSegment[] = [
    ...(title.segments ?? []),
    { text: " · " },
    { text: badge, hue: "error" },
  ];
  return { ...title, text: segments.map((s) => s.text).join(""), segments };
}
