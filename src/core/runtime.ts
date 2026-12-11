import { flushLogs, log } from "../utils/logger.js";
import type { CleanupReport } from "./lifecycle/index.js";

/** Two-phase publish: `prepare` builds the payload, `publish` ships it. */
export interface Publisher<Prepared, Publication> {
  prepare(): Promise<Prepared>;
  publish(prepared: Prepared): Publication | Promise<Publication>;
}

/** Runs `prepare` then `publish` and returns the publication. */
export async function runPublisher<Prepared, Publication>(
  publisher: Publisher<Prepared, Publication>,
): Promise<Publication> {
  const prepared = await publisher.prepare();
  return await publisher.publish(prepared);
}

/** Names the agent that runs work: the host itself or a subagent. */
export type RuntimeOrigin =
  | { readonly kind: "main" }
  | { readonly kind: "subagent"; readonly agent: string };

/** Origin of work the host starts on its own behalf. */
export const MAIN_ORIGIN: RuntimeOrigin = { kind: "main" };

/** Returns the subagent name, or undefined when the host runs the work. */
export function originAgent(origin: RuntimeOrigin): string | undefined {
  return origin.kind === "subagent" ? origin.agent : undefined;
}

/** Assembled runtime; stop releases every service it created. */
export interface RuntimeOwner<Prepared, Publication> {
  readonly publisher: Publisher<Prepared, Publication>;
  readonly stop: () => Promise<CleanupReport>;
}

/** Published runtime; stop releases the services behind it. */
export interface RuntimeHandle<Publication> {
  readonly origin: RuntimeOrigin;
  readonly publication: Publication;
  readonly stop: () => Promise<CleanupReport>;
}

/** Inputs for startRuntime; createRuntime receives scope and origin. */
export interface StartRuntimeInput<Scope, Prepared, Publication> {
  readonly scope: Scope;
  readonly origin: RuntimeOrigin;
  createRuntime: (context: {
    readonly scope: Scope;
    readonly origin: RuntimeOrigin;
  }) => RuntimeOwner<Prepared, Publication>;
}

async function closeFailedRuntime(
  stop: () => Promise<CleanupReport>,
): Promise<void> {
  try {
    try {
      const report = await stop();
      for (const failure of report.errors) {
        log.warn({
          hook: "runtime",
          event: "cleanup_failed",
          scope: failure.scope,
          service: failure.service,
          ...(failure.sessionID === undefined
            ? {}
            : { sessionId: failure.sessionID }),
          error: String(failure.error),
        });
      }
    } catch (error) {
      log.warn({
        hook: "runtime",
        event: "cleanup_failed",
        service: "runtime",
        error: String(error),
      });
    }
  } finally {
    flushLogs();
  }
}

/** Publishes a new runtime; a failed publish stops it before it rethrows. */
export async function startRuntime<Scope, Prepared, Publication>(
  input: StartRuntimeInput<Scope, Prepared, Publication>,
): Promise<RuntimeHandle<Publication>> {
  const owner = input.createRuntime({
    scope: input.scope,
    origin: input.origin,
  });
  try {
    const publication = await runPublisher(owner.publisher);
    return { origin: input.origin, publication, stop: owner.stop };
  } catch (error) {
    await closeFailedRuntime(owner.stop);
    throw error;
  }
}
