import type { AgentPort } from "./agent.js";
import type { AskPort } from "./ask.js";
import type { AutoDebugPort } from "./autodebug.js";
import type { ContextPort } from "./context.js";
import type { ContinuationPort } from "./continuation.js";
import type { FetchPort } from "./fetch.js";
import type { HandoffPort } from "./handoff.js";
import type { HistoryPort } from "./history.js";
import type { SessionPort } from "./session.js";
import type { SubagentPort } from "./subagent.js";
import type { SwitchPort } from "./switch.js";
import type { TodoPort } from "./todo.js";
import type { ToolHostPort } from "./tool-host.js";
import type { ValidationPort } from "./validation.js";
import type { ViewPort } from "./view.js";

export type { AgentPort } from "./agent.js";
export type { AskPort, QuestionChannelProvider } from "./ask.js";
export type { AutoDebugPort } from "./autodebug.js";
export type { ContextPort } from "./context.js";
export type { ContinuationPort } from "./continuation.js";
export type { FetchPort } from "./fetch.js";
export type { HandoffPort, MessageInjector } from "./handoff.js";
export type { HistoryFetcher, HistoryPort } from "./history.js";
export type { SessionPort } from "./session.js";
export type { RunWrites, SubagentPort } from "./subagent.js";
export type { SwitchHost, SwitchPort, SwitchResult } from "./switch.js";
export type { TodoPort, TodoStateAccess } from "./todo.js";
export type { ToastPayload, ToolHost, ToolHostPort } from "./tool-host.js";
export type { ValidationPort } from "./validation.js";
export type { ViewHost, ViewPort } from "./view.js";

/**
 * Every host capability; a feature declares the fields it needs.
 */
export interface Capabilities
  extends ValidationPort,
    ContextPort,
    ContinuationPort,
    AutoDebugPort,
    AgentPort,
    SubagentPort,
    TodoPort,
    FetchPort,
    AskPort,
    SwitchPort,
    HandoffPort,
    HistoryPort,
    SessionPort,
    ToolHostPort,
    ViewPort {}
