/** @jsxImportSource @opentui/solid */

import type { TuiPluginModule } from "@opencode-ai/plugin/tui";
import { type RGBA, TextAttributes } from "@opentui/core";
import { createSignal, onCleanup, onMount } from "solid-js";
import config from "../../../../config.toml" with { type: "toml" };
import { parseContextConfig } from "../../../core/config-parse.js";
import {
  formatPercent,
  formatTokens,
  progressBar,
} from "../../../core/context/context-report.js";
import type { TokenBreakdownResult } from "../../../core/context/lens-stats.js";
import type { RunSnapshot } from "../../../core/subagent/registry.js";
import { ensureLogger, log } from "../../../utils/logger.js";
import { openCodeProcessState } from "../process.js";
import { createSubagentSource } from "../subagent-source.js";
import { createContextController } from "./controller.js";
import type { CategoryInfo } from "./subagent.js";
import { formatDuration } from "./subagent.js";

const plugin: TuiPluginModule = {
  id: "zookeeper-tui",
  tui: async (api) => {
    const zooConfig = (config as { zoo?: unknown }).zoo ?? {};
    ensureLogger("opencode");

    const contextConfig = parseContextConfig(zooConfig);

    const [getCache, setCache] = createSignal<string>("—");
    const [getLoaded, setLoaded] = createSignal(false);
    const [getCategories, setCategories] = createSignal<CategoryInfo | null>(
      null,
    );
    const [getCollapsed, setCollapsed] = createSignal(false);
    const [getError, setError] = createSignal(false);
    const [getTrendLabel, setTrendLabel] = createSignal<string | null>(null);
    const [getTrend, setTrend] = createSignal<number | null>(null);
    const [getCumulative, setCumulative] = createSignal<string>("—");
    const [getExpandedSubIds, setExpandedSubIds] = createSignal<Set<string>>(
      new Set(),
    );
    const [getSubCollapsed, setSubCollapsed] = createSignal(false);
    const [getCacheCollapsed, setCacheCollapsed] = createSignal(false);
    const [getDistCollapsed, setDistCollapsed] = createSignal(false);
    const [getDetailCollapsed, setDetailCollapsed] = createSignal(false);
    const [getDetail, setDetail] = createSignal<TokenBreakdownResult | null>(
      null,
    );

    const controller = createContextController({
      client: api.client,
      state: api.state,
      contextConfig,
      setCache,
      setCategories,
      setError,
      setTrendLabel,
      setTrend,
      setCumulative,
      setDetail,
      setLoaded,
    });

    const KV_PANEL = "zookeeper.context_panel.collapsed";
    const KV_SUB = "zookeeper.subagent_panel.collapsed";
    const KV_CACHE = "zookeeper.cache_section.collapsed";
    const KV_DETAIL = "zookeeper.detail_section.collapsed";
    const KV_DIST = "zookeeper.distribution_section.collapsed";

    function makeCollapseToggle(
      get: () => boolean,
      set: (v: boolean) => void,
      kvKey: string,
    ): () => void {
      return () => {
        const next = !get();
        set(next);
        try {
          if (api.kv.ready) {
            api.kv.set(kvKey, next);
          }
        } catch (err) {
          log.debug({
            hook: "opencode-tui",
            event: "kv_write_failed",
            error: String(err),
          });
        }
      };
    }

    const toggleCollapsed = makeCollapseToggle(
      getCollapsed,
      setCollapsed,
      KV_PANEL,
    );
    const toggleSubCollapsed = makeCollapseToggle(
      getSubCollapsed,
      setSubCollapsed,
      KV_SUB,
    );
    const toggleCacheCollapsed = makeCollapseToggle(
      getCacheCollapsed,
      setCacheCollapsed,
      KV_CACHE,
    );
    const toggleDetailCollapsed = makeCollapseToggle(
      getDetailCollapsed,
      setDetailCollapsed,
      KV_DETAIL,
    );
    const toggleDistCollapsed = makeCollapseToggle(
      getDistCollapsed,
      setDistCollapsed,
      KV_DIST,
    );

    function ZookeeperPanel(props: {
      sessionId: string;
      theme: {
        primary: RGBA;
        text: RGBA;
        textMuted: RGBA;
        backgroundElement: RGBA;
        borderSubtle: RGBA;
        success: RGBA;
        warning: RGBA;
        error: RGBA;
      };
    }) {
      const [getNowTick, setNowTick] = createSignal(Date.now());
      const [getSubRuns, setSubRuns] = createSignal<RunSnapshot[]>([]);
      const [getHoveredOpenId, setHoveredOpenId] = createSignal<
        string | undefined
      >(undefined);
      const [getPanelWidth, setPanelWidth] = createSignal(28);
      let boxEl: any;
      let clockTimer: ReturnType<typeof setInterval> | undefined;

      onMount(() => {
        clockTimer = setInterval(() => setNowTick(Date.now()), 1000);

        setSubRuns([]);
        setExpandedSubIds(new Set<string>());

        try {
          if (api.kv.ready) {
            const restore = (kvKey: string, set: (v: boolean) => void) => {
              const saved = api.kv.get<boolean>(kvKey);
              if (saved !== undefined) set(saved);
            };
            restore(KV_PANEL, setCollapsed);
            restore(KV_SUB, setSubCollapsed);
            restore(KV_CACHE, setCacheCollapsed);
            restore(KV_DIST, setDistCollapsed);
            restore(KV_DETAIL, setDetailCollapsed);
          }
        } catch (err) {
          log.debug({
            hook: "opencode-tui",
            event: "kv_read_failed",
            sessionId: props.sessionId,
            error: String(err),
          });
        }

        const messagesPromise = controller.fetchSessionMessages(
          props.sessionId,
        );
        controller.compute(props.sessionId, messagesPromise);

        function onOwnEvent(event: { properties?: Record<string, unknown> }) {
          const eid: unknown =
            event?.properties?.sessionID ??
            (event?.properties?.info as Record<string, unknown> | undefined)
              ?.sessionID ??
            (event?.properties?.info as Record<string, unknown> | undefined)
              ?.id;
          if (eid === undefined || String(eid) === props.sessionId) {
            controller.scheduleRefresh(props.sessionId);
          }
        }

        const unsub1 = api.event.on("message.updated", onOwnEvent);
        const unsub2 = api.event.on("message.part.updated", onOwnEvent);
        const unsub3 = api.event.on("session.updated", onOwnEvent);

        const { runs } = openCodeProcessState();
        const source = createSubagentSource({
          runs,
          client: api.client,
          state: api.state,
          parentSessionId: props.sessionId,
          fetchSessionMessages: controller.fetchSessionMessages,
        });

        const refreshSubRuns = () => setSubRuns(runs.topLevel(props.sessionId));
        refreshSubRuns();

        const unsub4 = api.event.on(
          "message.part.updated",
          source.onToolPartUpdated,
        );
        const unsub5 = api.event.on("session.idle", source.onSessionIdle);
        const unsub6 = api.event.on("session.error", source.onSessionError);
        const unsub7 = runs.subscribe((change) => {
          if (change.parentSession !== props.sessionId) return;
          refreshSubRuns();
        });

        void source.reconcile(messagesPromise);

        onCleanup(() => {
          unsub1();
          unsub2();
          unsub3();
          unsub4();
          unsub5();
          unsub6();
          unsub7();
          controller.dispose();
          if (clockTimer) clearInterval(clockTimer);
          source.dispose();
        });
      });

      function toggleExpand(id: string) {
        setExpandedSubIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      }

      function renderCategoryRow(label: string, value: number, total: number) {
        const ratio = total > 0 ? value / total : 0;
        const bar = progressBar(ratio, 10);
        const tokenStr = formatTokens(value).padStart(6);
        const pctStr = formatPercent(ratio).padStart(5);
        return (
          <box flexDirection="row" justifyContent="space-between">
            <text fg={props.theme.textMuted}>{label}</text>
            <text>
              <span style={{ fg: props.theme.text }}>{bar}</span>
              <span style={{ fg: props.theme.textMuted }}>
                {` ${tokenStr} ${pctStr}`}
              </span>
            </text>
          </box>
        );
      }

      function renderDetailRow(label: string, value: number, total: number) {
        const ratio = total > 0 ? value / total : 0;
        const tokenStr = formatTokens(value).padStart(6);
        const pctStr = formatPercent(ratio).padStart(5);
        return (
          <box flexDirection="row" justifyContent="space-between">
            <text fg={props.theme.textMuted}>{label}</text>
            <text fg={props.theme.textMuted}>{`${tokenStr} ${pctStr}`}</text>
          </box>
        );
      }

      function cellWidth(s: string): number {
        let cells = 0;
        for (const ch of s) {
          const cp = ch.codePointAt(0) ?? 0;
          const wide = (cp >= 0x1100 && cp <= 0x115f) || cp >= 0x2e80;
          cells += wide ? 2 : 1;
        }
        return cells;
      }

      function padLabel(label: string, width: number): string {
        return label + " ".repeat(Math.max(0, width - cellWidth(label)));
      }

      function renderSubEntry(run: RunSnapshot) {
        const expanded = getExpandedSubIds().has(run.id);
        const chevron = expanded ? "▾" : "▸";
        const dotColor =
          run.status === "running"
            ? props.theme.warning
            : run.status === "done"
              ? props.theme.success
              : run.status === "aborted"
                ? props.theme.textMuted
                : props.theme.error;
        const dotChar =
          run.status === "running" && Math.floor(getNowTick() / 1000) % 2 === 1
            ? "○"
            : "●";
        const tokenStr =
          run.tokens !== undefined ? formatTokens(run.tokens) : "";

        let durationStr: string;
        if (run.startedAt === undefined) {
          durationStr = "—";
        } else if (run.status === "running") {
          durationStr = formatDuration(getNowTick() - run.startedAt);
        } else if (run.endedAt !== undefined) {
          durationStr = formatDuration(run.endedAt - run.startedAt);
        } else {
          durationStr = "—";
        }

        return (
          <box flexDirection="column">
            {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable sub-agent entry row */}
            <text onMouseUp={() => toggleExpand(run.id)}>
              <span style={{ fg: props.theme.textMuted }}>{`${chevron} `}</span>
              <span style={{ fg: dotColor }}>{`${dotChar} `}</span>
              <span style={{ fg: props.theme.text }}>{run.label ?? ""}</span>
            </text>
            {expanded ? (
              <box paddingLeft={2} flexDirection="column">
                <text fg={props.theme.textMuted}>
                  {`${padLabel("agent:", 8)}${run.agent}`}
                </text>
                <text fg={props.theme.textMuted}>
                  {`${padLabel("模型:", 8)}${run.model ?? "—"}`}
                </text>
                <text fg={props.theme.textMuted}>
                  {`${padLabel("上下文:", 8)}${tokenStr || "—"}`}
                </text>
                <text fg={props.theme.textMuted}>
                  {`${padLabel("耗时:", 8)}${durationStr}`}
                </text>
                {run.status === "error" ? (
                  <text fg={props.theme.textMuted}>
                    {`${padLabel("错误:", 8)}${run.error ?? "—"}`}
                  </text>
                ) : null}
                {run.status === "aborted" ? (
                  <text fg={props.theme.textMuted}>
                    {`${padLabel("状态:", 8)}已取消`}
                  </text>
                ) : null}
                {run.childSession ? (
                  // biome-ignore lint/a11y/noStaticElementInteractions: row mouse events
                  // biome-ignore lint/a11y/useKeyWithMouseEvents: row mouse events
                  <text
                    onMouseOver={() => setHoveredOpenId(run.id)}
                    onMouseOut={() => setHoveredOpenId(undefined)}
                    onMouseUp={() => {
                      if (run.childSession) {
                        api.route.navigate("session", {
                          sessionID: run.childSession,
                        });
                      }
                    }}
                  >
                    <span
                      style={{
                        fg:
                          getHoveredOpenId() === run.id
                            ? props.theme.primary
                            : props.theme.textMuted,
                      }}
                    >
                      {"→ 进入会话"}
                    </span>
                  </text>
                ) : null}
              </box>
            ) : null}
          </box>
        );
      }

      return (
        <box flexDirection="column" paddingRight={1} gap={1}>
          <box
            flexDirection="column"
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={props.theme.backgroundElement}
            border={["left"]}
            borderColor={props.theme.primary}
            ref={(el: any) => {
              boxEl = el;
            }}
            onSizeChange={() => {
              const raw = boxEl?.width as number | undefined;
              const w =
                typeof raw === "number" && Number.isFinite(raw)
                  ? Math.max(20, raw)
                  : 28;
              setPanelWidth((prev) => (prev === w ? prev : w));
            }}
          >
            {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable title for collapsible panel */}
            <text
              fg={props.theme.primary}
              attributes={TextAttributes.BOLD}
              onMouseUp={toggleCollapsed}
            >
              {getCollapsed() ? "▸" : "▾"} ZooKeeper
            </text>
            {getCollapsed() ? null : getError() ? (
              <text fg={props.theme.textMuted}>数据异常</text>
            ) : getLoaded() ? (
              <>
                <box
                  flexDirection="column"
                  border={["top", "bottom", "right"]}
                  borderColor={props.theme.borderSubtle}
                >
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                  <text onMouseUp={() => toggleCacheCollapsed()}>
                    <span style={{ fg: props.theme.text }}>
                      {`${getCacheCollapsed() ? "▸" : "▾"} 缓存统计`}
                    </span>
                  </text>
                  {getCacheCollapsed() ? null : (
                    <>
                      <text fg={props.theme.textMuted}>
                        {"─".repeat(Math.max(1, getPanelWidth() - 4))}
                      </text>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={props.theme.text}>{"命中率"}</text>
                        <text>
                          <span style={{ fg: props.theme.text }}>
                            {getCache()}
                          </span>
                          {(() => {
                            const label = getTrendLabel();
                            if (!label) return null;
                            const trend = getTrend();
                            let color: RGBA;
                            if (trend !== null && trend > 0) {
                              color = props.theme.success;
                            } else if (trend !== null && trend < 0) {
                              color = props.theme.error;
                            } else {
                              color = props.theme.textMuted;
                            }
                            return (
                              <span style={{ fg: color }}>{` ${label}`}</span>
                            );
                          })()}
                        </text>
                      </box>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={props.theme.textMuted}>{"总命中"}</text>
                        <text fg={props.theme.textMuted}>
                          {getCumulative()}
                        </text>
                      </box>
                      <box flexDirection="column">
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                        <text onMouseUp={() => toggleDetailCollapsed()}>
                          <span style={{ fg: props.theme.text }}>
                            {`${getDetailCollapsed() ? "▸" : "▾"} 明细 `}
                          </span>
                          <span style={{ fg: props.theme.textMuted }}>
                            {"─".repeat(
                              Math.max(
                                1,
                                getPanelWidth() -
                                  4 -
                                  cellWidth(
                                    `${getDetailCollapsed() ? "▸" : "▾"} 明细 `,
                                  ),
                              ),
                            )}
                          </span>
                        </text>
                        {getDetailCollapsed()
                          ? null
                          : (() => {
                              const detail = getDetail();
                              if (!detail || detail.total === 0) return null;
                              return (
                                <>
                                  {renderDetailRow(
                                    "缓存读",
                                    detail.cacheRead,
                                    detail.total,
                                  )}
                                  {renderDetailRow(
                                    "未命中",
                                    detail.input,
                                    detail.total,
                                  )}
                                  {renderDetailRow(
                                    "输出",
                                    detail.output,
                                    detail.total,
                                  )}
                                </>
                              );
                            })()}
                      </box>
                      <box flexDirection="column">
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                        <text onMouseUp={() => toggleDistCollapsed()}>
                          <span style={{ fg: props.theme.text }}>
                            {`${getDistCollapsed() ? "▸" : "▾"} 上下文分布 `}
                          </span>
                          <span style={{ fg: props.theme.textMuted }}>
                            {"─".repeat(
                              Math.max(
                                1,
                                getPanelWidth() -
                                  4 -
                                  cellWidth(
                                    `${getDistCollapsed() ? "▸" : "▾"} 上下文分布 `,
                                  ),
                              ),
                            )}
                          </span>
                        </text>
                        {getDistCollapsed()
                          ? null
                          : (() => {
                              const cats = getCategories();
                              if (!cats) return null;
                              return (
                                <>
                                  {renderCategoryRow(
                                    "用户",
                                    cats.user,
                                    cats.total,
                                  )}
                                  {renderCategoryRow(
                                    "agent",
                                    cats.assistant,
                                    cats.total,
                                  )}
                                  {renderCategoryRow(
                                    "工具",
                                    cats.tool,
                                    cats.total,
                                  )}
                                  {renderCategoryRow(
                                    "系统",
                                    cats.system,
                                    cats.total,
                                  )}
                                </>
                              );
                            })()}
                      </box>
                    </>
                  )}
                </box>
                {(() => {
                  const runs = getSubRuns();
                  if (runs.length === 0) return null;
                  const subCollapsed = getSubCollapsed();
                  let done = 0;
                  let running = 0;
                  let errored = 0;
                  let aborted = 0;
                  for (const run of runs) {
                    if (run.status === "done") done++;
                    else if (run.status === "running") running++;
                    else if (run.status === "aborted") aborted++;
                    else errored++;
                  }
                  const tokensBySession = new Map<string, number>();
                  for (const run of runs) {
                    const key = run.childSession ?? run.id;
                    tokensBySession.set(
                      key,
                      Math.max(tokensBySession.get(key) ?? 0, run.tokens ?? 0),
                    );
                  }
                  const totalTokens = [...tokensBySession.values()].reduce(
                    (a, b) => a + b,
                    0,
                  );
                  const tokenStr =
                    totalTokens > 0 ? formatTokens(totalTokens) : "—";
                  const segLabel = `${subCollapsed ? "▸" : "▾"} 子代理`;
                  const segDone = `● ${done} `;
                  const segRunning = `● ${running} `;
                  const segError = `● ${errored} `;
                  const segAborted = `● ${aborted} `;
                  return (
                    <box
                      flexDirection="column"
                      border={["top", "bottom", "right"]}
                      borderColor={props.theme.borderSubtle}
                    >
                      <box flexDirection="row" justifyContent="space-between">
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                        <text onMouseUp={() => toggleSubCollapsed()}>
                          <span style={{ fg: props.theme.text }}>
                            {segLabel}
                          </span>
                        </text>
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                        <text onMouseUp={() => toggleSubCollapsed()}>
                          <span style={{ fg: props.theme.success }}>
                            {segDone}
                          </span>
                          <span style={{ fg: props.theme.warning }}>
                            {segRunning}
                          </span>
                          {aborted > 0 ? (
                            <span style={{ fg: props.theme.textMuted }}>
                              {segAborted}
                            </span>
                          ) : null}
                          <span style={{ fg: props.theme.error }}>
                            {segError}
                          </span>
                          <span style={{ fg: props.theme.text }}>
                            {tokenStr}
                          </span>
                        </text>
                      </box>
                      {subCollapsed ? null : (
                        <>
                          <text fg={props.theme.textMuted}>
                            {"─".repeat(Math.max(1, getPanelWidth() - 4))}
                          </text>
                          {runs
                            .slice()
                            .sort((a, b) => {
                              const aRun = a.status === "running" ? 0 : 1;
                              const bRun = b.status === "running" ? 0 : 1;
                              if (aRun !== bRun) return aRun - bRun;
                              if (aRun === 0) {
                                return (b.startedAt ?? 0) - (a.startedAt ?? 0);
                              }
                              return 0;
                            })
                            .map((run) => renderSubEntry(run))}
                        </>
                      )}
                    </box>
                  );
                })()}
              </>
            ) : (
              <text fg={props.theme.textMuted}>加载中…</text>
            )}
          </box>
        </box>
      );
    }

    api.slots.register({
      order: 55,
      slots: {
        sidebar_content(ctx, input) {
          return (
            <ZookeeperPanel
              sessionId={input.session_id}
              theme={{
                primary: ctx.theme.current.primary,
                text: ctx.theme.current.text,
                textMuted: ctx.theme.current.textMuted,
                backgroundElement: ctx.theme.current.backgroundElement,
                borderSubtle: ctx.theme.current.borderSubtle,
                success: ctx.theme.current.success,
                warning: ctx.theme.current.warning,
                error: ctx.theme.current.error,
              }}
            />
          );
        },
      },
    });
  },
};

/** OpenCode TUI plugin; it registers the ZooKeeper sidebar slot. */
export default plugin;
