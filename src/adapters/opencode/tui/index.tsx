/** @jsxImportSource @opentui/solid */

import type { RpcClient } from "@opencode/client";
import { Plugin } from "@opencode/plugin/tui";
import { type ColorInput, TextAttributes } from "@opentui/core";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { parseContextConfig } from "../../../core/config-parse.js";
import {
  formatPercent,
  formatTokens,
  progressBar,
} from "../../../core/context/context-report.js";
import type { TokenBreakdownResult } from "../../../core/context/lens-stats.js";
import { SPINNER_FRAMES, spinnerFrameIndex } from "../../../core/display.js";
import { isRecord } from "../../../core/records.js";
import { loadRuntimeFile } from "../../../core/runtime-file.js";
import { isTodoPhase, type TodoPhase } from "../../../core/todo/types.js";
import {
  collapsedSummaryLine,
  type TodoHeaderLine,
  type TodoViewLine,
  todoLines,
} from "../../../core/todo/view.js";
import { ensureLogger, log } from "../../../utils/logger.js";
import {
  ZooRpc,
  type ZooRpcSessionState,
  type ZooRpcSubagentItem,
} from "../rpc.js";
import { createContextController } from "./controller.js";
import {
  type CategoryInfo,
  formatDuration,
  subagentElapsedMs,
  subagentTokens,
} from "./subagent.js";
import { hueToThemeColor, resolveTuiTheme, type TuiTheme } from "./theme.js";

type ToastVariant = "info" | "success" | "warning" | "error";

interface CollapseState {
  panel: boolean;
  cache: boolean;
  detail: boolean;
  dist: boolean;
  subagent: boolean;
  todo: boolean;
}

type CollapseKey = keyof CollapseState;

const COLLAPSE_STORAGE_KEY = "zookeeper.collapse";

const COLLAPSE_KEYS: readonly CollapseKey[] = [
  "panel",
  "cache",
  "detail",
  "dist",
  "subagent",
  "todo",
];

const INITIAL_COLLAPSE: CollapseState = {
  panel: false,
  cache: false,
  detail: false,
  dist: false,
  subagent: false,
  todo: false,
};

function toToastVariant(value: unknown): ToastVariant {
  if (
    value === "info" ||
    value === "success" ||
    value === "warning" ||
    value === "error"
  ) {
    return value;
  }
  return "info";
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isSubagentItem(value: unknown): value is ZooRpcSubagentItem {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.childSessionID === "string" &&
    typeof value.agent === "string" &&
    typeof value.description === "string" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "number"
  );
}

function normalizeSessionState(
  raw: unknown,
  fallbackSessionID: string,
): ZooRpcSessionState {
  if (!isRecord(raw)) {
    return {
      sessionID: fallbackSessionID,
      foldedCount: 0,
      releasedCount: 0,
      subagents: [],
      todos: [],
    };
  }
  const mode = readString(raw.mode);
  const agent = readString(raw.agent);
  const subagents = Array.isArray(raw.subagents)
    ? raw.subagents.filter(isSubagentItem)
    : [];
  const todos = Array.isArray(raw.todos) ? raw.todos.filter(isTodoPhase) : [];
  return {
    sessionID: readString(raw.sessionID) ?? fallbackSessionID,
    ...(mode !== undefined ? { mode } : {}),
    ...(agent !== undefined ? { agent } : {}),
    foldedCount: readCount(raw.foldedCount),
    releasedCount: readCount(raw.releasedCount),
    subagents,
    todos,
  };
}

function cellWidth(text: string): number {
  let cells = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide = (cp >= 0x1100 && cp <= 0x115f) || cp >= 0x2e80;
    cells += wide ? 2 : 1;
  }
  return cells;
}

function padLabel(label: string, width: number): string {
  return label + " ".repeat(Math.max(0, width - cellWidth(label)));
}

function fullDivider(panelWidth: number): string {
  return "─".repeat(Math.max(1, panelWidth - 4));
}

function titleDivider(panelWidth: number, title: string): string {
  return "─".repeat(Math.max(1, panelWidth - 4 - cellWidth(title)));
}

function createCollapseController(storage: Plugin.Context["storage"]) {
  let storeObj: CollapseState | undefined;
  let mutateStore:
    | ((mutation: (draft: CollapseState) => void) => Promise<void>)
    | undefined;

  try {
    const [store, mutate] = storage.store<CollapseState>(COLLAPSE_STORAGE_KEY, {
      initial: { ...INITIAL_COLLAPSE },
    });
    storeObj = store;
    mutateStore = mutate;
  } catch (err) {
    log.debug({
      hook: "opencode-tui",
      event: "storage_init_failed",
      error: String(err),
    });
  }

  const signals = {} as Record<
    CollapseKey,
    [() => boolean, (v: boolean) => void]
  >;

  for (const key of COLLAPSE_KEYS) {
    const initial = Boolean(storeObj?.[key]);
    signals[key] = createSignal(initial);
  }

  function syncFromStore(): void {
    if (!storeObj) return;
    for (const key of COLLAPSE_KEYS) {
      const external = storeObj[key];
      if (typeof external === "boolean") {
        signals[key][1](external);
      }
    }
  }

  function isCollapsed(key: CollapseKey): boolean {
    return signals[key][0]();
  }

  function toggle(key: CollapseKey): void {
    const [get, set] = signals[key];
    const next = !get();
    set(next);
    if (!mutateStore) return;
    try {
      void Promise.resolve(
        mutateStore((draft) => {
          draft[key] = next;
        }),
      ).catch((err) => {
        log.debug({
          hook: "opencode-tui",
          event: "storage_write_failed",
          key,
          error: String(err),
        });
      });
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "storage_write_failed",
        key,
        error: String(err),
      });
    }
  }

  return { isCollapsed, toggle, syncFromStore };
}

function CategoryRow(props: {
  label: string;
  value: number;
  total: number;
  theme: TuiTheme;
}) {
  const ratio = () => (props.total > 0 ? props.value / props.total : 0);
  const summary = () => {
    const r = ratio();
    const tok = formatTokens(props.value).padStart(6);
    const pct = formatPercent(r).padStart(5);
    return `${tok} ${pct}`;
  };

  return (
    <box flexDirection="row" justifyContent="space-between">
      <text fg={props.theme.textMuted}>{props.label}</text>
      <text>
        <span style={{ fg: props.theme.text }}>{progressBar(ratio(), 10)}</span>
        <span style={{ fg: props.theme.textMuted }}>{` ${summary()}`}</span>
      </text>
    </box>
  );
}

function DetailRow(props: {
  label: string;
  value: number;
  total: number;
  theme: TuiTheme;
}) {
  const text = () => {
    const r = props.total > 0 ? props.value / props.total : 0;
    const tok = formatTokens(props.value).padStart(6);
    const pct = formatPercent(r).padStart(5);
    return `${tok} ${pct}`;
  };
  return (
    <box flexDirection="row" justifyContent="space-between">
      <text fg={props.theme.textMuted}>{props.label}</text>
      <text fg={props.theme.textMuted}>{text()}</text>
    </box>
  );
}

function TodoRow(props: {
  row: TodoViewLine;
  theme: TuiTheme;
  frame: number;
  onTogglePhase: (row: TodoHeaderLine) => void;
}) {
  if (props.row.kind === "header") {
    const header = props.row;
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: clickable phase header
      <text
        fg={hueToThemeColor(props.theme, header.hue)}
        onMouseUp={() => props.onTogglePhase(header)}
      >
        {header.text}
      </text>
    );
  }
  if (props.row.kind === "task") {
    const taskRow = props.row;
    const glyph = () =>
      taskRow.spinner
        ? SPINNER_FRAMES[spinnerFrameIndex(props.frame)]
        : taskRow.glyph;
    const attrs = taskRow.strikethrough
      ? TextAttributes.STRIKETHROUGH
      : TextAttributes.NONE;
    return (
      <text fg={hueToThemeColor(props.theme, taskRow.hue)} attributes={attrs}>
        {`  ${glyph()} ${taskRow.text}`}
      </text>
    );
  }
  return (
    <text fg={hueToThemeColor(props.theme, props.row.hue)}>
      {props.row.text}
    </text>
  );
}

function subagentDotColor(status: string, theme: TuiTheme): ColorInput {
  if (status === "running") return theme.warning;
  if (status === "completed") return theme.success;
  if (status === "cancelled") return theme.textMuted;
  return theme.error;
}

function SubagentEntry(props: {
  item: ZooRpcSubagentItem;
  theme: TuiTheme;
  nowTick: number;
  expanded: boolean;
  hoveredOpen: boolean;
  onToggleExpand: () => void;
  onHoverOpen: (hovered: boolean) => void;
  onOpenSession: (sessionID: string) => void;
}) {
  const chevron = () => (props.expanded ? "▾" : "▸");
  const dotColor = () => subagentDotColor(props.item.status, props.theme);
  const dotChar = () =>
    props.item.status === "running" &&
    Math.floor(props.nowTick / 1000) % 2 === 1
      ? "○"
      : "●";
  const tokenStr = () => {
    const tok = subagentTokens(props.item);
    return tok !== undefined ? formatTokens(tok) : "";
  };
  const durationStr = () => {
    if (
      props.item.status !== "running" &&
      props.item.completedAt === undefined
    ) {
      return "—";
    }
    return formatDuration(subagentElapsedMs(props.item, props.nowTick));
  };
  const model = () => readString(props.item.model);
  const errorText = () => readString(props.item.error);

  return (
    <box flexDirection="column">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable sub-agent entry row */}
      <text onMouseUp={() => props.onToggleExpand()}>
        <span style={{ fg: props.theme.textMuted }}>{`${chevron()} `}</span>
        <span style={{ fg: dotColor() }}>{`${dotChar()} `}</span>
        <span style={{ fg: props.theme.text }}>{props.item.description}</span>
      </text>
      <Show when={props.expanded}>
        <box paddingLeft={2} flexDirection="column">
          <text fg={props.theme.textMuted}>
            {`${padLabel("agent:", 8)}${props.item.agent}`}
          </text>
          <Show when={model() !== undefined}>
            <text fg={props.theme.textMuted}>
              {`${padLabel("模型:", 8)}${model() ?? ""}`}
            </text>
          </Show>
          <text fg={props.theme.textMuted}>
            {`${padLabel("上下文:", 8)}${tokenStr() || "—"}`}
          </text>
          <text fg={props.theme.textMuted}>
            {`${padLabel("耗时:", 8)}${durationStr()}`}
          </text>
          <Show when={props.item.status === "error"}>
            <text fg={props.theme.textMuted}>
              {`${padLabel("错误:", 8)}${errorText() ?? "—"}`}
            </text>
          </Show>
          <Show when={props.item.status === "cancelled"}>
            <text fg={props.theme.textMuted}>
              {`${padLabel("状态:", 8)}已取消`}
            </text>
          </Show>
          <Show when={props.item.childSessionID.length > 0}>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: row mouse events */}
            {/* biome-ignore lint/a11y/useKeyWithMouseEvents: row mouse events */}
            <text
              onMouseOver={() => props.onHoverOpen(true)}
              onMouseOut={() => props.onHoverOpen(false)}
              onMouseUp={() => props.onOpenSession(props.item.childSessionID)}
            >
              <span
                style={{
                  fg: props.hoveredOpen
                    ? props.theme.primary
                    : props.theme.textMuted,
                }}
              >
                {"→ 进入会话"}
              </span>
            </text>
          </Show>
        </box>
      </Show>
    </box>
  );
}

/** Sets up the OpenCode 2 TUI plugin for ZooKeeper and returns its cleanup. */
function setupTuiPlugin(context: Plugin.Context): () => void {
  ensureLogger("opencode");
  const runtimeState = loadRuntimeFile();
  const contextConfig =
    runtimeState !== null
      ? parseContextConfig(runtimeState.runtime ?? {})
      : undefined;

  const theme = resolveTuiTheme(context.theme);
  const collapse = createCollapseController(context.storage);

  const [getCache, setCache] = createSignal<string>("—");
  const [getCategories, setCategories] = createSignal<CategoryInfo | null>(
    null,
  );
  const [getError, setError] = createSignal(false);
  const [getTrendLabel, setTrendLabel] = createSignal<string | null>(null);
  const [getTrend, setTrend] = createSignal<number | null>(null);
  const [getCumulative, setCumulative] = createSignal<string>("—");
  const [getDetail, setDetail] = createSignal<TokenBreakdownResult | null>(
    null,
  );
  const [getLoaded, setLoaded] = createSignal(false);

  const [sessionStates, setSessionStates] = createSignal<
    Record<string, ZooRpcSessionState>
  >({});

  const controller =
    contextConfig !== undefined
      ? createContextController({
          client: context.client,
          state: context.data,
          contextConfig,
          setCache,
          setCategories,
          setError,
          setTrendLabel,
          setTrend,
          setCumulative,
          setDetail,
          setLoaded,
        })
      : undefined;

  let disposed = false;
  let activeSessionID: string | undefined;
  let lastContextSessionID: string | undefined;
  const requestedSessions = new Set<string>();
  const rpcSeqBySession = new Map<string, number>();
  const disposers: Array<() => void> = [];

  function addDisposer(fn: () => void): void {
    disposers.push(fn);
  }

  function resetContextSignals(): void {
    setCache("—");
    setCategories(null);
    setError(false);
    setTrendLabel(null);
    setTrend(null);
    setCumulative("—");
    setDetail(null);
    setLoaded(false);
  }

  function navigateToSession(sessionID: string): void {
    if (!sessionID) return;
    try {
      context.ui.router.navigate({ type: "session", sessionID });
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "navigate_failed",
        sessionID,
        error: String(err),
      });
    }
  }

  let zoo: RpcClient<typeof ZooRpc> | undefined;
  try {
    zoo = context.client.rpc(ZooRpc);
  } catch (err) {
    zoo = undefined;
    log.debug({
      hook: "opencode-tui",
      event: "rpc_init_failed",
      error: String(err),
    });
  }

  const rpcOptions = context.location
    ? { location: context.location }
    : undefined;

  async function refreshSessionState(sessionID: string): Promise<void> {
    if (!zoo || !sessionID || disposed) return;
    const seq = (rpcSeqBySession.get(sessionID) ?? 0) + 1;
    rpcSeqBySession.set(sessionID, seq);
    try {
      const raw = await zoo.getSessionState({ sessionID }, rpcOptions);
      if (disposed || rpcSeqBySession.get(sessionID) !== seq) return;
      const normalized = normalizeSessionState(raw, sessionID);
      setSessionStates((prev) => ({ ...prev, [sessionID]: normalized }));
    } catch (err) {
      if (rpcSeqBySession.get(sessionID) === seq) {
        requestedSessions.delete(sessionID);
      }
      log.debug({
        hook: "opencode-tui",
        event: "rpc_get_session_state_failed",
        sessionID,
        error: String(err),
      });
    }
  }

  function ensureRpcState(sessionID: string): void {
    if (!sessionID || requestedSessions.has(sessionID)) return;
    requestedSessions.add(sessionID);
    void refreshSessionState(sessionID);
  }

  if (zoo) {
    try {
      addDisposer(
        zoo.events.on("toast", (event) => {
          const data = isRecord(event?.data) ? event.data : undefined;
          const message = readString(data?.message);
          if (!message) return;
          const title = readString(data?.title);
          const sessionID = readString(data?.sessionID);
          try {
            context.ui.toast.show({
              message,
              variant: toToastVariant(data?.variant),
              ...(title !== undefined ? { title } : {}),
              ...(sessionID !== undefined ? { sessionID } : {}),
            });
          } catch (err) {
            log.debug({
              hook: "opencode-tui",
              event: "toast_show_failed",
              error: String(err),
            });
          }
        }),
      );
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "rpc_subscribe_toast_failed",
        error: String(err),
      });
    }

    try {
      addDisposer(
        zoo.events.on("selectSession", (event) => {
          const data = isRecord(event?.data) ? event.data : undefined;
          const sessionID = readString(data?.sessionID);
          if (sessionID) navigateToSession(sessionID);
        }),
      );
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "rpc_subscribe_select_session_failed",
        error: String(err),
      });
    }

    try {
      addDisposer(
        zoo.events.on("stateChanged", (event) => {
          const data = isRecord(event?.data) ? event.data : undefined;
          const sessionID = readString(data?.sessionID);
          if (!sessionID) return;
          requestedSessions.add(sessionID);
          void refreshSessionState(sessionID);
          const reason = readString(data?.reason) ?? "";
          if (
            controller &&
            sessionID === activeSessionID &&
            reason !== "todo" &&
            !reason.startsWith("subagent")
          ) {
            controller.scheduleRefresh(sessionID);
          }
        }),
      );
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "rpc_subscribe_state_changed_failed",
        error: String(err),
      });
    }
  }

  if (controller) {
    const refreshOnDataEvent = (event: {
      data?: { sessionID?: string };
    }): void => {
      const sessionID = readString(event?.data?.sessionID);
      if (!sessionID) return;
      if (activeSessionID !== undefined && sessionID === activeSessionID) {
        controller.scheduleRefresh(sessionID);
      }
    };
    try {
      addDisposer(context.data.on("session.step.ended", refreshOnDataEvent));
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "data_subscribe_step_ended_failed",
        error: String(err),
      });
    }
    try {
      addDisposer(
        context.data.on("session.execution.succeeded", refreshOnDataEvent),
      );
    } catch (err) {
      log.debug({
        hook: "opencode-tui",
        event: "data_subscribe_execution_succeeded_failed",
        error: String(err),
      });
    }
  }

  function SidebarPanel(props: { sessionID: string }) {
    const [nowTick, setNowTick] = createSignal(Date.now());
    const [frameTick, setFrameTick] = createSignal(0);
    const [panelWidth, setPanelWidth] = createSignal(28);
    const [expandedSubIds, setExpandedSubIds] = createSignal<Set<string>>(
      new Set(),
    );
    const [hoveredOpenId, setHoveredOpenId] = createSignal<string | undefined>(
      undefined,
    );
    const [todoFoldOverrides, setTodoFoldOverrides] = createSignal<
      ReadonlyMap<string, boolean>
    >(new Map());
    let boxEl: { width?: number } | undefined;
    let lastPanelSessionID: string | undefined;

    createEffect(() => {
      collapse.syncFromStore();
    });

    const sessionState = createMemo(() => sessionStates()[props.sessionID]);
    const subagents = createMemo(() => sessionState()?.subagents ?? []);
    const sortedSubagents = createMemo(() =>
      subagents()
        .slice()
        .sort((a, b) => {
          const aRun = a.status === "running" ? 0 : 1;
          const bRun = b.status === "running" ? 0 : 1;
          if (aRun !== bRun) return aRun - bRun;
          return (b.startedAt ?? 0) - (a.startedAt ?? 0);
        }),
    );
    const subStats = createMemo(() => {
      const items = subagents();
      let done = 0;
      let running = 0;
      let errored = 0;
      let aborted = 0;
      const tokensBySession = new Map<string, number>();
      for (const item of items) {
        if (item.status === "completed") done++;
        else if (item.status === "running") running++;
        else if (item.status === "cancelled") aborted++;
        else errored++;

        const key = item.childSessionID || item.id;
        const tok = subagentTokens(item) ?? 0;
        tokensBySession.set(key, Math.max(tokensBySession.get(key) ?? 0, tok));
      }
      const totalTokens = [...tokensBySession.values()].reduce(
        (a, b) => a + b,
        0,
      );
      return {
        done,
        running,
        aborted,
        errored,
        tokenStr: totalTokens > 0 ? formatTokens(totalTokens) : "—",
      };
    });

    const todos = createMemo<readonly TodoPhase[]>(
      () => sessionState()?.todos ?? [],
    );
    const todoRows = createMemo(() =>
      todoLines(todos(), { foldOverrides: todoFoldOverrides() }),
    );
    const todoSummary = createMemo(() => collapsedSummaryLine(todos()));
    const hasActiveAnimation = createMemo(
      () =>
        subagents().some((item) => item.status === "running") ||
        todos().some((phase) =>
          phase.tasks.some((task) => task.status === "in_progress"),
        ),
    );

    createEffect(() => {
      const id = props.sessionID;
      if (!id) return;
      lastPanelSessionID = id;
      activeSessionID = id;
      setExpandedSubIds(new Set<string>());
      setHoveredOpenId(undefined);
      setTodoFoldOverrides(new Map<string, boolean>());
      ensureRpcState(id);
      if (controller && lastContextSessionID !== id) {
        lastContextSessionID = id;
        resetContextSignals();
        void controller.compute(id);
      }
    });

    onCleanup(() => {
      if (
        lastPanelSessionID !== undefined &&
        activeSessionID === lastPanelSessionID
      ) {
        activeSessionID = undefined;
        lastContextSessionID = undefined;
        controller?.cancel();
      }
    });

    createEffect(() => {
      if (!hasActiveAnimation()) return;
      const timer = setInterval(() => {
        setNowTick(Date.now());
        setFrameTick((prev) => prev + 1);
      }, 1000);
      onCleanup(() => clearInterval(timer));
    });

    function toggleSubExpand(id: string): void {
      setExpandedSubIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    }

    function toggleTodoPhase(header: TodoHeaderLine): void {
      setTodoFoldOverrides((prev) => {
        const next = new Map(prev);
        const currentExpanded = prev.get(header.name) ?? !header.settled;
        next.set(header.name, !currentExpanded);
        return next;
      });
    }

    const trendColor = () => {
      const trend = getTrend();
      if (trend !== null && trend > 0) return theme.success;
      if (trend !== null && trend < 0) return theme.error;
      return theme.textMuted;
    };

    const detailTitle = () =>
      `${collapse.isCollapsed("detail") ? "▸" : "▾"} 明细 `;
    const distTitle = () =>
      `${collapse.isCollapsed("dist") ? "▸" : "▾"} 上下文分布 `;

    return (
      <box flexDirection="column" paddingRight={1} gap={1}>
        <box
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={theme.backgroundElement}
          border={["left"]}
          borderColor={theme.primary}
          ref={(el: { width?: number } | undefined) => {
            boxEl = el;
          }}
          onSizeChange={() => {
            const raw = boxEl?.width;
            const w =
              typeof raw === "number" && Number.isFinite(raw)
                ? Math.max(20, raw)
                : 28;
            setPanelWidth((prev) => (prev === w ? prev : w));
          }}
        >
          {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable title for collapsible panel */}
          <text
            fg={theme.primary}
            attributes={TextAttributes.BOLD}
            onMouseUp={() => collapse.toggle("panel")}
          >
            {collapse.isCollapsed("panel") ? "▸" : "▾"} ZooKeeper
          </text>

          <Show when={!collapse.isCollapsed("panel")}>
            <Show when={controller !== undefined}>
              <Show
                when={!getError()}
                fallback={<text fg={theme.textMuted}>数据异常</text>}
              >
                <Show
                  when={getLoaded()}
                  fallback={<text fg={theme.textMuted}>加载中…</text>}
                >
                  <box
                    flexDirection="column"
                    border={["top", "bottom", "right"]}
                    borderColor={theme.borderSubtle}
                  >
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                    <text onMouseUp={() => collapse.toggle("cache")}>
                      <span style={{ fg: theme.text }}>
                        {`${collapse.isCollapsed("cache") ? "▸" : "▾"} 缓存统计`}
                      </span>
                    </text>

                    <Show when={!collapse.isCollapsed("cache")}>
                      <text fg={theme.textMuted}>
                        {fullDivider(panelWidth())}
                      </text>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={theme.text}>{"命中率"}</text>
                        <text>
                          <span style={{ fg: theme.text }}>{getCache()}</span>
                          <Show when={getTrendLabel() !== null}>
                            <span style={{ fg: trendColor() }}>
                              {` ${getTrendLabel() ?? ""}`}
                            </span>
                          </Show>
                        </text>
                      </box>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={theme.textMuted}>{"总命中"}</text>
                        <text fg={theme.textMuted}>{getCumulative()}</text>
                      </box>

                      <box flexDirection="column">
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                        <text onMouseUp={() => collapse.toggle("detail")}>
                          <span style={{ fg: theme.text }}>
                            {detailTitle()}
                          </span>
                          <span style={{ fg: theme.textMuted }}>
                            {titleDivider(panelWidth(), detailTitle())}
                          </span>
                        </text>
                        <Show
                          when={
                            !collapse.isCollapsed("detail") &&
                            (getDetail()?.total ?? 0) > 0
                          }
                        >
                          <DetailRow
                            label="缓存读"
                            value={getDetail()?.cacheRead ?? 0}
                            total={getDetail()?.total ?? 0}
                            theme={theme}
                          />
                          <DetailRow
                            label="未命中"
                            value={getDetail()?.input ?? 0}
                            total={getDetail()?.total ?? 0}
                            theme={theme}
                          />
                          <DetailRow
                            label="输出"
                            value={getDetail()?.output ?? 0}
                            total={getDetail()?.total ?? 0}
                            theme={theme}
                          />
                        </Show>
                      </box>

                      <box flexDirection="column">
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                        <text onMouseUp={() => collapse.toggle("dist")}>
                          <span style={{ fg: theme.text }}>{distTitle()}</span>
                          <span style={{ fg: theme.textMuted }}>
                            {titleDivider(panelWidth(), distTitle())}
                          </span>
                        </text>
                        <Show
                          when={
                            !collapse.isCollapsed("dist") &&
                            getCategories() !== null
                          }
                        >
                          <CategoryRow
                            label="用户"
                            value={getCategories()?.user ?? 0}
                            total={getCategories()?.total ?? 0}
                            theme={theme}
                          />
                          <CategoryRow
                            label="agent"
                            value={getCategories()?.assistant ?? 0}
                            total={getCategories()?.total ?? 0}
                            theme={theme}
                          />
                          <CategoryRow
                            label="工具"
                            value={getCategories()?.tool ?? 0}
                            total={getCategories()?.total ?? 0}
                            theme={theme}
                          />
                          <CategoryRow
                            label="系统"
                            value={getCategories()?.system ?? 0}
                            total={getCategories()?.total ?? 0}
                            theme={theme}
                          />
                        </Show>
                      </box>
                    </Show>
                  </box>
                </Show>
              </Show>
            </Show>

            <Show when={subagents().length > 0}>
              <box
                flexDirection="column"
                border={["top", "bottom", "right"]}
                borderColor={theme.borderSubtle}
              >
                <box flexDirection="row" justifyContent="space-between">
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                  <text onMouseUp={() => collapse.toggle("subagent")}>
                    <span style={{ fg: theme.text }}>
                      {`${collapse.isCollapsed("subagent") ? "▸" : "▾"} 子代理`}
                    </span>
                  </text>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                  <text onMouseUp={() => collapse.toggle("subagent")}>
                    <span style={{ fg: theme.success }}>
                      {`● ${subStats().done} `}
                    </span>
                    <span style={{ fg: theme.warning }}>
                      {`● ${subStats().running} `}
                    </span>
                    <Show when={subStats().aborted > 0}>
                      <span style={{ fg: theme.textMuted }}>
                        {`● ${subStats().aborted} `}
                      </span>
                    </Show>
                    <span style={{ fg: theme.error }}>
                      {`● ${subStats().errored} `}
                    </span>
                    <span style={{ fg: theme.text }}>
                      {subStats().tokenStr}
                    </span>
                  </text>
                </box>

                <Show when={!collapse.isCollapsed("subagent")}>
                  <text fg={theme.textMuted}>{fullDivider(panelWidth())}</text>
                  <For each={sortedSubagents()}>
                    {(item) => (
                      <SubagentEntry
                        item={item}
                        theme={theme}
                        nowTick={nowTick()}
                        expanded={expandedSubIds().has(item.id)}
                        hoveredOpen={hoveredOpenId() === item.id}
                        onToggleExpand={() => toggleSubExpand(item.id)}
                        onHoverOpen={(hovered) =>
                          setHoveredOpenId(hovered ? item.id : undefined)
                        }
                        onOpenSession={navigateToSession}
                      />
                    )}
                  </For>
                </Show>
              </box>
            </Show>

            <Show when={todos().length > 0 && todoRows().length > 0}>
              <box
                flexDirection="column"
                border={["top", "bottom", "right"]}
                borderColor={theme.borderSubtle}
              >
                <box flexDirection="row" justifyContent="space-between">
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                  <text onMouseUp={() => collapse.toggle("todo")}>
                    <span style={{ fg: theme.text }}>
                      {`${collapse.isCollapsed("todo") ? "▸" : "▾"} 待办`}
                    </span>
                  </text>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions: clickable section header */}
                  <text onMouseUp={() => collapse.toggle("todo")}>
                    <span style={{ fg: theme.textMuted }}>
                      {`${todoSummary().done}/${todoSummary().total}`}
                    </span>
                  </text>
                </box>

                <Show when={!collapse.isCollapsed("todo")}>
                  <text fg={theme.textMuted}>{fullDivider(panelWidth())}</text>
                  <For each={todoRows()}>
                    {(row) => (
                      <TodoRow
                        row={row}
                        theme={theme}
                        frame={frameTick()}
                        onTogglePhase={toggleTodoPhase}
                      />
                    )}
                  </For>
                </Show>
              </box>
            </Show>
          </Show>
        </box>
      </box>
    );
  }

  addDisposer(
    context.ui.slot({
      append: "sidebar.content",
      render: (input) => <SidebarPanel sessionID={input.sessionID} />,
    }),
  );

  return function cleanup(): void {
    if (disposed) return;
    disposed = true;
    controller?.dispose();
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose?.();
      } catch (err) {
        log.debug({
          hook: "opencode-tui",
          event: "cleanup_dispose_failed",
          error: String(err),
        });
      }
    }
  };
}

/** OpenCode 2 TUI plugin entry for ZooKeeper. */
export default Plugin.define({
  id: "zookeeper-tui",
  setup: setupTuiPlugin,
});
