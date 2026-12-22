import type { DatabaseAccountGetResults } from "@azure/arm-cosmosdb";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import {
  azure,
  desiredTags,
  ensureRegistered,
  ignoreNotFound,
  isOwned,
  normalizeLocation,
  orUndefinedIfNotFound,
  physicalName,
  resolveLocation,
  tagsDiffer,
  userTags,
} from "../Arm.ts";
import { cosmosClient } from "../Clients.ts";
import { armDiff } from "../internal/Diff.ts";
import type { Providers } from "../Providers.ts";
import { listOwned } from "../internal/List.ts";

/** API an account serves. */
export type CosmosApi = "Sql" | "MongoDB" | "Table" | "Gremlin" | "Cassandra";

export type ConsistencyLevel = "Eventual" | "Session" | "BoundedStaleness" | "Strong" | "ConsistentPrefix";

export interface DatabaseAccountProps {
  /** Resource group to create the account in. Changing it replaces the account. */
  resourceGroup: string;
  /**
   * Globally unique name: 3-44 lowercase letters, digits and `-`. Generated
   * when omitted. Changing it replaces the account.
   */
  name?: string;
  /**
   * Location of the account's metadata and, unless `locations` says
   * otherwise, its only region. Changing it replaces the account.
   * @default the resource group's location
   */
  location?: string;
  /**
   * API of the account: NoSQL (`"Sql"`), MongoDB (RU), Table, Apache Gremlin
   * or Apache Cassandra. Changing it replaces the account.
   * @default "Sql", or "MongoDB" when `kind` is "MongoDB"
   */
  api?: CosmosApi;
  /**
   * MongoDB server version of a MongoDB account. Upgrades happen in place;
   * Azure doesn't allow downgrades.
   * @default "7.0" for new accounts; left as it is when omitted
   */
  mongoServerVersion?: "4.2" | "5.0" | "6.0" | "7.0";
  /**
   * ARM account kind. Prefer `api`. Changing it replaces the account.
   * @default derived from `api`
   */
  kind?: "GlobalDocumentDB" | "MongoDB" | "Parse";
  /**
   * Bill per request instead of provisioned throughput. Changing it
   * replaces the account.
   * @default true
   */
  serverless?: boolean;
  /**
   * Regions, in failover priority order.
   * @default [location]
   */
  locations?: string[];
  /** Default consistency level. @default "Session" */
  consistencyLevel?: ConsistencyLevel;
  /** Disable account keys so only Microsoft Entra ID (RBAC) can authenticate. @default false */
  disableLocalAuth?: boolean;
  /** Allow public network access. @default "Enabled" */
  publicNetworkAccess?: "Enabled" | "Disabled";
  /** Use the subscription's one free-tier account. Changing it replaces the account. @default false */
  enableFreeTier?: boolean;
  /** User tags. */
  tags?: Record<string, string>;
}

export interface DatabaseAccountAttributes {
  /** Name of the account. */
  name: string;
  /** Name of the account (alias of `name`). */
  accountName: string;
  /** ARM ID of the account. */
  accountId: string;
  /** Endpoint for SDK clients, `https://<name>.documents.azure.com:443/`. */
  documentEndpoint: string;
  /** API the account serves. */
  api: CosmosApi;
  /**
   * Endpoint of the account's API: the document endpoint for NoSQL,
   * `https://<name>.table.cosmos.azure.com:443/` for Table,
   * `wss://<name>.gremlin.cosmos.azure.com:443/` for Gremlin, and the host
   * `<name>.mongo.cosmos.azure.com` / `<name>.cassandra.cosmos.azure.com`.
   */
  apiEndpoint: string;
  /** Resource group of the account. */
  resourceGroup: string;
  /** Location of the account. */
  location: string;
  /** User tags. */
  tags: Record<string, string>;
}

export interface DatabaseAccount extends Resource<
  "Azure.CosmosDB.DatabaseAccount",
  DatabaseAccountProps,
  DatabaseAccountAttributes,
  never,
  Providers
> {}

/**
 * An Azure Cosmos DB account (`Microsoft.DocumentDB/databaseAccounts`).
 * Serverless by default. Creating an account takes several minutes.
 *
 * ### Creating an Account
 * **Example:** Serverless NoSQL account, keys disabled
 * ```typescript
 * const cosmos = yield* Azure.CosmosDB.DatabaseAccount("db", {
 *   resourceGroup: group.resourceGroupName,
 *   disableLocalAuth: true,
 * });
 * ```
 *
 * @resource
 */
export const DatabaseAccount = Resource<DatabaseAccount>("Azure.CosmosDB.DatabaseAccount");

const accountName = (id: string, name: string | undefined) =>
  physicalName(id, name, { maxLength: 44, lowercase: true });

const getAccount = (resourceGroup: string, name: string) =>
  Effect.flatMap(cosmosClient, (client) =>
    orUndefinedIfNotFound(azure("databaseAccounts.get", () => client.databaseAccounts.get(resourceGroup, name))),
  );

const API_CAPABILITIES: Record<string, CosmosApi> = {
  enabletable: "Table",
  enablegremlin: "Gremlin",
  enablecassandra: "Cassandra",
};

/** The API of the desired account. */
const desiredApi = (news: DatabaseAccountProps): CosmosApi => news.api ?? (news.kind === "MongoDB" ? "MongoDB" : "Sql");

/** The API an observed account serves. */
const observedApi = (account: DatabaseAccountGetResults): CosmosApi => {
  if (String(account.kind).toLowerCase() === "mongodb") return "MongoDB";
  for (const c of account.capabilities ?? []) {
    const api = API_CAPABILITIES[String(c.name).toLowerCase()];
    if (api) return api;
  }
  return "Sql";
};

const apiEndpoint = (api: CosmosApi, documentEndpoint: string) => {
  const host = new URL(documentEndpoint).hostname;
  const swap = (service: string) => host.replace(".documents.", `.${service}.cosmos.`);
  switch (api) {
    case "Table":
      return `https://${swap("table")}:443/`;
    case "Gremlin":
      return `wss://${swap("gremlin")}:443/`;
    case "MongoDB":
      return swap("mongo");
    case "Cassandra":
      return swap("cassandra");
    default:
      return documentEndpoint;
  }
};

const toAttrs = (resourceGroup: string, name: string, account: DatabaseAccountGetResults): DatabaseAccountAttributes => ({
  name,
  accountName: name,
  accountId: account.id!,
  documentEndpoint: account.documentEndpoint ?? `https://${name}.documents.azure.com:443/`,
  api: observedApi(account),
  apiEndpoint: apiEndpoint(observedApi(account), account.documentEndpoint ?? `https://${name}.documents.azure.com:443/`),
  resourceGroup,
  location: account.location ?? "",
  tags: userTags(account.tags),
});

const locationsKey = (locations: ReadonlyArray<{ locationName?: string; failoverPriority?: number }> | undefined) =>
  JSON.stringify(
    [...(locations ?? [])]
      .sort((a, b) => (a.failoverPriority ?? 0) - (b.failoverPriority ?? 0))
      .map((l) => normalizeLocation(l.locationName ?? "")),
  );

export const DatabaseAccountProvider = () =>
  Provider.succeed(DatabaseAccount, {
    stables: ["name", "accountName", "accountId", "documentEndpoint", "api", "apiEndpoint", "resourceGroup", "location"],

    diff: Effect.fn(function* ({ news, olds, output }) {
      return armDiff(news, output, olds, ["api", "kind", "serverless", "enableFreeTier"]);
    }),

    list: () =>
      listOwned(
        "Microsoft.DocumentDB/databaseAccounts",
        (r) =>
          getAccount(r.resourceGroup, r.name).pipe(
            Effect.map((o) => o && toAttrs(r.resourceGroup, r.name, o)),
          )
      ),

    read: Effect.fn(function* ({ id, olds, output }) {
      const resourceGroup = output?.resourceGroup ?? olds.resourceGroup;
      const name = output?.name ?? (yield* accountName(id, olds.name));
      const observed = yield* getAccount(resourceGroup, name);
      if (observed === undefined) return undefined;
      const attrs = toAttrs(resourceGroup, name, observed);
      return (yield* isOwned(id, observed.tags)) ? attrs : Unowned(attrs);
    }),

    reconcile: Effect.fn(function* ({ id, news, output }) {
      yield* ensureRegistered("Microsoft.DocumentDB");
      const client = yield* cosmosClient;
      const { resourceGroup } = news;
      const name = news.name ?? output?.name ?? (yield* accountName(id, undefined));
      const tags = yield* desiredTags(id, news.tags);

      let observed = yield* getAccount(resourceGroup, name);
      const location = yield* resolveLocation(resourceGroup, news.location, observed?.location ?? output?.location);
      const locations = (news.locations ?? [location]).map((locationName, failoverPriority) => ({
        locationName,
        failoverPriority,
      }));
      const consistencyPolicy = { defaultConsistencyLevel: news.consistencyLevel ?? "Session" } as const;
      const disableLocalAuth = news.disableLocalAuth ?? false;
      const publicNetworkAccess = news.publicNetworkAccess ?? "Enabled";

      const api = desiredApi(news);
      if (observed === undefined) {
        const capabilities = [
          ...((news.serverless ?? true) ? [{ name: "EnableServerless" }] : []),
          ...(api === "Table" ? [{ name: "EnableTable" }] : []),
          ...(api === "Gremlin" ? [{ name: "EnableGremlin" }] : []),
          ...(api === "Cassandra" ? [{ name: "EnableCassandra" }] : []),
        ];
        observed = yield* azure("databaseAccounts.createOrUpdate", () =>
          client.databaseAccounts.createOrUpdate(resourceGroup, name, {
            location,
            tags,
            kind: news.kind ?? (api === "MongoDB" ? "MongoDB" : "GlobalDocumentDB"),
            ...(api === "MongoDB" ? { apiProperties: { serverVersion: news.mongoServerVersion ?? "7.0" } } : {}),
            databaseAccountOfferType: "Standard",
            locations,
            consistencyPolicy,
            capabilities,
            disableLocalAuth,
            publicNetworkAccess,
            enableFreeTier: news.enableFreeTier ?? false,
            minimalTlsVersion: "Tls12",
          }),
        );
      } else {
        // Sync mutable settings against observed state; PATCH only what differs.
        const patch: Parameters<typeof client.databaseAccounts.update>[2] = {};
        if (observed.consistencyPolicy?.defaultConsistencyLevel !== consistencyPolicy.defaultConsistencyLevel)
          patch.consistencyPolicy = consistencyPolicy;
        if ((observed.disableLocalAuth ?? false) !== disableLocalAuth) patch.disableLocalAuth = disableLocalAuth;
        if ((observed.publicNetworkAccess ?? "Enabled") !== publicNetworkAccess)
          patch.publicNetworkAccess = publicNetworkAccess;
        if (locationsKey(observed.locations) !== locationsKey(locations)) patch.locations = locations;
        if (tagsDiffer(observed.tags, tags)) patch.tags = tags;
        if (
          api === "MongoDB" &&
          news.mongoServerVersion !== undefined &&
          observed.apiProperties?.serverVersion !== news.mongoServerVersion
        )
          patch.apiProperties = { serverVersion: news.mongoServerVersion };
        if (Object.keys(patch).length > 0) {
          yield* azure("databaseAccounts.update", () => client.databaseAccounts.update(resourceGroup, name, patch));
          observed = (yield* getAccount(resourceGroup, name)) ?? observed;
        }
      }
      return toAttrs(resourceGroup, name, observed);
    }),

    delete: Effect.fn(function* ({ output }) {
      const client = yield* cosmosClient;
      yield* ignoreNotFound(
        azure("databaseAccounts.delete", () => client.databaseAccounts.delete(output.resourceGroup, output.name)),
      );
    }),
  });
