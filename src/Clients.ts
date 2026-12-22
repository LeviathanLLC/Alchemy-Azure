import { ContainerAppsAPIClient } from "@azure/arm-appcontainers";
import { WebSiteManagementClient } from "@azure/arm-appservice";
import { AuthorizationManagementClient } from "@azure/arm-authorization";
import { CosmosDBManagementClient } from "@azure/arm-cosmosdb";
import { KeyVaultManagementClient } from "@azure/arm-keyvault";
import { ManagedServiceIdentityClient } from "@azure/arm-msi";
import { ResourceManagementClient } from "@azure/arm-resources";
import { ServiceBusManagementClient } from "@azure/arm-servicebus";
import { StorageManagementClient } from "@azure/arm-storage";
import type { TokenCredential } from "@azure/core-auth";
import type { AdditionalPolicyConfig } from "@azure/core-client";
import * as Effect from "effect/Effect";
import { type AzureEnvironmentShape, azureEnvironment } from "./Environment.ts";

/**
 * Clients of the official Azure SDK for TypeScript (`@azure/arm-*`), built
 * once per credential and subscription. Each client carries its own HTTP
 * pipeline (token refresh, 429/5xx retries, long-running-operation polling).
 */
const cache = new WeakMap<TokenCredential, Map<string, unknown>>();

/** Client options for the environment's ARM endpoint (sovereign clouds). */
export interface ClientOptions {
  endpoint?: string;
  credentials?: { scopes?: string[] };
  additionalPolicies?: AdditionalPolicyConfig[];
}

const optionsFor = (env: AzureEnvironmentShape): ClientOptions => ({
  ...(env.resourceManagerEndpoint === undefined
    ? {}
    : {
        endpoint: env.resourceManagerEndpoint,
        credentials: { scopes: [`${env.resourceManagerEndpoint.replace(/\/$/, "")}/.default`] },
      }),
  ...(env.additionalPolicies?.length ? { additionalPolicies: [...env.additionalPolicies] } : {}),
});

/**
 * Build an SDK client accessor cached per credential, subscription and endpoint.
 * Service modules may define their own: `export const fooClient = client("foo", (c, s, o) => new FooClient(c, s, o));`
 */
export const client = <C>(
  name: string,
  make: (credential: TokenCredential, subscriptionId: string, options: ClientOptions) => C,
) =>
  Effect.map(azureEnvironment, (env) => {
    let byKey = cache.get(env.credential);
    if (byKey === undefined) {
      byKey = new Map();
      cache.set(env.credential, byKey);
    }
    const key = `${name}/${env.subscriptionId}/${env.resourceManagerEndpoint ?? ""}`;
    let instance = byKey.get(key) as C | undefined;
    if (instance === undefined) {
      instance = make(env.credential, env.subscriptionId, optionsFor(env));
      byKey.set(key, instance);
    }
    return instance;
  });

export const resourcesClient = client(
  "resources",
  (credential, subscriptionId, options) => new ResourceManagementClient(credential, subscriptionId, options),
);

export const storageClient = client(
  "storage",
  (credential, subscriptionId, options) => new StorageManagementClient(credential, subscriptionId, options),
);

export const msiClient = client(
  "msi",
  (credential, subscriptionId, options) => new ManagedServiceIdentityClient(credential, subscriptionId, options),
);

export const keyVaultClient = client(
  "keyvault",
  (credential, subscriptionId, options) => new KeyVaultManagementClient(credential, subscriptionId, options),
);

export const authorizationClient = client(
  "authorization",
  (credential, subscriptionId, options) => new AuthorizationManagementClient(credential, subscriptionId, options),
);

export const webClient = client(
  "web",
  (credential, subscriptionId, options) => new WebSiteManagementClient(credential, subscriptionId, options),
);

export const containerAppsClient = client(
  "appcontainers",
  (credential, subscriptionId, options) => new ContainerAppsAPIClient(credential, subscriptionId, options),
);

/**
 * Cosmos DB API versions after 2024-05-15-preview reject the
 * `EnableServerless` capability in favour of `capacityMode: "Serverless"`,
 * which `@azure/arm-cosmosdb` 17.1 (API 2026-07-15) can't express yet. This
 * policy rewrites the one for the other on account PUTs.
 */
export const cosmosCapacityModePolicy: AdditionalPolicyConfig = {
  position: "perCall",
  policy: {
    name: "alchemyCosmosCapacityMode",
    sendRequest: (request, next) => {
      if (request.method === "PUT" && /\/databaseAccounts\/[^/]+$/i.test(new URL(request.url).pathname)) {
        try {
          const body = JSON.parse(String(request.body));
          const capabilities: Array<{ name?: string }> = body?.properties?.capabilities ?? [];
          if (capabilities.some((c) => c.name === "EnableServerless")) {
            body.properties.capabilities = capabilities.filter((c) => c.name !== "EnableServerless");
            body.properties.capacityMode = "Serverless";
            request.body = JSON.stringify(body);
          }
        } catch {
          // Not a JSON body: send as is.
        }
      }
      return next(request);
    },
  },
};

export const cosmosClient = client("cosmosdb", (credential, subscriptionId, options) =>
  new CosmosDBManagementClient(credential, subscriptionId, {
    ...options,
    additionalPolicies: [...(options.additionalPolicies ?? []), cosmosCapacityModePolicy],
  }),
);

export const serviceBusClient = client(
  "servicebus",
  (credential, subscriptionId, options) => new ServiceBusManagementClient(credential, subscriptionId, options),
);
