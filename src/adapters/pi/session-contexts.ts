import type { PiCommandCtx } from "./handoff-target.js";
import type { PiToolHostContext } from "./tool-host.js";

/** pi handler contexts kept per session for tools and commands. */
export interface PiSessionContexts {
  bind(sessionID: string | undefined, ctx: unknown): void;
  forSession(sessionID: string | undefined): PiToolHostContext | undefined;
  bindCommand(
    sessionID: string | undefined,
    ctx: PiCommandCtx | undefined,
  ): void;
  commandForSession(sessionID: string | undefined): PiCommandCtx | undefined;
  releaseSession(sessionID: string | undefined): void;
  release(): void;
}

function normalizeSessionID(sessionID: string | undefined): string | null {
  if (typeof sessionID !== "string") return null;
  return sessionID.trim() === "" ? null : sessionID;
}

interface SessionEntries {
  event?: PiToolHostContext;
  command?: PiCommandCtx;
}

/** Binds need a session id; a released session ignores later binds. */
export function createPiSessionContexts(): PiSessionContexts {
  let released = false;
  const bySession = new Map<string, SessionEntries>();
  const retired = new Set<string>();

  const claim = (sessionID: string | undefined): SessionEntries | undefined => {
    if (released) return undefined;
    const id = normalizeSessionID(sessionID);
    if (id === null || retired.has(id)) return undefined;
    const existing = bySession.get(id);
    if (existing !== undefined) return existing;
    const entries: SessionEntries = {};
    bySession.set(id, entries);
    return entries;
  };

  return {
    bind(sessionID, ctx) {
      if (ctx === undefined || ctx === null) return;
      const entries = claim(sessionID);
      if (entries === undefined) return;
      entries.event = ctx as PiToolHostContext;
    },
    forSession(sessionID) {
      const id = normalizeSessionID(sessionID);
      if (id === null) return undefined;
      return bySession.get(id)?.event;
    },
    bindCommand(sessionID, ctx) {
      if (ctx === undefined || ctx === null) return;
      const entries = claim(sessionID);
      if (entries === undefined) return;
      entries.command = ctx;
    },
    commandForSession(sessionID) {
      const id = normalizeSessionID(sessionID);
      if (id === null) return undefined;
      return bySession.get(id)?.command;
    },
    releaseSession(sessionID) {
      const id = normalizeSessionID(sessionID);
      if (id === null) return;
      bySession.delete(id);
      retired.add(id);
    },
    release() {
      released = true;
      bySession.clear();
      retired.clear();
    },
  };
}
