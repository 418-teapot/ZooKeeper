import type {
  AnyExtensionServiceDefinition,
  AnyServiceDefinition,
  DisposeContext,
  ExtensionCreateContext,
  ExtensionServiceDefinition,
  SessionCreateContext,
  SessionDisposeContext,
  SessionServiceDefinition,
  SessionStartContext,
} from "./types.js";

/** Extension-scope service: one instance per runtime, stopped with it. */
export interface ExtensionServiceSpec<
  Name extends string,
  Deps extends readonly AnyExtensionServiceDefinition[],
  Service,
> {
  readonly name: Name;
  readonly deps: Deps;
  create(context: ExtensionCreateContext<Deps>): Service | Promise<Service>;
  dispose?(service: Service, context: DisposeContext): void | Promise<void>;
}

/** Session-scope service: one instance per session, stopped with it. */
export interface SessionServiceSpec<
  Name extends string,
  Deps extends readonly AnyServiceDefinition[],
  Service,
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

/** Declares an extension service and fixes its name and deps types. */
export function defineExtensionService<
  const Name extends string,
  const Deps extends readonly AnyExtensionServiceDefinition[],
  Service,
>(
  definition: ExtensionServiceSpec<Name, Deps, Service>,
): ExtensionServiceDefinition<Name, Deps, Service> {
  return definition;
}

/** Declares a session service and fixes its name and deps types. */
export function defineSessionService<
  const Name extends string,
  const Deps extends readonly AnyServiceDefinition[],
  Service,
>(
  definition: SessionServiceSpec<Name, Deps, Service>,
): SessionServiceDefinition<Name, Deps, Service> {
  return definition;
}
