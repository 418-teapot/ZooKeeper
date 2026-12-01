import type { ContextRuntime } from "../context/runtime.js";
import {
  type CleanupFailure,
  type CleanupReport,
  defineSessionService,
} from "../lifecycle/index.js";

interface SessionResourceBase {
  readonly name: string;
  delete(sessionID: string): void | Promise<void>;
}

/** Runtime record cleared on release and on delete. */
export interface ReleasedSessionResource extends SessionResourceBase {
  readonly runtime: "release";
  release(sessionID: string): void | Promise<void>;
}

/** Record kept after release; only delete clears it. */
export interface RetainedSessionResource extends SessionResourceBase {
  readonly runtime: "retain";
}

/** Session record the catalog releases or deletes. */
export type SessionResource = ReleasedSessionResource | RetainedSessionResource;

/** Releases and deletes per-session records; failures are collected. */
export interface SessionResourceCatalog {
  readonly resources: readonly SessionResource[];
  release(sessionID: string): Promise<CleanupReport>;
  delete(sessionID: string): Promise<CleanupReport>;
}

async function applyAll(
  sessionID: string,
  resources: readonly SessionResource[],
  step: (resource: SessionResource) => void | Promise<void>,
): Promise<CleanupReport> {
  const errors: CleanupFailure[] = [];
  for (const resource of resources) {
    try {
      await step(resource);
    } catch (error) {
      errors.push({
        scope: "session",
        sessionID,
        service: resource.name,
        error,
      });
    }
  }
  return { errors };
}

/** Builds the catalog; release skips retained resources. */
export function createSessionResourceCatalog(
  resources: readonly SessionResource[],
): SessionResourceCatalog {
  return {
    resources,
    release: (sessionID) =>
      applyAll(sessionID, resources, (resource) =>
        resource.runtime === "release"
          ? resource.release(sessionID)
          : undefined,
      ),
    delete: (sessionID) =>
      applyAll(sessionID, resources, (resource) => resource.delete(sessionID)),
  };
}

/** Context runtime records; only the state file survives a release. */
export function contextSessionResources(
  runtime: ContextRuntime,
): readonly SessionResource[] {
  return [
    {
      name: "modelLimit",
      runtime: "release",
      release: (sessionID) => runtime.clearModelLimit(sessionID),
      delete: (sessionID) => runtime.clearModelLimit(sessionID),
    },
    {
      name: "roundView",
      runtime: "release",
      release: (sessionID) => runtime.clearRoundView(sessionID),
      delete: (sessionID) => runtime.clearRoundView(sessionID),
    },
    {
      name: "sessionStateFile",
      runtime: "retain",
      delete: (sessionID) => runtime.delete(sessionID),
    },
    {
      name: "sessionStateCache",
      runtime: "release",
      release: (sessionID) => runtime.release(sessionID),
      delete: (sessionID) => runtime.evict(sessionID),
    },
  ];
}

/** Session service that releases records when the runtime stops. */
export function defineSessionResourcesService(catalog: SessionResourceCatalog) {
  return defineSessionService({
    name: "sessionResources",
    deps: [],
    create: ({ sessionID }) => ({ sessionID }),
    dispose: async ({ sessionID }, { mode }) => {
      if (mode !== "release-runtime") return;
      const report = await catalog.release(sessionID);
      if (report.errors.length === 0) return;
      throw new Error(
        `failed to release session records: ${report.errors
          .map((failure) => `${failure.service} (${String(failure.error)})`)
          .join(", ")}`,
      );
    },
  });
}
