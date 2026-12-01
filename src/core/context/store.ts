import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../../utils/logger.js";
import { isRecord } from "../records.js";
import {
  type Block,
  type BlockStatus,
  deriveNextBlockId,
  findActiveOverlap,
  markKey,
  type Nudges,
  type SessionState,
} from "./state.js";

/** Schema version written to disk; files of other versions load empty. */
export const SCHEMA_VERSION = 2;

const DEFAULT_STORAGE_DIR = join(homedir(), ".zoo", "storage");

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]+$/;

interface PersistedBlock {
  start: number;
  end: number;
  title?: string;
  summary: string;
  spanHash: string;
  status: BlockStatus;
  compressedTokens: number;
  summaryTokens: number;
  createdAt: number;
}

interface PersistedMark {
  anchorOrdinal: number;
  regionIndex?: number;
  content: string;
  contentHash?: string;
  contentTokens?: number;
  effective: boolean;
  markedAt: number;
  effectiveAt?: number;
  releasedAt?: number;
}

interface PersistedState {
  schema: number;
  blocks: Record<string, PersistedBlock>;
  marks: Record<string, PersistedMark>;
  nudges?: Nudges;
  nextBlockId?: number;
  lastUpdated: string;
}

/** Reads and writes the state file of each session under a directory. */
export interface StateStore {
  readonly dir: string;
  /** Never throws: corrupt or legacy files load empty; save replaces them. */
  load(sessionId: string): SessionState;
  save(sessionId: string, state: SessionState): void;
  delete(sessionId: string): void;
}

const BLOCK_STATUSES: readonly string[] = ["active", "consumed", "stale"];

function parseBlockStatus(value: Record<string, unknown>): BlockStatus | null {
  const status = value.status;
  if (status !== undefined) {
    return typeof status === "string" && BLOCK_STATUSES.includes(status)
      ? (status as BlockStatus)
      : null;
  }
  if (typeof value.active === "boolean") {
    return value.active ? "active" : "consumed";
  }
  return null;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parsePersistedBlock(value: unknown): Block | null {
  if (!isRecord(value)) return null;
  const start = value.start;
  const end = value.end;
  const title = value.title;
  const summary = value.summary;
  const spanHash = value.spanHash;
  const status = parseBlockStatus(value);
  const compressedTokens = value.compressedTokens;
  const summaryTokens = value.summaryTokens;
  const createdAt = value.createdAt;
  if (!isNonNegInt(start) || !isNonNegInt(end) || start >= end) return null;
  if (typeof summary !== "string") return null;
  if (typeof spanHash !== "string") return null;
  if (status === null) return null;
  if (!isNonNegInt(compressedTokens) || !isNonNegInt(summaryTokens)) {
    return null;
  }
  if (!isNonNegInt(createdAt)) return null;
  const block: Block = {
    start,
    end,
    summary,
    spanHash,
    status,
    compressedTokens,
    summaryTokens,
    createdAt,
  };
  if (typeof title === "string") block.title = title;
  return block;
}

function parsePersistedMark(value: unknown): PersistedMark | null {
  if (!isRecord(value)) return null;
  const anchorOrdinal = value.anchorOrdinal;
  const regionIndex = value.regionIndex;
  const content = value.content;
  const contentHash = value.contentHash;
  const contentTokens = value.contentTokens;
  const effective = value.effective;
  const markedAt = value.markedAt;
  const effectiveAt = value.effectiveAt;
  const releasedAt = value.releasedAt;
  if (!isNonNegInt(anchorOrdinal)) return null;
  if (regionIndex !== undefined && !isNonNegInt(regionIndex)) return null;
  if (typeof content !== "string") return null;
  if (contentHash !== undefined && typeof contentHash !== "string") {
    return null;
  }
  if (contentTokens !== undefined && !isNonNegInt(contentTokens)) return null;
  if (typeof effective !== "boolean") return null;
  if (!isNonNegInt(markedAt)) return null;
  if (effectiveAt !== undefined && !isNonNegInt(effectiveAt)) return null;
  if (releasedAt !== undefined && !isNonNegInt(releasedAt)) return null;
  const mark: PersistedMark = {
    anchorOrdinal,
    content,
    effective,
    markedAt,
  };
  if (regionIndex !== undefined) mark.regionIndex = regionIndex;
  if (contentHash !== undefined) mark.contentHash = contentHash;
  if (contentTokens !== undefined) mark.contentTokens = contentTokens;
  if (effectiveAt !== undefined) mark.effectiveAt = effectiveAt;
  if (releasedAt !== undefined) mark.releasedAt = releasedAt;
  return mark;
}

function parseNudges(value: unknown): Nudges | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  const nudges: Nudges = {};
  const last = value.lastNudgeTokens;
  if (last !== undefined) {
    if (!isNonNegInt(last)) return undefined;
    nudges.lastNudgeTokens = last;
  }
  const credit = value.pendingReclaimTokens;
  const anchor = value.reclaimMeasurement;
  if (isNonNegInt(credit) && isNonNegInt(anchor)) {
    nudges.pendingReclaimTokens = credit;
    nudges.reclaimMeasurement = anchor;
  }
  return nudges;
}

/** Creates a store; the default directory is under the user home. */
export function createStateStore(storageDir?: string): StateStore {
  const dir = storageDir ?? DEFAULT_STORAGE_DIR;

  const empty = (): SessionState => ({ blocks: new Map(), marks: new Map() });

  const load = (sessionId: string): SessionState => {
    try {
      if (!SAFE_SESSION_ID_RE.test(sessionId)) return empty();
      const filePath = join(dir, `${sessionId}.json`);
      if (!existsSync(filePath)) return empty();
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed)) return empty();
      if (parsed.schema !== SCHEMA_VERSION) return empty();
      if (!isRecord(parsed.blocks) || !isRecord(parsed.marks)) return empty();

      const blocks = new Map<number, Block>();
      const state: SessionState = { blocks, marks: new Map() };
      for (const [key, value] of Object.entries(parsed.blocks)) {
        const id = Number(key);
        if (!Number.isInteger(id) || id < 1) return empty();
        const block = parsePersistedBlock(value);
        if (block === null) return empty();
        const conflict =
          block.status === "active"
            ? findActiveOverlap(state, block.start, block.end)
            : undefined;
        if (conflict !== undefined) {
          log.warn({
            hook: "context-pruning",
            event: "state_load_rejected",
            sessionId,
            reason: "overlapping active blocks",
            blockId: id,
            start: block.start,
            end: block.end,
            conflictBlockId: conflict.id,
            conflictStart: conflict.block.start,
            conflictEnd: conflict.block.end,
          });
          return empty();
        }
        blocks.set(id, block);
      }

      const marks = state.marks;
      for (const [, value] of Object.entries(parsed.marks)) {
        const mark = parsePersistedMark(value);
        if (mark === null) return empty();
        marks.set(markKey(mark.anchorOrdinal, mark.regionIndex), mark);
      }

      const next = parsed.nextBlockId;
      state.nextBlockId = isNonNegInt(next) ? next : deriveNextBlockId(blocks);
      const nudges = parseNudges(parsed.nudges);
      if (nudges !== undefined) state.nudges = nudges;
      return state;
    } catch {
      return empty();
    }
  };

  const save = (sessionId: string, state: SessionState): void => {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      throw new Error(`unpersistable session id: ${sessionId}`);
    }
    mkdirSync(dir, { recursive: true });

    const blocksRecord: Record<string, PersistedBlock> = {};
    for (const [id, block] of state.blocks) {
      const entry: PersistedBlock = {
        start: block.start,
        end: block.end,
        summary: block.summary,
        spanHash: block.spanHash,
        status: block.status,
        compressedTokens: block.compressedTokens,
        summaryTokens: block.summaryTokens,
        createdAt: block.createdAt,
      };
      if (block.title !== undefined) entry.title = block.title;
      blocksRecord[String(id)] = entry;
    }

    const marksRecord: Record<string, PersistedMark> = {};
    for (const [key, mark] of state.marks) {
      const entry: PersistedMark = {
        anchorOrdinal: mark.anchorOrdinal,
        content: mark.content,
        effective: mark.effective,
        markedAt: mark.markedAt,
      };
      if (mark.regionIndex !== undefined) {
        entry.regionIndex = mark.regionIndex;
      }
      if (mark.contentHash !== undefined) {
        entry.contentHash = mark.contentHash;
      }
      if (mark.contentTokens !== undefined) {
        entry.contentTokens = mark.contentTokens;
      }
      if (mark.effectiveAt !== undefined) entry.effectiveAt = mark.effectiveAt;
      if (mark.releasedAt !== undefined) entry.releasedAt = mark.releasedAt;
      marksRecord[key] = entry;
    }

    const data: PersistedState = {
      schema: SCHEMA_VERSION,
      blocks: blocksRecord,
      marks: marksRecord,
      lastUpdated: new Date().toISOString(),
    };
    if (state.nudges !== undefined) data.nudges = state.nudges;
    if (state.nextBlockId !== undefined) {
      data.nextBlockId = state.nextBlockId;
    }

    const filePath = join(dir, `${sessionId}.json`);
    const tmpPath = join(dir, `.${sessionId}.json.tmp`);
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmpPath, filePath);
  };

  const remove = (sessionId: string): void => {
    try {
      if (!SAFE_SESSION_ID_RE.test(sessionId)) return;
      const filePath = join(dir, `${sessionId}.json`);
      const tmpPath = join(dir, `.${sessionId}.json.tmp`);
      if (existsSync(filePath)) unlinkSync(filePath);
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  };

  return { dir, load, save, delete: remove };
}
