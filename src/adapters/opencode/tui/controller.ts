import type { ContextPruningConfig } from "../../../core/config-types.js";
import { formatPercent } from "../../../core/context/context-report.js";
import {
  computeContextReportLens,
  foldedLensTranscript,
} from "../../../core/context/context-report-lens.js";
import { fold } from "../../../core/context/fold.js";
import type { HostMessage } from "../../../core/context/lens.js";
import {
  computeCacheTrend,
  computeCumulativeCacheRate,
  computeTokenBreakdown,
  type TokenBreakdownResult,
} from "../../../core/context/lens-stats.js";
import { configuredProtectionMap } from "../../../core/context/protection-map.js";
import { materializeEffectiveMarks } from "../../../core/context/release.js";
import { createStateStore } from "../../../core/context/store.js";
import { log } from "../../../utils/logger.js";
import { history, sessionMessagesToRequestMessages } from "../history.js";
import type { SessionMessageInfo } from "../types.js";
import type { CategoryInfo } from "./subagent.js";

/** Host client, config, and setters the context panel controller drives. */
export interface ContextControllerDeps {
  client: {
    session: {
      context(input: { sessionID: string }): Promise<SessionMessageInfo[]>;
    };
  };
  state: {
    session: {
      get(id: string):
        | {
            tokens?: {
              input?: number;
              cache?: { read?: number; write?: number };
            };
          }
        | undefined;
    };
  };
  contextConfig: ContextPruningConfig;
  setCache: (v: string) => void;
  setCategories: (v: CategoryInfo | null) => void;
  setError: (v: boolean) => void;
  setTrendLabel: (v: string | null) => void;
  setTrend: (v: number | null) => void;
  setCumulative: (v: string) => void;
  setDetail: (v: TokenBreakdownResult | null) => void;
  setLoaded: (v: boolean) => void;
}

/** Message fetch, report compute, refresh, and dispose for the panel. */
export interface ContextController {
  fetchSessionMessages: (sessionId: string) => Promise<SessionMessageInfo[]>;
  compute: (
    sessionId: string,
    preFetched?: Promise<SessionMessageInfo[]>,
  ) => Promise<void>;
  scheduleRefresh: (sessionId: string) => void;
  cancel: () => void;
  dispose: () => void;
}

/** Builds the controller; refresh debounces, stale computes are dropped. */
export function createContextController(
  deps: ContextControllerDeps,
): ContextController {
  const {
    client,
    state: stateSlice,
    contextConfig,
    setCache,
    setCategories,
    setError,
    setTrendLabel,
    setTrend,
    setCumulative,
    setDetail,
    setLoaded,
  } = deps;

  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let requestSeq = 0;

  const store = createStateStore();

  async function fetchSessionMessages(
    sessionId: string,
  ): Promise<SessionMessageInfo[]> {
    const messages = await client.session.context({
      sessionID: sessionId,
    });
    return Array.isArray(messages) ? messages : [];
  }

  function clearDebounce(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  async function compute(
    sessionId: string,
    preFetched?: Promise<SessionMessageInfo[]>,
  ) {
    clearDebounce();
    const seq = ++requestSeq;
    try {
      const rawEntries = preFetched
        ? await preFetched
        : await fetchSessionMessages(sessionId);
      const entries: SessionMessageInfo[] = Array.isArray(rawEntries)
        ? rawEntries
        : [];
      const mapped = sessionMessagesToRequestMessages(entries);
      const view = history(mapped);

      let reportMessages: HostMessage[] = view.messages;
      let folded: HostMessage[] | undefined;
      try {
        const persisted = store.load(sessionId);
        const protection = configuredProtectionMap(
          view.messages,
          contextConfig,
        );
        reportMessages = materializeEffectiveMarks(
          view.messages,
          persisted,
          protection,
        );
        const { items } = fold(view, persisted);
        folded = foldedLensTranscript(items, reportMessages, persisted);
      } catch {
        folded = undefined;
      }

      const report = computeContextReportLens(folded ?? reportMessages);

      const trendResult = computeCacheTrend(view.messages);

      let cumulativeRate: number | null;
      const session = stateSlice.session.get(sessionId);
      if (session?.tokens) {
        const read = session.tokens.cache?.read ?? 0;
        const write = session.tokens.cache?.write ?? 0;
        const input = session.tokens.input ?? 0;
        const denom = input + read + write;
        cumulativeRate = denom > 0 ? read / denom : null;
      } else {
        cumulativeRate = computeCumulativeCacheRate(
          view.messages,
        ).cumulativeRate;
      }

      const breakdown = computeTokenBreakdown(view.messages);

      if (seq !== requestSeq) return;
      setDetail(breakdown);
      setCache(
        report.cacheHitRate !== null ? formatPercent(report.cacheHitRate) : "—",
      );
      if (trendResult.hasTrendData) {
        setTrendLabel(trendResult.trendLabel);
        setTrend(trendResult.trend);
      } else {
        setTrendLabel(null);
        setTrend(null);
      }
      setCumulative(
        cumulativeRate !== null ? formatPercent(cumulativeRate) : "—",
      );
      setCategories({
        user: report.categories.user,
        assistant: report.categories.assistant,
        tool: report.categories.tool,
        system: report.categories.system,
        total: report.total,
      });
      setLoaded(true);
      setError(false);
    } catch (err) {
      if (seq !== requestSeq) return;
      log.error({
        hook: "opencode-tui",
        event: "compute_error",
        sessionId,
        error: String(err),
      });
      setError(true);
    }
  }

  function scheduleRefresh(sessionId: string) {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void compute(sessionId);
    }, 2000);
  }

  function cancel(): void {
    clearDebounce();
    requestSeq += 1;
  }

  function dispose(): void {
    cancel();
  }

  return {
    fetchSessionMessages,
    compute,
    scheduleRefresh,
    cancel,
    dispose,
  };
}
