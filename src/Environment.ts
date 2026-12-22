import type { AdditionalPolicyConfig } from "@azure/core-client";
import type { TokenCredential } from "@azure/core-auth";
import { ClientSecretCredential, DefaultAzureCredential } from "@azure/identity";
import type { AuthError, NeedsReauth } from "alchemy/Auth/AuthProvider";
import { resolveProviderConfig } from "alchemy/Auth/Resolve";
import { reveal } from "./internal/Redaction.ts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  AZURE_AUTH_PROVIDER_NAME,
  DEFAULT_AZURE_LOCATION,
  type AzureAuthConfig,
  type AzureResolvedCredentials,
} from "./AuthProvider.ts";

/**
 * Overrides the default Azure location (e.g. `westeurope`) for every
 * resource created without an explicit `location` and outside a resource
 * group whose location it can inherit.
 *
 * ```typescript
 * providers: Azure.providers().pipe(Layer.provideMerge(Azure.location("westeurope"))),
 * ```
 */
export class Location extends Context.Service<Location, string>()("Azure::Location") {}

/** Layer that sets the default Azure location for a stack. */
export const location = (name: string) => Layer.succeed(Location, name);

/** The resolved Azure environment every provider runs against. */
export interface AzureEnvironmentShape {
  /** A `TokenCredential` from `@azure/identity` (or any compatible implementation). */
  readonly credential: TokenCredential;
  /** Subscription resources are created in. */
  readonly subscriptionId: string;
  /** Microsoft Entra tenant of the deploying identity, when known up front. */
  readonly tenantId: string | undefined;
  /** Default location for resources created without one. */
  readonly location: string;
  /**
   * Azure Resource Manager endpoint, for sovereign clouds, e.g.
   * `https://management.usgovcloudapi.net` (Azure Government) or
   * `https://management.chinacloudapi.cn` (Azure China).
   * @default "https://management.azure.com"
   */
  readonly resourceManagerEndpoint?: string;
  /**
   * Extra HTTP pipeline policies for every SDK client: request logging,
   * a custom user agent, a proxy, recording requests in tests.
   */
  readonly additionalPolicies?: ReadonlyArray<AdditionalPolicyConfig>;
}

/**
 * The Azure environment, resolved lazily on first use so building the
 * providers layer never prompts for or reads credentials.
 */
export class AzureEnvironment extends Context.Service<
  AzureEnvironment,
  Effect.Effect<AzureEnvironmentShape>
>()("Azure::Environment") {}

/** The current {@link AzureEnvironmentShape}. */
export const azureEnvironment: Effect.Effect<AzureEnvironmentShape, never, AzureEnvironment> =
  Effect.gen(function* () {
    const resolve = yield* AzureEnvironment;
    return yield* resolve;
  });

export class CredentialsResolutionFailed extends Data.TaggedError(
  "Azure.CredentialsResolutionFailed",
)<{ readonly message: string; readonly cause?: unknown }> {}

/** Build the `@azure/identity` credential for resolved profile/env values. */
export const credentialFor = (resolved: AzureResolvedCredentials): TokenCredential => {
  const secret = reveal(resolved.clientSecret);
  if (resolved.tenantId && resolved.clientId && secret) {
    return new ClientSecretCredential(resolved.tenantId, resolved.clientId, secret);
  }
  return new DefaultAzureCredential(
    resolved.tenantId ? { tenantId: resolved.tenantId } : undefined,
  );
};

/**
 * Resolve the `Azure` auth provider for the current profile (or the
 * environment in CI). Cached for the layer's lifetime.
 */
const resolveFromAuthProvider = Effect.gen(function* () {
  const { profileName, resolve } = yield* resolveProviderConfig<
    AzureAuthConfig,
    AzureResolvedCredentials
  >(AZURE_AUTH_PROVIDER_NAME);
  const resolved: Effect.Effect<AzureResolvedCredentials, AuthError | NeedsReauth> = resolve;
  return yield* resolved.pipe(
    Effect.mapError(
      (e) =>
        new CredentialsResolutionFailed({
          message: `Failed to resolve Azure credentials from ${
            profileName === undefined ? "the environment" : `profile '${profileName}'`
          }: ${e.message}`,
          cause: e,
        }),
    ),
    Effect.cached,
  );
});

/**
 * The {@link AzureEnvironment} from Alchemy's auth system: the `Azure`
 * entry of the selected profile, or `AZURE_SUBSCRIPTION_ID` (plus whatever
 * `DefaultAzureCredential` finds) in the environment.
 */
export const fromAuthProvider = () =>
  Layer.effect(
    AzureEnvironment,
    Effect.gen(function* () {
      const resolved = yield* resolveFromAuthProvider;
      const override = yield* Effect.serviceOption(Location);
      return yield* Effect.cached(
        resolved.pipe(
          Effect.map(
            (creds): AzureEnvironmentShape => ({
              credential: credentialFor(creds),
              subscriptionId: creds.subscriptionId,
              tenantId: creds.tenantId,
              location: Option.getOrElse(override, () => creds.location),
            }),
          ),
          Effect.orDie,
        ),
      );
    }),
  );

export interface CredentialOptions {
  /** Subscription to deploy into. */
  readonly subscriptionId: string;
  /** Tenant of the credential, if known. Used e.g. as a Key Vault's default tenant. */
  readonly tenantId?: string;
  /**
   * Default location. An `Azure.location(...)` layer still wins.
   * @default "eastus"
   */
  readonly location?: string;
  /**
   * Azure Resource Manager endpoint for sovereign clouds.
   * @default "https://management.azure.com"
   */
  readonly resourceManagerEndpoint?: string;
  /** Extra HTTP pipeline policies for every SDK client. */
  readonly additionalPolicies?: ReadonlyArray<AdditionalPolicyConfig>;
}

/**
 * Deploy with any `TokenCredential` from `@azure/identity`: workload
 * identity in CI, a managed identity, `AzureCliCredential`, a
 * `ChainedTokenCredential`, ... The Alchemy profile is never read.
 *
 * ```typescript
 * import { AzureCliCredential } from "@azure/identity";
 *
 * providers: Azure.providers().pipe(
 *   Layer.provide(
 *     Azure.fromCredential(new AzureCliCredential(), { subscriptionId: "..." }),
 *   ),
 * ),
 * ```
 */
export const fromCredential = (credential: TokenCredential, options: CredentialOptions) =>
  Layer.effect(
    AzureEnvironment,
    Effect.gen(function* () {
      const override = yield* Effect.serviceOption(Location);
      return Effect.succeed<AzureEnvironmentShape>({
        credential,
        subscriptionId: options.subscriptionId,
        tenantId: options.tenantId,
        location: Option.getOrElse(override, () => options.location ?? DEFAULT_AZURE_LOCATION),
        resourceManagerEndpoint: options.resourceManagerEndpoint,
        additionalPolicies: options.additionalPolicies,
      });
    }),
  );

/**
 * Deploy with `DefaultAzureCredential` (env vars, workload identity,
 * managed identity, `az login`, ...). The Alchemy profile is never read.
 */
export const fromDefaultCredential = (options: CredentialOptions) =>
  fromCredential(
    new DefaultAzureCredential(options.tenantId ? { tenantId: options.tenantId } : undefined),
    options,
  );

/**
 * The Entra tenant of the deploying identity: the configured `tenantId`, else
 * the `tid` claim of an ARM access token (e.g. when `az login` supplied it).
 */
export const deployerTenantId: Effect.Effect<string, CredentialsResolutionFailed, AzureEnvironment> =
  Effect.gen(function* () {
    const env = yield* azureEnvironment;
    if (env.tenantId) return env.tenantId;
    const claims = yield* tokenClaims(env.credential, env.resourceManagerEndpoint);
    if (typeof claims.tid !== "string") {
      return yield* new CredentialsResolutionFailed({
        message: "Could not determine the Azure tenant: the ARM access token has no 'tid' claim. Set tenantId.",
      });
    }
    return claims.tid;
  });

/**
 * The object ID (`oid` claim) of the deploying identity, e.g. to grant the
 * deployer itself data-plane roles.
 */
export const deployerObjectId: Effect.Effect<string, CredentialsResolutionFailed, AzureEnvironment> =
  Effect.gen(function* () {
    const env = yield* azureEnvironment;
    const claims = yield* tokenClaims(env.credential, env.resourceManagerEndpoint);
    if (typeof claims.oid !== "string") {
      return yield* new CredentialsResolutionFailed({
        message: "Could not determine the deploying identity: the ARM access token has no 'oid' claim.",
      });
    }
    return claims.oid;
  });

const tokenClaims = (credential: TokenCredential, endpoint?: string) =>
  Effect.tryPromise({
    try: () => credential.getToken(`${endpoint ?? "https://management.azure.com"}/.default`),
    catch: (cause) =>
      new CredentialsResolutionFailed({
        message: `Could not get an Azure access token: ${(cause as Error)?.message ?? cause}`,
        cause,
      }),
  }).pipe(
    Effect.map((token): Record<string, unknown> => {
      const payload = token?.token.split(".")[1];
      if (!payload) return {};
      try {
        return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      } catch {
        return {};
      }
    }),
  );
