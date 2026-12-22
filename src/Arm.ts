import { createPhysicalName } from "alchemy/PhysicalName";
import { createInternalTags, diffTags, hasAlchemyTags, stripInternalTags } from "alchemy/Tags";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { resourcesClient } from "./Clients.ts";
import { azureEnvironment } from "./Environment.ts";

/**
 * A failed call to the Azure SDK. `statusCode` and `code` come from the
 * SDK's `RestError` (the ARM error envelope's `error.code`), so callers can
 * match on `ResourceNotFound`, `Conflict`, `PrincipalNotFound`, ...
 */
export class AzureError extends Data.TaggedError("AzureError")<{
  /** The SDK operation that failed, e.g. `storageAccounts.create`. */
  readonly operation: string;
  readonly statusCode: number | undefined;
  readonly code: string | undefined;
  readonly message: string;
  readonly cause?: unknown;
}> {}

const errorCode = (cause: any): string | undefined => {
  if (typeof cause?.code === "string") return cause.code;
  const body = cause?.details ?? cause?.response?.parsedBody ?? cause?.body;
  return body?.error?.code ?? body?.code;
};

/** Map anything the SDK throws to an {@link AzureError}. */
export const toAzureError = (operation: string, cause: unknown): AzureError => {
  const c = cause as any;
  const statusCode = typeof c?.statusCode === "number" ? c.statusCode : undefined;
  const code = errorCode(c);
  const detail = c?.message ?? String(cause);
  // ARM puts the useful part of many 400s in `error.details[]` ("look into details section").
  const body = c?.details ?? c?.response?.parsedBody ?? c?.body;
  const inner = (body?.error?.details ?? body?.details ?? []) as Array<{ code?: string; message?: string }>;
  const more = Array.isArray(inner) && inner.length > 0
    ? ` [${inner.map((d) => [d.code, d.message].filter(Boolean).join(": ")).join("; ")}]`
    : "";
  return new AzureError({
    operation,
    statusCode,
    code,
    message: `${operation} failed${statusCode ? ` (${statusCode}${code ? ` ${code}` : ""})` : ""}: ${detail}${more}`,
    cause,
  });
};

/**
 * Run one Azure SDK call as an Effect. Long-running operations return a
 * `PollerLike`, which is itself awaitable: awaiting it polls the operation to
 * completion, so `azure(..., () => client.x.createOrUpdate(...))` resolves to
 * the final resource.
 */
export const azure = <A>(
  operation: string,
  f: (abortSignal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, AzureError> =>
  Effect.tryPromise({
    try: (signal) => Promise.resolve(f(signal)),
    catch: (cause) => toAzureError(operation, cause),
  });

const NOT_FOUND_CODES = new Set([
  "ResourceNotFound",
  "ResourceGroupNotFound",
  "NotFound",
  "ParentResourceNotFound",
  "RoleAssignmentNotFound",
  "ContainerNotFound",
  "StorageAccountNotFound",
  "VaultNotFound",
  "EntityNotFound",
]);

/** Whether an Azure failure means "the resource does not exist". A 403 never does. */
export const isNotFound = (error: AzureError) =>
  error.statusCode === 404 || (error.code !== undefined && NOT_FOUND_CODES.has(error.code));

/** Map a not-found failure to `undefined`. */
export const orUndefinedIfNotFound = <A, R>(effect: Effect.Effect<A, AzureError, R>) =>
  Effect.catchIf(effect, isNotFound, () => Effect.succeed(undefined));

/** Ignore a not-found failure (idempotent deletes). */
export const ignoreNotFound = <A, R>(effect: Effect.Effect<A, AzureError, R>) =>
  Effect.asVoid(orUndefinedIfNotFound(effect));

/**
 * Retry an Azure call while `when` holds, e.g. a role assignment for a
 * principal Entra has not replicated yet. Bounded: 10 tries, 6 s apart.
 */
export const retryWhile =
  (when: (error: AzureError) => boolean, options: { times?: number; spacing?: `${number} seconds` } = {}) =>
  <A, R>(effect: Effect.Effect<A, AzureError, R>) =>
    Effect.retry(effect, {
      while: when,
      schedule: Schedule.spaced(options.spacing ?? "6 seconds"),
      times: options.times ?? 10,
    });

export const hasCode =
  (...codes: string[]) =>
  (error: AzureError) =>
    error.code !== undefined && codes.includes(error.code);

/** Namespaces already confirmed registered, keyed by `subscription/namespace`. */
const registered = new Set<string>();

export class RegistrationTimedOut extends Data.TaggedError("Azure.RegistrationTimedOut")<{
  readonly namespace: string;
  readonly message: string;
}> {}

/**
 * Register a resource provider namespace (e.g. `Microsoft.App`) on the
 * subscription if needed, and wait for it. New subscriptions register only a
 * handful of namespaces; ARM rejects the rest with `MissingSubscriptionRegistration`.
 * Checked once per namespace per process.
 */
export const ensureRegistered = (namespace: string) =>
  Effect.gen(function* () {
    const { subscriptionId } = yield* azureEnvironment;
    const key = `${subscriptionId}/${namespace.toLowerCase()}`;
    if (registered.has(key)) return;
    const client = yield* resourcesClient;
    const get = azure("providers.get", () => client.providers.get(namespace));
    // An identity scoped to a resource group can't read (or register)
    // subscription-level providers; assume an admin registered them.
    const current = yield* Effect.catchIf(
      get,
      (e) => e.statusCode === 403,
      () => Effect.succeed(undefined),
    );
    if (current === undefined) {
      registered.add(key);
      return;
    }
    if (current.registrationState !== "Registered") {
      if (current.registrationState !== "Registering") {
        yield* azure("providers.register", () => client.providers.register(namespace));
      }
      const final = yield* get.pipe(
        Effect.repeat({
          until: (p) => p.registrationState === "Registered",
          schedule: Schedule.spaced("5 seconds"),
          times: 36,
        }),
      );
      if (final.registrationState !== "Registered") {
        return yield* new RegistrationTimedOut({
          namespace,
          message: `Resource provider ${namespace} is still '${final.registrationState}' after 3 minutes`,
        });
      }
    }
    registered.add(key);
  });

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

type ObservedTags = Record<string, string | undefined> | undefined;

const definedTags = (tags: ObservedTags): Record<string, string> =>
  Object.fromEntries(
    Object.entries(tags ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

/** The user's tags plus Alchemy's ownership tags (`alchemy::stack`, `alchemy::stage`, `alchemy::id`). */
export const desiredTags = Effect.fn(function* (id: string, tags: Record<string, string> | undefined) {
  return { ...tags, ...(yield* createInternalTags(id)) };
});

/** Whether observed tags carry this stack/stage/id's ownership tags. */
export const isOwned = (id: string, tags: ObservedTags) => hasAlchemyTags(id, definedTags(tags));

/** Azure manages `hidden-*` tags itself (`hidden-link:<id>`, `hidden-title`). */
const isAzureManagedTag = (key: string) => key.startsWith("hidden-");

/** User-facing tags: Alchemy ownership tags and Azure-managed tags stripped. */
export const userTags = (tags: ObservedTags): Record<string, string> =>
  Object.fromEntries(
    Object.entries(stripInternalTags(definedTags(tags))).filter(([key]) => !isAzureManagedTag(key)),
  );

/** Whether observed tags differ from the desired ones (ARM replaces the whole map on write). */
export const tagsDiffer = (observed: ObservedTags, desired: Record<string, string>) => {
  const current = Object.fromEntries(
    Object.entries(definedTags(observed)).filter(([key]) => !isAzureManagedTag(key) || key in desired),
  );
  const { removed, upsert } = diffTags(current, desired);
  return removed.length > 0 || upsert.length > 0;
};

/**
 * Azure DNS (public and private zones) silently drops tag keys that aren't
 * letters, digits and underscores, which would strip the `alchemy::*`
 * ownership tags. DNS resources store them as `alchemy__*` instead:
 * `toDnsTags` before a write, `fromDnsTags` on what was observed.
 */
export const toDnsTags = (tags: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(tags).map(([key, value]) => [key.replaceAll("::", "__"), value]));

export const fromDnsTags = (tags: ObservedTags): Record<string, string> =>
  Object.fromEntries(
    Object.entries(definedTags(tags)).map(([key, value]) => [
      key.startsWith("alchemy__") ? key.replaceAll("__", "::") : key,
      value,
    ]),
  );

// ---------------------------------------------------------------------------
// Names, locations, IDs
// ---------------------------------------------------------------------------

export interface NameRules {
  /** Maximum length of the generated name. */
  readonly maxLength: number;
  /** Lowercase the name. @default false */
  readonly lowercase?: boolean;
  /** Letters and digits only (no hyphens), e.g. storage accounts. @default false */
  readonly alphanumeric?: boolean;
  /** Length of the unique suffix. @default 8 */
  readonly suffixLength?: number;
}

/**
 * A deterministic physical name: `<stack>-<id>-<stage>-<suffix>`, where the
 * suffix comes from the resource's instance ID (stable across updates,
 * new on replacement), shaped to Azure's naming rules for the resource type.
 */
export const physicalName = (id: string, name: string | undefined, rules: NameRules) =>
  name !== undefined
    ? Effect.succeed(name)
    : Effect.gen(function* () {
        const suffixLength = rules.suffixLength ?? 8;
        if (rules.alphanumeric) {
          const raw = yield* createPhysicalName({
            id,
            lowercase: rules.lowercase,
            suffixLength,
            maxLength: 0,
            delimiter: "",
          });
          const clean = raw.replace(/[^a-zA-Z0-9]/g, "");
          const suffix = clean.slice(-suffixLength);
          const prefix = clean.slice(0, -suffixLength).slice(0, rules.maxLength - suffixLength);
          // Azure names that allow only letters and digits must usually start with a letter.
          return /^[a-zA-Z]/.test(prefix) ? `${prefix}${suffix}` : `a${prefix}${suffix}`.slice(0, rules.maxLength);
        }
        const generated = yield* createPhysicalName({
          id,
          lowercase: rules.lowercase,
          suffixLength,
          maxLength: rules.maxLength,
        });
        // Most Azure names may not start with a digit or contain `--` runs.
        const collapsed = generated.replace(/-{2,}/g, "-").replace(/^-+/, "");
        return /^[a-zA-Z]/.test(collapsed) ? collapsed : `a${collapsed}`.slice(0, rules.maxLength);
      });

/** `West Europe` and `westeurope` name the same region. */
export const normalizeLocation = (location: string) => location.replace(/\s/g, "").toLowerCase();

export const sameLocation = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && normalizeLocation(a) === normalizeLocation(b);

/** ARM names are case-insensitive. */
export const sameName = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * The location for a new resource: the explicit prop, else the location it
 * already has, else its resource group's location, else the stack default.
 */
export const resolveLocation = (
  resourceGroup: string,
  explicit: string | undefined,
  current: string | undefined,
) =>
  Effect.gen(function* () {
    if (explicit !== undefined) return explicit;
    if (current !== undefined) return current;
    const client = yield* resourcesClient;
    const group = yield* orUndefinedIfNotFound(
      azure("resourceGroups.get", () => client.resourceGroups.get(resourceGroup)),
    );
    return group?.location ?? (yield* azureEnvironment).location;
  });

/** Resource group name from an ARM resource ID. */
export const resourceGroupOf = (armId: string | undefined) =>
  armId?.match(/\/resourceGroups\/([^/]+)/i)?.[1];

/** Last segment (the resource name) of an ARM resource ID. */
export const nameOf = (armId: string) => armId.split("/").filter(Boolean).at(-1) ?? armId;
