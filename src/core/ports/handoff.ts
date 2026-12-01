import type { HandoffTarget } from "../handoff.js";

/** Delivers text into a session as a new user message. */
export interface MessageInjector {
  inject(sessionID: string, text: string): Promise<void>;
}

/** Handoff target plus the injector that reaches the other session. */
export interface HandoffPort {
  handoffTarget: HandoffTarget;
  messageInjector: MessageInjector;
}
