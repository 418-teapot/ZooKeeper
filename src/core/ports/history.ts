import type { Projection } from "../context/lens.js";

/** Loads conversation history when no active round view exists. */
export type HistoryFetcher = (sessionId: string) => Promise<Projection>;

/** Optional host capability for cold-session history retrieval. */
export interface HistoryPort {
  fetchHistory: HistoryFetcher;
}
