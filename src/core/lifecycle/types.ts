/** Extension definition with its name, deps and service type erased. */
export type AnyExtensionServiceDefinition = ExtensionServiceDefinition<
  string,
  any,
  any
>;

/** Session definition with its name, deps and service type erased. */
export type AnySessionServiceDefinition = SessionServiceDefinition<
  string,
  any,
  any
>;

/** Either scope, where the definition list only needs a name and deps. */
export type AnyServiceDefinition =
  | AnyExtensionServiceDefinition
  | AnySessionServiceDefinition;

/** Created service per declared dependency, keyed by declared name. */
export type DependencyServices<Deps extends readonly AnyServiceDefinition[]> = {
  [Definition in Deps[number] as Definition["name"]]: Awaited<
    ReturnType<Definition["create"]>
  >;
};

/** release-runtime keeps records; delete-session also erases them. */
export type SessionStopMode = "release-runtime" | "delete-session";

/** Reason text passed to every dispose call. */
export interface DisposeContext {
  readonly reason: string;
}

/** Dispose context that also reports how the session stopped. */
export interface SessionDisposeContext extends DisposeContext {
  readonly mode: SessionStopMode;
}

/** Factory input: resolved deps and the signal that aborts the scope. */
export interface ExtensionCreateContext<
  Deps extends readonly AnyServiceDefinition[],
> {
  readonly deps: DependencyServices<Deps>;
  readonly signal: AbortSignal;
}

/** Factory input that also carries the owning session id. */
export interface SessionCreateContext<
  Deps extends readonly AnyServiceDefinition[],
> extends ExtensionCreateContext<Deps> {
  readonly sessionID: string;
}

/** Extension-scope service and factory; deps resolve inside the scope. */
export interface ExtensionServiceDefinition<
  Name extends string = string,
  Deps extends
    readonly AnyExtensionServiceDefinition[] = readonly AnyExtensionServiceDefinition[],
  Service = unknown,
> {
  readonly name: Name;
  readonly deps: Deps;
  create(context: ExtensionCreateContext<Deps>): Service | Promise<Service>;
  /** Dispose runs in reverse creation order, so dependencies stay usable. */
  dispose?(service: Service, context: DisposeContext): void | Promise<void>;
}

/** Session-scope service; deps resolve from session, then extension. */
export interface SessionServiceDefinition<
  Name extends string = string,
  Deps extends
    readonly AnyServiceDefinition[] = readonly AnyServiceDefinition[],
  Service = unknown,
> {
  readonly name: Name;
  readonly deps: Deps;
  create(context: SessionCreateContext<Deps>): Service | Promise<Service>;
  start?(service: Service, context: SessionStartContext): void | Promise<void>;
  dispose?(
    service: Service,
    context: SessionDisposeContext,
  ): void | Promise<void>;
}

/** Both declared service lists accepted by the kernel. */
export interface LifecycleDeclarations<
  Extension extends readonly AnyExtensionServiceDefinition[],
  Session extends readonly AnySessionServiceDefinition[],
> {
  readonly extension: Extension;
  readonly session: Session;
}

/** Created service per name, taken from each factory result. */
export type ServiceMap<Defs extends readonly AnyServiceDefinition[]> = {
  [Definition in Defs[number] as Definition["name"]]: Awaited<
    ReturnType<Definition["create"]>
  >;
};

/** Live extension services plus the signal that aborts the runtime. */
export interface ExtensionScope<Services> {
  readonly signal: AbortSignal;
  readonly services: Services;
}

/** Live session services plus the session id and abort signal. */
export interface SessionScope<Services> {
  readonly sessionID: string;
  readonly signal: AbortSignal;
  readonly services: Services;
}

/** Admission proof for one call; it goes inactive when the session stops. */
export interface WorkPermit {
  readonly sessionID: string;
  readonly signal: AbortSignal;
  isActive(): boolean;
}

/** Values start hooks receive when a session starts. */
export interface SessionStartContext {
  readonly sessionID: string;
  readonly reason: string;
  readonly signal: AbortSignal;
}

/** Scope a cleanup failure belongs to. */
export type CleanupScope = "extension" | "session";

/** One failed dispose; cleanup continues with the next service. */
export interface CleanupFailure {
  readonly scope: CleanupScope;
  readonly sessionID?: string;
  readonly service: string;
  readonly error: unknown;
}

/** Collected dispose failures; one failure never hides the others. */
export interface CleanupReport {
  readonly errors: readonly CleanupFailure[];
}

/** Owns service creation, admission and teardown for both scopes. */
export interface LifecycleKernel<
  Extension extends readonly AnyExtensionServiceDefinition[],
  Session extends readonly AnySessionServiceDefinition[],
> {
  ensureExtension(): Promise<ExtensionScope<ServiceMap<Extension>> | null>;
  ensureSession(
    sessionID: string | null | undefined,
  ): Promise<SessionScope<ServiceMap<Session>> | null>;
  runSession<T>(
    sessionID: string | null | undefined,
    work: (
      scope: SessionScope<ServiceMap<Session>>,
      permit: WorkPermit,
    ) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  runControl<T>(
    sessionID: string | null | undefined,
    work: (
      scope: SessionScope<ServiceMap<Session>>,
      permit: WorkPermit,
    ) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined>;
  notifySessionStart(
    sessionID: string | null | undefined,
    reason: string,
  ): Promise<boolean>;
  /** Stop is permanent: later ensureSession calls for this id return null. */
  stopSession(
    sessionID: string | null | undefined,
    reason: string,
    mode: SessionStopMode,
  ): Promise<CleanupReport>;
  stopExtension(reason: string): Promise<CleanupReport>;
}

/** Declaration error raised before any service is created. */
export class LifecycleDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LifecycleDefinitionError";
  }
}
