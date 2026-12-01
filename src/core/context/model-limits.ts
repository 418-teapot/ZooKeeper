/** Context window and model id recorded for one session. */
export interface ModelLimitInfo {
  modelId: string;
  context: number;
}

/** Per-session context limit store. */
export interface ModelLimitRegistry {
  set(sessionId: string, context: number, modelId: string): void;
  get(sessionId: string): ModelLimitInfo | undefined;
  clear(sessionId: string): void;
}

/**
 * Creates an empty registry.
 *
 * `set` ignores an empty session id, an empty model id, and a non-finite
 * limit.
 */
export function createModelLimitRegistry(): ModelLimitRegistry {
  const limits = new Map<string, ModelLimitInfo>();
  return {
    set(sessionId, context, modelId) {
      if (!sessionId || !Number.isFinite(context) || !modelId) return;
      limits.set(sessionId, { context, modelId });
    },
    get(sessionId) {
      return limits.get(sessionId);
    },
    clear(sessionId) {
      limits.delete(sessionId);
    },
  };
}
